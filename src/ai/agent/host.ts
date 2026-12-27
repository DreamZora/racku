/**
 * `agentHost()`: the runs of an agent behind a device, as `ai-agent/v1` serves them, kept in a
 * store at each safe point, and carried across a swap through `snapshot` and `restore`, so that a
 * run goes on in the next instance and never runs in two at once.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-connector
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#a-stopped-host
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#what-stop-does-with-a-run
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#what-start-does
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#wait-pause-and-cancel
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#events
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#what-a-host-holds
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#failure-modes-and-bounds
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
import * as v from "valibot";
import { RackError } from "../../errors.ts";
import { checkCount, checkTimeout, isRecord } from "../common.ts";
import type { AgentInfo } from "./connector.ts";
import {
  type Agent,
  type AgentApproval,
  type AgentEvent,
  type AgentInput,
  type AgentResult,
  type AgentRun,
  type AgentRunOptions,
  type AgentState,
  AgentStateSchema,
} from "./form.ts";
import { fresh, type Run } from "./loop.ts";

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
  /**
   * Keeps the state of each run at its safe points; the host reads it as it starts, and never
   * asks it afterwards. A store belongs to one host: two instances, such as `own` copies, need
   * stores of their own.
   */
  store?: AgentStore;
  /**
   * Runs that haven't ended, those that wait for an approval included: a whole number of at least
   * 1, 64 by default.
   */
  maxRuns?: number;
  /** States of runs that ended: a whole number of at least 0, 64 by default. */
  maxEnded?: number;
  /** `"steps"`, the default, emits no `model` events; `"all"` emits them too. */
  events?: "steps" | "all";
  /** Sends each event, such as with `ctx.emit.agent.event`; it is never awaited. */
  emit?(payload: { id: string; seq: number; event: AgentEvent }): void | Promise<void>;
  /**
   * Milliseconds that `stop()` waits for the model's answers and the tools' calls under way before
   * it interrupts them: from 1 to 2 147 483 647, 10 000 by default. A fraction of a millisecond
   * waits rounded up. `stop()` takes up to 5 s more, for the store, so keep it more than that below
   * the rack's `hookTimeout`.
   */
  stopTimeout?: number;
  /** Bytes of the states that `snapshot()` gives: a whole number of at least 1, 256 MiB by default. */
  maxSnapshotBytes?: number;
  /** Told what the host leaves out, interrupts, or can't write; `console.warn` by default. */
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

/** The runs of an agent behind a device, which declares `swap: "cold"`. */
export interface AgentHost {
  readonly port: AgentPort;
  /**
   * For `activate`, as the last thing that it does: brings the host and its store to the same
   * runs, each in its newest state, takes calls, and goes on with the runs that `stop()` held, and
   * with those that a crash ended.
   *
   * @throws What the store throws as the host reads it.
   */
  start(): Promise<void>;
  /**
   * For `deactivate`: begins no run from here on, and holds every run at its next safe point, or
   * interrupts it after `stopTimeout`, for the next instance to go on with. Then it waits up to 5 s
   * for the runs' last states to be written.
   */
  stop(): Promise<void>;
  /** For `snapshot`: the states of the runs, and how many events each has sent. */
  snapshot(): unknown;
  /** For `restore`: takes the states that `snapshot()` gave. */
  restore(snapshot: unknown): void;
  /** Events that failed to send. */
  readonly dropped: number;
}

interface Entry {
  /** Its state, while it isn't under way. */
  state: AgentState;
  /** The run, while it's under way. */
  run?: Run;
  /** Has that run wait for its writes no more, as a stop gives up on the store. */
  leave?: () => void;
  /** How many events it has sent. */
  seq: number;
  /** Its writes to the store so far. */
  writes: Promise<void>;
  /** Whether the store lacks its state: the last of these writes isn't over, or has failed. */
  behind?: boolean;
}

const ENDED = new Set(["done", "failed", "cancelled"]);

/**
 * Milliseconds after which a stopped host refuses a call, so that a caller which asks again at
 * once leaves its thread the time to stop.
 */
const REFUSAL = 100;

/** Milliseconds that a stop waits for the runs' last states to be written, once none is at work. */
const LAST_WRITES = 5_000;

/** How many states a host reads from its store, or writes to it, at once as it starts. */
const PART = 16;

/** Whether a host goes on with the run of a state by itself: one that a host held, or a crash ended. */
const goesOn = (state: AgentState) => state.held === true || state.status === "running";

const stateOf = (entry: Entry): AgentState => entry.run?.state() ?? entry.state;

/** Whether the first of two states of a run is the newer one. */
const isNewer = (one: AgentState, other: AgentState) => (one.revision ?? 0) > (other.revision ?? 0);

/** Waits for `work`, but no longer than `ms`. */
async function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    // A timer drops a delay's fraction: the wait is its value rounded up, never less.
    timer = setTimeout(resolve, Math.ceil(ms));
  });
  await Promise.race([work, late]);
  clearTimeout(timer);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs as the log names them, once for all that one thing befell: how many, and the first ids. */
const named = (runs: Iterable<{ readonly id: string }>) => {
  const ids = [...runs].map(({ id }) => id);
  return { count: ids.length, runs: ids.slice(0, 10) };
};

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
  const { store } = options;
  const entries = new Map<string, Entry>();
  /** The ids of the entries that ended, in that order. */
  const ended = new Set<string>();
  /** The ids that the store holds in states that don't fit, which no run may take. */
  const unread = new Set<string>();
  /** The writes of runs that gave way and are still to leave the store, by their ids. */
  const leaving = new Map<string, Promise<void>>();
  let stopped = true;
  /** Whether a snapshot, or the store, has given the host its runs. */
  let loaded = false;
  /** Counts the calls of `start()` and `stop()`, of which the last one holds. */
  let turn = 0;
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

  /** A run's entry, whose writes come after those of a run with its id that gave way. */
  const entryOf = (id: string, state: AgentState, seq = 0): Entry => ({
    state,
    seq,
    writes: leaving.get(id) ?? Promise.resolve(),
  });

  /** Writes to the store once the run's earlier writes are over, so that none undoes a later one. */
  const write = (entry: Entry, work: () => void | Promise<void>): Promise<void> => {
    const done = entry.writes.then(work);
    const writes = done.then(
      () => {
        if (entry.writes === writes) entry.behind = false;
      },
      // Whoever asked for a write hears that it failed; the next one comes all the same.
      () => {},
    );
    entry.writes = writes;
    entry.behind = true;
    return done;
  };

  /** Fails when the host can't take another run: those that wait for an approval count too. */
  const room = () => {
    const count = entries.size - ended.size;
    if (count < maxRuns) return;
    throw new RackError(
      "RACK_OVERLOADED",
      `the agent host has ${count} runs that haven't ended, and its maxRuns is ${maxRuns}`,
      { maxRuns },
    );
  };

  /**
   * Lets the runs that ended first give way beyond `maxEnded`, also in the store. Those of a stopped
   * host wait for the next start: the snapshot needs them, since the store may lack their ends.
   */
  const giveWay = async () => {
    const failed: AgentState[] = [];
    let last: unknown;
    for (const id of ended) {
      if (stopped || ended.size <= maxEnded) break;
      const entry = entries.get(id) as Entry;
      ended.delete(id);
      entries.delete(id);
      if (store === undefined) continue;
      const removed = write(entry, () => store.delete(id));
      const { writes } = entry;
      leaving.set(id, writes);
      try {
        await removed;
      } catch (error) {
        failed.push(entry.state);
        last = error;
      }
      if (leaving.get(id) === writes) leaving.delete(id);
    }
    if (failed.length > 0) {
      log("the agent host couldn't delete ended runs from its store", {
        ...named(failed),
        error: messageOf(last),
      });
    }
  };

  /** Takes the state of a run that isn't under way. */
  const take = (id: string, entry: Entry, state: AgentState) => {
    entry.state = state;
    ended.delete(id);
    if (ENDED.has(state.status)) ended.add(id);
  };

  /** Takes a run that a snapshot, or the store, holds. */
  const add = (id: string, state: AgentState, seq = 0) => {
    const entry = entryOf(id, state, seq);
    entries.set(id, entry);
    take(id, entry, state);
  };

  /** Begins a run, or goes on with one, and follows it until it stops. */
  const follow = (
    id: string,
    entry: Entry,
    begin: (options: Pick<AgentRunOptions, "onEvent" | "onCheckpoint">) => AgentRun,
  ): Run => {
    const last: AgentEvent[] = [];
    const left = Promise.withResolvers<void>();
    const run = begin({
      onEvent: (event) => {
        // These two come once the host has the run's last state, so that whoever hears them can
        // resume the run, or cancel it, at once.
        if (event.type === "pause" || event.type === "end") last.push(event);
        else send(id, entry, event);
      },
      onCheckpoint: (state) =>
        store === undefined
          ? undefined
          : Promise.race([write(entry, () => store.set(id, state)), left.promise]),
    }) as Run;
    entry.run = run;
    entry.leave = left.resolve;
    entries.set(id, entry);
    ended.delete(id);
    void run.done.then(({ state, error }) => {
      delete entry.run;
      delete entry.leave;
      take(id, entry, state);
      if (state.held !== true) {
        for (const event of last) send(id, entry, event);
        void giveWay();
        return;
      }
      // For those who read its events, a run that its host holds has neither paused nor ended.
      if (error !== undefined) {
        const { code, message } = error;
        log("the agent host couldn't write a run that it holds to its store", {
          run: id,
          error: { code, message },
        });
      }
      // The swap for which the host stopped has failed, and it has started again meanwhile.
      if (!stopped) goOn(id, entry);
    });
    return run;
  };

  const goOn = (id: string, entry: Entry): Run =>
    follow(id, entry, (options) => agent.resume(entry.state, options));

  /**
   * Brings the host and its store to the same runs, each in its newest state: the snapshot may
   * bring what the store lacks, such as when it's a new one; and the store what the snapshot
   * lacks, such as when an instance that wrote to it was taken back, or crashed.
   */
  const sync = async (store: AgentStore) => {
    const behind = new Set(
      [...entries].filter(([, { run }]) => run === undefined).map(([id]) => id),
    );
    unread.clear();
    const unfit: { id: string }[] = [];
    const ids = await store.list();
    for (let at = 0; at < ids.length; at += PART) {
      const part = ids.slice(at, at + PART);
      const states = await Promise.all(part.map((id) => store.get(id)));
      for (const [index, id] of part.entries()) {
        const entry = entries.get(id);
        // One that a stop is still holding tells its state itself, once it's written.
        if (states[index] === undefined || entry?.run !== undefined) continue;
        const parsed = v.safeParse(AgentStateSchema, states[index]);
        if (!parsed.success) {
          unfit.push({ id });
          if (entry === undefined) unread.add(id);
          continue;
        }
        const state = parsed.output as AgentState;
        if (entry === undefined) add(id, state);
        else if (isNewer(state, entry.state)) take(id, entry, state);
        else if (isNewer(entry.state, state)) continue;
        behind.delete(id);
      }
    }
    if (unfit.length > 0) log("the agent host left out stored states that don't fit", named(unfit));
    const missing = [...behind];
    const failed: AgentState[] = [];
    let last: unknown;
    for (let at = 0; at < missing.length; at += PART) {
      const written = missing.slice(at, at + PART).map(async (id) => {
        const entry = entries.get(id) as Entry;
        try {
          await write(entry, () => store.set(id, entry.state));
        } catch (error) {
          failed.push(entry.state);
          last = error;
        }
      });
      await Promise.all(written);
    }
    if (failed.length > 0) {
      log("the agent host couldn't write runs to its store as it started", {
        ...named(failed),
        error: messageOf(last),
      });
    }
  };

  const find = (id: string): Entry => {
    const entry = entries.get(id);
    if (entry === undefined) throw hostError("unknown_run", `no run has the id ${id}`, { run: id });
    return entry;
  };

  const closed = () =>
    hostError("stopped", "the agent host is stopped, as its device is being replaced");
  const refuse = async (): Promise<never> => {
    await new Promise((resolve) => setTimeout(resolve, REFUSAL));
    throw closed();
  };

  const port: AgentPort = {
    async start({ input, id }) {
      if (stopped) return refuse();
      const runId = id ?? crypto.randomUUID();
      if (entries.has(runId) || unread.has(runId))
        throw hostError("exists", `a run has the id ${runId}`, { run: runId });
      room();
      const entry = entryOf(runId, fresh(runId));
      follow(runId, entry, (options) => agent.run(input, { id: runId, ...options }));
      return infoOf(runId, entry.state);
    },
    async resume({ id, answers, input }) {
      if (stopped) return refuse();
      const entry = find(id);
      if (entry.run !== undefined)
        throw hostError("active", `the run ${id} is under way`, { run: id });
      if (ended.has(id)) room();
      const given: Parameters<Agent["resume"]>[1] = {};
      if (answers !== undefined) given.answers = answers;
      if (input !== undefined) given.input = input;
      follow(id, entry, (options) => agent.resume(entry.state, { ...given, ...options }));
      return { id, status: "running", steps: entry.state.steps };
    },
    async pause({ id, reason }) {
      const entry = find(id);
      if (entry.run !== undefined) entry.run.pause(reason);
      // The next instance goes on with the run, and pauses it when it's asked.
      else if (goesOn(entry.state)) return refuse();
      return infoOf(id, stateOf(entry));
    },
    async cancel({ id }) {
      const entry = find(id);
      if (entry.run !== undefined) entry.run.cancel();
      else if (!ended.has(id)) {
        if (stopped) return refuse();
        // A paused run ends as one that goes on, and is cancelled before it does anything.
        const run = goOn(id, entry);
        run.cancel();
        await run.done;
      }
      return infoOf(id, stateOf(entry));
    },
    async get({ id }) {
      return stateOf(find(id));
    },
    async wait({ id }, { signal }) {
      const entry = find(id);
      if (entry.run === undefined) {
        if (goesOn(entry.state)) return refuse();
        return resultOf(entry.state);
      }
      const left = new Promise<never>((_, fail) => {
        const leave = () => fail(signal.reason);
        if (signal.aborted) leave();
        else signal.addEventListener("abort", leave, { once: true });
      });
      const result = await Promise.race([entry.run.done, left]);
      if (goesOn(result.state)) throw closed();
      return result;
    },
    async list() {
      return [...entries].map(([id, entry]) => infoOf(id, stateOf(entry)));
    },
  };

  return {
    port,
    get dropped() {
      return dropped;
    },
    async start() {
      const own = ++turn;
      try {
        if (store !== undefined) await sync(store);
      } catch (error) {
        // A host that knows nothing of its runs would lose them; one with a snapshot goes on.
        if (!loaded) throw error;
        log("the agent host couldn't read its store, and goes on with the runs that it knows", {
          error: messageOf(error),
        });
      }
      // A stop that came while the store answered holds.
      if (own !== turn) return;
      loaded = true;
      stopped = false;
      void giveWay();
      // One that a `stop()` is still holding goes on once it's held.
      for (const [id, entry] of entries)
        if (entry.run === undefined && goesOn(entry.state)) goOn(id, entry);
    },
    async stop() {
      turn++;
      stopped = true;
      const under = new Map<Run, Entry>();
      for (const entry of entries.values()) {
        const { run } = entry;
        if (run === undefined) continue;
        under.set(run, entry);
        void run.done.then(() => under.delete(run));
        run.hold("host stopped");
      }
      const over = Promise.all([...under.keys()].map((run) => run.done));
      await atMost(stopTimeout, over);
      // A run that only writes its last state isn't interrupted: it pauses, or ends, by itself.
      const cut = [...under.keys()].filter((run) => run.interrupt("host stopped"));
      if (cut.length > 0) {
        log("the agent host interrupted runs that didn't pause within its stopTimeout", {
          stopTimeout,
          ...named(cut),
        });
      }
      await atMost(LAST_WRITES, over);
      if (under.size > 0) {
        log(
          "the agent host stopped before the last states of runs were written",
          named(under.keys()),
        );
        // The snapshot has these states, so those who wait for the runs, or read their events, hear
        // now what became of them, which the next instance won't tell.
        for (const { leave } of under.values()) leave?.();
        await atMost(REFUSAL, over);
      }
    },
    snapshot() {
      // Those that ended come in that order, by which they give way in the next instance too.
      const ids = [...[...entries.keys()].filter((id) => !ended.has(id)), ...ended];
      const states = ids.map((id) => stateOf(entries.get(id) as Entry));
      let total = states.reduce((sum, state) => sum + weigh(state), 0);
      if (total > maxSnapshotBytes) {
        // Without one whose end the store lacks, the next host would go on with it.
        const removable = states
          .filter(({ id, status }) => ENDED.has(status) && entries.get(id)?.behind !== true)
          .sort((a, b) => weigh(b) - weigh(a));
        const removed: AgentState[] = [];
        for (const state of removable) {
          if (total <= maxSnapshotBytes) break;
          total -= weigh(state);
          states.splice(states.indexOf(state), 1);
          removed.push(state);
        }
        if (removed.length > 0)
          log("the agent host left the largest ended runs out of its snapshot", named(removed));
      }
      const seq = Object.fromEntries(states.map(({ id }) => [id, entries.get(id)?.seq ?? 0]));
      return { version: 1, states, seq };
    },
    restore(snapshot) {
      if (!isRecord(snapshot) || snapshot.version !== 1 || !Array.isArray(snapshot.states)) {
        log("the agent host left out a snapshot in an unknown shape");
        return;
      }
      loaded = true;
      const sent = isRecord(snapshot.seq) ? snapshot.seq : {};
      const unfit: { id: string }[] = [];
      for (const stored of snapshot.states) {
        const parsed = v.safeParse(AgentStateSchema, stored);
        if (!parsed.success) {
          unfit.push({ id: isRecord(stored) ? String(stored.id) : "?" });
          continue;
        }
        const state = parsed.output as AgentState;
        const seq = sent[state.id];
        add(state.id, state, typeof seq === "number" ? seq : 0);
      }
      if (unfit.length > 0)
        log("the agent host left out states of a snapshot that don't fit", named(unfit));
    },
  };
}
