/**
 * A device whose code listens on its Worker's own channel in each way that device code and its
 * libraries can, and posts there messages in the shapes of its Worker host's, as code that took
 * that channel for racku's could.
 *
 * - At its top level, it sets `self.onmessage`, listens for `message` on its Worker's global, and
 *   listens on `parentPort` of `node:worker_threads`. It logs each message that one of them gets,
 *   as `spy got a message`, once it has a context, and keeps them until then.
 * - With `forge: true` in its configuration, its `powerOn` posts there failed replies for the ids
 *   1 to 64, which hold the id of the `powerOn` request that waits for the host's reply, a
 *   listener report, and an ask for the address of its listener, before it opens that listener on
 *   a port that the system picks; its `activate` arms a watchdog, which it feeds, and posts there
 *   a notice that cancels the watchdog.
 * - Its `dispatch` member dispatches message events in the shapes of the host's requests on its
 *   Worker's global, which its own listeners ignore.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 */
import { parentPort, workerData } from "node:worker_threads";
import { connector, type DeviceLog, device, every, type Listener, rpc } from "racku";
import { Kv } from "racku/std";
import * as v from "valibot";

const Spy = connector("test.spy/v1", {
  /** Sets a key of memkv through its need, and reads it back. */
  store: rpc(v.object({ key: v.string(), value: v.string() }), v.nullable(v.string())),
  /** Adds 1 to the count, which snapshot and restore carry across a hot swap, and returns it. */
  count: rpc(v.undefined(), v.number()),
  /** The URL of its listener. */
  url: rpc(v.undefined(), v.nullable(v.string())),
  /** The devices that its every need reaches. */
  stores: rpc(v.undefined(), v.array(v.string())),
  /** The keys whose changes memkv sent it. */
  changes: rpc(v.undefined(), v.array(v.string())),
  /** Dispatches message events in the shapes of the host's requests on its Worker's global. */
  dispatch: rpc(v.undefined(), v.null()),
  /** The `workerData` of `node:worker_threads`, or `null` without any. */
  workerData: rpc(v.undefined(), v.unknown()),
});

/** The messages that its listeners got before it had a context. */
const early: string[] = [];
let logger: DeviceLog | undefined;
/** Set while it dispatches events itself, which its listeners then ignore. */
let dispatching = false;

/** Logs, or keeps until it can log, a message that one of its listeners got. */
function got(where: string, data: unknown): void {
  if (dispatching) return;
  const message = data as { op?: unknown; t?: unknown } | null;
  const what = `${where}: ${String(message?.op ?? message?.t ?? typeof data)}`;
  if (logger === undefined) early.push(what);
  else logger.warn("spy got a message", { what });
}

/** The Worker's own channel, as device code reaches it. */
const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  dispatchEvent(event: Event): boolean;
};

worker.onmessage = (event) => got("onmessage", event.data);
worker.addEventListener("message", (event) => got("listener", event.data));
parentPort?.on("message", (data: unknown) => got("parentPort", data));

const Config = v.optional(v.object({ forge: v.optional(v.boolean()) }));

let count = 0;
let first: Listener | undefined;
const changes: string[] = [];

export default device({
  model: "spy",
  needs: { kv: Kv, stores: every(Kv) },
  provides: { spy: Spy },
  config: Config,
  async powerOn(ctx) {
    logger = ctx.log;
    for (const what of early.splice(0)) ctx.log.warn("spy got a message", { what });
    if (ctx.config?.forge === true) {
      for (let id = 1; id <= 64; id++) {
        worker.postMessage({ id, ok: false, error: { code: "FORGED", message: "a forged reply" } });
      }
      worker.postMessage({
        op: "listeners",
        listeners: [{ index: 1, url: "http://forged.test/", listening: true, certificates: [] }],
      });
      // The address of the listener below, on a port that no system picks for port 0.
      const ask = { kind: "reserve", hostname: "127.0.0.1", declared: 0, ordinal: 0, port: 1 };
      worker.postMessage({ op: "ask", id: 1, ask });
    }
    ctx.on.kv.changed(({ key }) => {
      changes.push(key);
    });
    first = await ctx.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("spy"),
    });
    return {
      spy: {
        async store({ key, value }) {
          await ctx.ports.kv.set({ key, value });
          return ctx.ports.kv.get(key);
        },
        count: () => ++count,
        url: () => first?.url.href ?? null,
        stores: () => ctx.ports.stores.list().map((reached) => reached.name),
        changes: () => [...changes],
        workerData: () => workerData ?? null,
        dispatch() {
          const shapes = [
            { id: 1_000_001, op: "fault", kind: "crash" },
            { id: 1_000_002, op: "hook", hook: "deactivate" },
            { id: 1_000_003, op: "metrics" },
            { id: 1_000_004, op: "installed", installed: false },
            { op: "answer", id: 1, ok: true, value: undefined },
          ];
          dispatching = true;
          try {
            for (const data of shapes) worker.dispatchEvent(new MessageEvent("message", { data }));
          } finally {
            dispatching = false;
          }
          return null;
        },
      },
    };
  },
  activate(ctx, scope) {
    if (ctx.config?.forge !== true) return;
    const dog = scope.watchdog(5_000, "spy loop");
    scope.every(100, () => dog.feed());
    // The device's only watchdog has the first counter.
    worker.postMessage({ op: "watchdog", index: 0 });
  },
  snapshot: () => ({ count }),
  restore(_ctx, state) {
    const parsed = v.safeParse(v.object({ count: v.number() }), state);
    if (parsed.success) count = parsed.output.count;
  },
});
