/**
 * A device whose code takes its Worker host's ends of its data channel and of its links, as code
 * that replaces built-ins of its Worker can, and posts on them what a test gives it. At its top
 * level, it replaces `EventTarget.prototype.addEventListener`, which hands it each port that the
 * host listens on after the firmware loads: the data channel, as the boot ends, then the end of
 * each link, as the link is made.
 *
 * Its configuration, all optional:
 * - `need: true`: it needs a `test.taker/v1` port below it, its peer, which another taker provides;
 * - `afterActivate`: messages that it posts on its data channel 300 ms after its `activate`.
 *
 * In the messages that it posts, each text `<shared>`, in their fields and their items, stands for
 * a `SharedArrayBuffer` of 8 bytes, which a call's input can't bring to a `chassis` taker, since it
 * can't cross a process.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */
import { connector, device, type Needs, rpc } from "racku";
import * as v from "valibot";

const Taker = connector("test.taker/v1", {
  echo: rpc(v.unknown(), v.unknown()),
  /** Posts each message on the end it names: its data channel, or the end of its newest link. */
  post: rpc(
    v.object({ on: v.picklist(["data", "link"]), messages: v.array(v.unknown()) }),
    v.null(),
  ),
  /** Logs so many warnings. */
  warn: rpc(v.number(), v.null()),
  /** Calls `echo` of its peer through its need. */
  peer: rpc(v.unknown(), v.unknown()),
  /**
   * Posts, on its data channel, a failed result whose error is `null` for the call itself, which
   * is in flight, then `null`, and answers once the call is cancelled and `echo` has been called.
   */
  stall: rpc(v.undefined(), v.null()),
});

/** The ports that the host listens on, in order: the data channel, then the ends of links. */
const taken: MessagePort[] = [];
/** The id of the last call from outside the rack, as the host received it. */
let lastCall = 0;
/** Ends the wait of `stall` for the next call of `echo`. */
let echoed = () => {};

const listen = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = function (
  this: EventTarget,
  ...[type, listener, options]: Parameters<typeof listen>
): void {
  if (type !== "message" || !(this instanceof MessagePort) || typeof listener !== "function") {
    listen.call(this, type, listener, options);
    return;
  }
  const data = taken.length === 0;
  taken.push(this);
  listen.call(
    this,
    type,
    (event: Event) => {
      const message = (event as MessageEvent<unknown>).data as { t?: unknown; id?: unknown };
      if (data && message?.t === "call" && typeof message.id === "number") lastCall = message.id;
      listener.call(this, event);
    },
    options,
  );
};

/** A message with each text `<shared>` in it replaced by a `SharedArrayBuffer` of 8 bytes. */
function revive(value: unknown): unknown {
  if (value === "<shared>") return new SharedArrayBuffer(8);
  if (Array.isArray(value)) return value.map(revive);
  if (
    typeof value !== "object" ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, revive(item)]));
}

/** The end that `on` names. */
function end(on: "data" | "link"): MessagePort {
  const port = on === "data" ? taken[0] : taken.length > 1 ? taken.at(-1) : undefined;
  if (port === undefined) throw new Error(`the taker holds no ${on} end`);
  return port;
}

const Config = v.optional(
  v.object({
    need: v.optional(v.boolean()),
    afterActivate: v.optional(v.array(v.unknown())),
  }),
);

export default device({
  model: "taker",
  needs: (config): Needs => (config?.need === true ? { peer: Taker } : {}),
  provides: { taker: Taker },
  config: Config,
  powerOn(ctx) {
    const ports = ctx.ports as { peer?: { echo(input: unknown): Promise<unknown> } };
    return {
      taker: {
        echo(input) {
          echoed();
          return input;
        },
        post({ on, messages }) {
          const port = end(on);
          for (const message of messages) port.postMessage(revive(message));
          return null;
        },
        warn(count) {
          for (let i = 0; i < count; i++) ctx.log.warn(`${i}`);
          return null;
        },
        peer(input) {
          if (ports.peer === undefined) throw new Error("the taker has no peer");
          return ports.peer.echo(input);
        },
        async stall(_input, call) {
          const port = end("data");
          const next = new Promise<void>((resolve) => {
            echoed = resolve;
          });
          port.postMessage({ t: "result", id: lastCall, ok: false, error: null });
          port.postMessage(null);
          await new Promise((resolve) => call.signal.addEventListener("abort", resolve));
          // The deadline aborts the call here as its caller's own timer is due, and an answer could
          // get there before that has fired. The caller's next call comes only after.
          await next;
          return null;
        },
      },
    };
  },
  activate(ctx, scope) {
    const messages = ctx.config?.afterActivate;
    if (messages === undefined) return;
    scope.after(300, () => {
      for (const message of messages) end("data").postMessage(message);
    });
  },
});
