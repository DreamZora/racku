/**
 * `agentHost()`: the runs of an agent behind a device, as `ai-agent/v1` serves them, kept in a
 * store at each safe point, and carried across a swap through `snapshot` and `restore`, so that a
 * run goes on in the next instance and never runs in two at once.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-connector
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
import * as v from "valibot";
import { RackError } from "../../errors.ts";
import { check, checkCount, checkTimeout, isRecord } from "../common.ts";
import type { AgentInfo } from "./connector.ts";
import {
  type Agent,
  type AgentApproval,
  type AgentEvent,
  type AgentInput,
  type AgentResult,
  type AgentRun,
  type AgentState,
  AgentStateSchema,
} from "./form.ts";
import type { Run } from "./loop.ts";

/** Where a host keeps the states of its runs, by id: such as a store on `kv/v1`. */
export interface AgentStore {
  get(id: string): AgentState | undefined | Promise<AgentState | undefined>;
  set(id: string, state: AgentState): void | Promise<void>;
  delete(id: string): void | Promise<void>;
  list(): readonly string[] | Promise<readonly string[]>;
}

/**
 * Options of {@link agentHost}, which it checks when it is called. One left out, `undefined`, or
 * `null` takes its default.
 */
export interface AgentHostOptions {
  /** Keeps each checkpoint; two instances that share one need stores of their own. */
  store?: AgentStore;
  /** Runs that haven't ended: a whole number of at least 1, 64 by default. */
  maxRuns?: number;
  /** States of runs that ended: a whole number of at least 0, 64 by default. */
  maxEnded?: number;
  /** `"steps"`, the default, emits no `model` events; `"all"` emits them too. */
  events?: "steps" | "all";
  /** Sends each event, such as with `ctx.emit.agent.event`; it is never awaited. */
  emit?(payload: { id: string; seq: number; event: AgentEvent }): void | Promise<void>;
  /**
   * Milliseconds that `stop()` waits for runs to pause: from 1 to 2 147 483 647, 10 000 by
   * default, below the rack's `hookTimeout`. A fraction of a millisecond waits rounded up.
   */
  stopTimeout?: number;
  /** Bytes of the states that `snapshot()` gives: a whole number of at least 1, 256 MiB by default. */
  maxSnapshotBytes?: number;
  /** Told what the host leaves out, such as a state that doesn't fit; `console.warn` by default. */
  log?(message: string, data?: Record<string, unknown>): void;
}

/** The implementation of a port of `ai-agent/v1`, for `powerOn` to return. */
export interface AgentPort {
  start(input: { input: AgentInput; id?: string }): Promise<AgentInfo>;
  resume(input: {
    id: string;
    answers?: Record<string, AgentApproval>;
    input?: AgentInput;
  }): Promise<AgentInfo>;
  pause(input: { id: string; reason?: string }): Promise<AgentInfo>;
  cancel(input: { id: string }): Promise<AgentInfo>;
  get(input: { id: string }): Promise<AgentState>;
  wait(input: { id: string }, call: { signal: AbortSignal }): Promise<AgentResult>;
  list(input: undefined): Promise<AgentInfo[]>;
}

/** The runs of an agent behind a device. */
export interface AgentHost {
  readonly port: AgentPort;
  /** For `activate`: takes calls, and goes on with the runs that `stop()` held. */
  start(): Promise<void>;
  /** For `deactivate`: refuses calls, and pauses or interrupts every run. */
  stop(): Promise<void>;
  /** For `snapshot`: the states of the runs. */
  snapshot(): unknown;
  /** For `restore`: takes the states that `snapshot()` gave. */
  restore(snapshot: unknown): void;
  /** Events that failed to send. */
  readonly dropped: number;
}

interface Entry {
  state: AgentState;
  run?: Run;
  seq: number;
}

const ENDED = new Set(["done", "failed", "cancelled"]);

function hostError(reason: string, message: string, data: Record<string, unknown> = {}): RackError {
  return new RackError("AI_AGENT", message, { where: "host", reason, ...data });
}

function weigh(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  if (value === null || typeof value !== "object" || depth > 100) return 8;
  let total = 0;
  if (Array.isArray(value)) for (const item of value) total += weigh(item, depth + 1);
  else
    for (const [key, item] of Object.entries(value)) total += key.length + weigh(item, depth + 1);
  return total;
}

function infoOf(id: string, state: AgentState): AgentInfo {
  const info: AgentInfo = { id, status: state.status, steps: state.steps };
  const waiting = state.pending?.filter((call) => call.status === "approval");
  if (waiting !== undefined && waiting.length > 0) info.pending = waiting;
  if (state.pause !== undefined) info.reason = state.pause.reason;
  return info;
}

/** The result of a run that the host holds no more, from its state, as `run.done` gave it. */
function resultOf(state: AgentState): AgentResult {
  const result: AgentResult = { status: state.status, state, usage: { ...state.usage } };
  const last = state.messages.at(-1);
  if (last?.role === "assistant") {
    result.text = last.content
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
  }
  if (state.stopReason !== undefined) result.stopReason = state.stopReason;
  if (state.error !== undefined) result.error = state.error;
  const waiting = state.pending?.filter((call) => call.status === "approval");
  if (waiting !== undefined && waiting.length > 0) result.pending = waiting;
  return result;
}

/**
 * Hosts the runs of an agent in a device, as a port of `ai-agent/v1`.
 *
 * The host starts stopped: call `start()` in `activate` and `stop()` in `deactivate`, and pass
 * `snapshot()` and `restore()` to the device's hooks of those names.
 *
 * @param agent The agent, as `agent()` makes it.
 * @param options The store, the bounds, and where events go.
 * @returns The host.
 * @throws RackError `AI_INVALID` when it is called, for a `stopTimeout` that isn't a number of
 *   milliseconds from 1 to 2 147 483 647, a `maxRuns` or a `maxSnapshotBytes` that isn't a whole
 *   number of at least 1, or a `maxEnded` that isn't one of at least 0, `NaN`, `Infinity`, and a
 *   string included. Its message names the option, its range, and the value.
 */
export function agentHost(agent: Agent, options: AgentHostOptions = {}): AgentHost {
  const maxRuns = checkCount("maxRuns", options.maxRuns, 64, 1);
  const maxEnded = checkCount("maxEnded", options.maxEnded, 64, 0);
  const stopTimeout = checkTimeout("stopTimeout", options.stopTimeout, 10_000);
  const maxSnapshotBytes = checkCount(
    "maxSnapshotBytes",
    options.maxSnapshotBytes,
    256 * 1024 * 1024,
    1,
  );
  const log =
    options.log ??
    ((message: string, data?: Record<string, unknown>) => console.warn(message, data ?? {}));
  const entries = new Map<string, Entry>();
  const ended: string[] = [];
  const waits = new Set<(error: RackError) => void>();
  let stopped = true;
  let restored = false;
  let dropped = 0;

  const send = (id: string, entry: Entry, event: AgentEvent) => {
    if (event.type === "model" && options.events !== "all") return;
    const emit = options.emit;
    if (emit === undefined) return;
    entry.seq++;
    try {
      const sent = emit({ id, seq: entry.seq, event });
      if (sent instanceof Promise) sent.catch(() => dropped++);
    } catch {
      // An event that fails to send is counted: the run doesn't wait for its readers.
      dropped++;
    }
  };

  const keep = async (id: string, state: AgentState) => {
    await options.store?.set(id, state);
  };

  const active = () => [...entries.values()].filter((entry) => entry.run !== undefined).length;

  const watch = (id: string, entry: Entry, run: AgentRun) => {
    entry.run = run as Run;
    void run.done.then(async (result) => {
      entry.state = result.state;
      if (entry.run === run) delete entry.run;
      if (!ENDED.has(result.status)) return;
      ended.push(id);
      while (ended.length > maxEnded) {
        const old = ended.shift() as string;
        if (entries.get(old)?.run !== undefined) continue;
        entries.delete(old);
        try {
          await options.store?.delete(old);
        } catch (error) {
          log("the agent host couldn't delete an ended run from its store", {
            run: old,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
  };

  const observers = (id: string, entry: Entry) => ({
    onEvent: (event: AgentEvent) => send(id, entry, event),
    onCheckpoint: (state: AgentState) => keep(id, state),
  });

  const find = async (id: string): Promise<Entry> => {
    const known = entries.get(id);
    if (known !== undefined) return known;
    const stored = await options.store?.get(id);
    if (stored === undefined)
      throw hostError("unknown_run", `no run has the id ${id}`, { run: id });
    const entry: Entry = { state: check(AgentStateSchema, stored, "the stored state"), seq: 0 };
    entries.set(id, entry);
    return entry;
  };

  const open = () => {
    if (stopped)
      throw hostError("stopped", "the agent host is stopped, as its device is being replaced");
  };

  const begin = (id: string, entry: Entry, state: AgentState) => {
    const run = agent.resume(state, observers(id, entry));
    watch(id, entry, run);
  };

  const port: AgentPort = {
    async start({ input, id }) {
      open();
      const runId = id ?? crypto.randomUUID();
      if (entries.has(runId) || (await options.store?.get(runId)) !== undefined) {
        throw hostError("exists", `a run has the id ${runId}`, { run: runId });
      }
      if (active() >= maxRuns) {
        throw new RackError("RACK_OVERLOADED", `the agent host runs ${maxRuns} runs`, { maxRuns });
      }
      const entry: Entry = {
        state: {
          version: 1,
          id: runId,
          status: "running",
          messages: [],
          steps: 0,
          toolCalls: 0,
          continues: 0,
          usage: {},
        },
        seq: 0,
      };
      entries.set(runId, entry);
      watch(runId, entry, agent.run(input, { id: runId, ...observers(runId, entry) }));
      return infoOf(runId, entry.state);
    },
    async resume({ id, answers, input }) {
      open();
      const entry = await find(id);
      if (entry.run !== undefined)
        throw hostError("active", `the run ${id} is under way`, { run: id });
      if (active() >= maxRuns) {
        throw new RackError("RACK_OVERLOADED", `the agent host runs ${maxRuns} runs`, { maxRuns });
      }
      const resumeOptions: Parameters<Agent["resume"]>[1] = { ...observers(id, entry) };
      if (answers !== undefined) resumeOptions.answers = answers;
      if (input !== undefined) resumeOptions.input = input;
      const run = agent.resume(entry.state, resumeOptions);
      const index = ended.indexOf(id);
      if (index !== -1) ended.splice(index, 1);
      watch(id, entry, run);
      return { ...infoOf(id, entry.state), status: "running" };
    },
    async pause({ id, reason }) {
      const entry = await find(id);
      entry.run?.pause(reason);
      return infoOf(id, entry.run?.state() ?? entry.state);
    },
    async cancel({ id }) {
      const entry = await find(id);
      entry.run?.cancel();
      return infoOf(id, entry.run?.state() ?? entry.state);
    },
    async get({ id }) {
      const entry = await find(id);
      return entry.run?.state() ?? entry.state;
    },
    async wait({ id }, call) {
      open();
      const entry = await find(id);
      const run = entry.run;
      if (run === undefined) return resultOf(entry.state);
      let reject: ((error: RackError) => void) | undefined;
      const stop = new Promise<never>((_, fail) => {
        reject = fail;
        waits.add(fail);
      });
      const aborted = new Promise<never>((_, fail) => {
        if (call.signal.aborted) fail(call.signal.reason);
        call.signal.addEventListener("abort", () => fail(call.signal.reason), { once: true });
      });
      try {
        return await Promise.race([run.done, stop, aborted]);
      } finally {
        if (reject !== undefined) waits.delete(reject);
      }
    },
    async list() {
      return [...entries.entries()].map(([id, entry]) =>
        infoOf(id, entry.run?.state() ?? entry.state),
      );
    },
  };

  return {
    port,
    get dropped() {
      return dropped;
    },
    async start() {
      if (!restored && options.store !== undefined) {
        // After a crash or a reset no snapshot came: the store holds what the runs were.
        for (const id of await options.store.list()) {
          if (entries.has(id)) continue;
          const stored = await options.store.get(id);
          const parsed = v.safeParse(AgentStateSchema, stored);
          if (!parsed.success) {
            log("the agent host left out a stored state that doesn't fit", { run: id });
            continue;
          }
          const state = parsed.output as AgentState;
          if (state.held === true || state.status === "running") entries.set(id, { state, seq: 0 });
        }
      }
      stopped = false;
      for (const [id, entry] of entries) {
        if (entry.run !== undefined) continue;
        if (entry.state.held === true || entry.state.status === "running")
          begin(id, entry, entry.state);
      }
    },
    async stop() {
      stopped = true;
      for (const fail of [...waits]) {
        fail(hostError("stopped", "the agent host stopped, as its device is being replaced"));
      }
      waits.clear();
      const runs = [...entries.values()]
        .map((entry) => entry.run)
        .filter((run) => run !== undefined);
      for (const run of runs) run.hold("host stopped");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const all = Promise.all(runs.map((run) => run.done));
      const late = await Promise.race([
        all.then(() => false),
        new Promise<boolean>((resolve) => {
          // A timer drops a delay's fraction: the wait is its value rounded up, never less.
          timer = setTimeout(() => resolve(true), Math.ceil(stopTimeout));
        }),
      ]);
      clearTimeout(timer);
      if (late) for (const run of runs) run.interrupt("host stopped");
      await all;
      // Let the runs' ends update their entries.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    snapshot() {
      const states = [...entries.values()].map((entry) => entry.run?.state() ?? entry.state);
      let total = states.reduce((sum, state) => sum + weigh(state), 0);
      if (total > maxSnapshotBytes) {
        const removable = states
          .filter((state) => ENDED.has(state.status))
          .sort((a, b) => weigh(b) - weigh(a));
        for (const state of removable) {
          if (total <= maxSnapshotBytes) break;
          total -= weigh(state);
          states.splice(states.indexOf(state), 1);
          log("the agent host left a large state of an ended run out of its snapshot", {
            run: state.id,
          });
        }
      }
      return { version: 1, states };
    },
    restore(snapshot) {
      restored = true;
      if (!isRecord(snapshot) || snapshot.version !== 1 || !Array.isArray(snapshot.states)) {
        log("the agent host left out a snapshot in an unknown shape");
        return;
      }
      for (const stored of snapshot.states) {
        const parsed = v.safeParse(AgentStateSchema, stored);
        if (!parsed.success) {
          log("the agent host left out a state that doesn't fit", {
            run: isRecord(stored) ? stored.id : undefined,
          });
          continue;
        }
        const state = parsed.output as AgentState;
        entries.set(state.id, { state, seq: 0 });
        if (ENDED.has(state.status)) ended.push(state.id);
      }
    },
  };
}
