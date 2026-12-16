/**
 * A device whose code takes its Worker's control port, as code that replaces built-ins of its
 * Worker can, and posts there, where the Worker host posts too: what a test gives it, and replies
 * to the rack's requests ahead of the host's.
 *
 * At its top level, it replaces `MessagePort.prototype.postMessage`, which hands it the control
 * port as `this` with the host's reply to the request that loaded it, the Worker's first: a boot,
 * or a describe when the rack only reads what the device declares. It posts the reply that a test
 * steers it to post for that request ahead of the host's, then listens on the port, and posts its
 * messages there.
 *
 * A test steers the next instance through `RACKU_TEST_FORGER` in the environment, which a Worker
 * copies when it starts: JSON, in which the text `<hole>` in a list leaves a hole, and the text
 * `<bigint:N>` stands for the `bigint` N, with
 * - `boot`, a reply that the device posts for the request that loads it, ahead of the host's;
 * - `replies`, by the kind of a request, or by the hook of a `hook` request, the reply that the
 *   device posts for each later such request, with its id;
 * - `serve`, how many listeners the device opens in powerOn, all at once;
 * - `asks`, the asks for listeners' addresses that the device posts in powerOn, before it waits
 *   for their answers: a number of them, each for a host name of its own, or a list of the asks,
 *   in which `<hostname:N>` stands for a host name of N characters, `h` repeated;
 * - `fail: "activate"`, to throw from `activate` an error whose message isn't text;
 * - `library: true`, to post on its Worker's own channel through `parentPort` as it loads, as a
 *   library may.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#tests
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 */
import { parentPort } from "node:worker_threads";
import { connector, device, type Listener, RackError, rpc } from "racku";
import * as v from "valibot";

const Forger = connector("test.forger/v1", {
  /** Posts its input on the control port. */
  post: rpc(v.unknown(), v.null()),
  /** Throws an error whose message isn't text, or a RackError whose code isn't. */
  fail: rpc(v.picklist(["message", "code"]), v.null()),
  /** Crashes the device from a task of its own, once it has answered. */
  crash: rpc(v.undefined(), v.null()),
  /** The URL of its first listener, or null without one. */
  url: rpc(v.undefined(), v.nullable(v.string())),
  /**
   * What the instance saw on its control port: the listeners that its powerOn inherited, the
   * answers to its asks, in their order, `ok` or the code of the refusal, and of each refusal, in
   * its order, the lengths of its message and of its `data.listener`, with the last 16 characters
   * of each, so that a long host name in a refusal doesn't come back whole.
   */
  seen: rpc(
    v.undefined(),
    v.object({
      inherited: v.unknown(),
      answers: v.array(v.string()),
      refusals: v.array(
        v.object({
          message: v.number(),
          messageEnd: v.string(),
          listener: v.number(),
          listenerEnd: v.string(),
        }),
      ),
    }),
  ),
});

const steer = JSON.parse(process.env.RACKU_TEST_FORGER ?? "{}", (_key, value: unknown) => {
  if (value === "<hole>") return undefined;
  // A reply's data may hold a bigint, which JSON can't.
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
  if (typeof value === "string" && /^<bigint:-?\d+>$/.test(value))
    return BigInt(value.slice(8, -1));
  // An ask's host name may be longer than the environment should carry.
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  if (typeof value === "string" && /^<hostname:\d+>$/.test(value)) {
    return "h".repeat(Number(value.slice(10, -1)));
  }
  return value;
}) as {
  boot?: Record<string, unknown>;
  replies?: Record<string, Record<string, unknown>>;
  serve?: number;
  asks?: number | Record<string, unknown>[];
  fail?: string;
  library?: boolean;
};

/** The asks that the device posts in powerOn. */
const asks: Record<string, unknown>[] = Array.isArray(steer.asks)
  ? steer.asks
  : Array.from({ length: steer.asks ?? 0 }, (_, index) => {
      const port = 40_000 + index;
      return {
        kind: "reserve",
        hostname: `forged-${index}.test`,
        declared: port,
        ordinal: 0,
        port,
      };
    });

// As a library written for node:worker_threads may, before the device takes the port.
if (steer.library === true) parentPort?.postMessage({ library: "loaded" });

/** The first id of the device's asks, far from those of the host's. */
const FIRST_ASK = 1_000_000;
/** The answers to the device's asks, by id. */
const answers = new Map<number, string>();
/** What each refusal of an ask held, by the ask's id. */
const refusals = new Map<
  number,
  { message: number; messageEnd: string; listener: number; listenerEnd: string }
>();
/** Settles once every ask has its answer. */
const allAnswered = Promise.withResolvers<void>();
let inherited: unknown;

/** The control port, once the host's reply to the request that loaded the device handed it over. */
let control: MessagePort | undefined;

/** `postMessage` of every port, as the Worker had it. */
const send = MessagePort.prototype.postMessage;

/** Posts on the control port. */
function post(message: unknown): void {
  if (control === undefined) throw new Error("the forger holds no control port");
  send.call(control, message);
}

/** Whether `message` is the host's reply to a request: an id and an outcome, of no other kind. */
function isReply(message: unknown): message is { id: unknown } {
  if (typeof message !== "object" || message === null) return false;
  return "id" in message && "ok" in message && !("op" in message) && !("t" in message);
}

// The first reply that the host posts after the firmware loaded answers the request that loaded
// it, on the control port.
MessagePort.prototype.postMessage = function (this: MessagePort, ...args: unknown[]): void {
  if (control === undefined && isReply(args[0])) {
    control = this;
    if (steer.boot !== undefined) post({ ...steer.boot, id: args[0].id });
    // The host listens on the port from the Worker's first message on.
    this.addEventListener("message", onRequest);
  }
  Reflect.apply(send, this, args);
} as typeof send;

// Bun runs the microtasks of a message once all its listeners have run, so this listener, which
// comes after the host's, posts before the host's reply does.
function onRequest(event: Event): void {
  const message = (event as MessageEvent<unknown>).data as {
    id?: unknown;
    op?: unknown;
    hook?: unknown;
    listeners?: unknown;
    ok?: unknown;
    error?: { code?: unknown; message?: unknown; data?: { listener?: unknown } };
  };
  if (message.op === "answer") {
    if (typeof message.id !== "number" || message.id < FIRST_ASK) return;
    answers.set(message.id, message.ok === true ? "ok" : String(message.error?.code));
    if (message.ok !== true) {
      const text = String(message.error?.message);
      const listener = String(message.error?.data?.listener);
      refusals.set(message.id, {
        message: text.length,
        messageEnd: text.slice(-16),
        listener: listener.length,
        listenerEnd: listener.slice(-16),
      });
    }
    if (answers.size === asks.length) allAnswered.resolve();
    return;
  }
  if (message.op === "hook" && message.hook === "powerOn") inherited = message.listeners;
  const kind = message.op === "hook" ? message.hook : message.op;
  const reply = typeof kind === "string" ? steer.replies?.[kind] : undefined;
  if (reply !== undefined) post({ ...reply, id: message.id });
}

/**
 * A message with each text `<shared>` in it, in its fields and its items, replaced by a
 * `SharedArrayBuffer` of 8 bytes, which a call's input can't bring to a `chassis` forger, since it
 * can't cross a process.
 *
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#tests
 */
function revive(value: unknown): unknown {
  if (value === "<shared>") return new SharedArrayBuffer(8);
  if (Array.isArray(value)) return value.map(revive);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, revive(item)]));
}

/** An error whose message is an object without a conversion to text. */
function untextual(): Error {
  const error = new Error("replaced");
  (error as { message: unknown }).message = { toString: 1 };
  return error;
}

/** Posts the asks, and waits for their answers, at most 5 s. */
async function ask(): Promise<void> {
  for (const [index, ask] of asks.entries()) {
    post({ op: "ask", id: FIRST_ASK + index, ask });
  }
  await Promise.race([allAnswered.promise, Bun.sleep(5_000)]);
}

let first: Listener | undefined;

export default device({
  model: "forger",
  provides: { forger: Forger },
  async powerOn(ctx) {
    const opened = await Promise.all(
      Array.from({ length: steer.serve ?? 0 }, () =>
        ctx.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("forger") }),
      ),
    );
    first = opened[0];
    if (asks.length > 0) await ask();
    return {
      forger: {
        post(message) {
          post(revive(message));
          return null;
        },
        fail(kind) {
          if (kind === "message") throw untextual();
          throw new RackError(7 as unknown as string, "a code that isn't text");
        },
        crash() {
          setTimeout(() => {
            throw new Error("crashed on purpose");
          });
          return null;
        },
        url: () => first?.url.href ?? null,
        seen: () => ({
          inherited,
          answers: [...answers].sort(([a], [b]) => a - b).map(([, answer]) => answer),
          refusals: [...refusals].sort(([a], [b]) => a - b).map(([, refusal]) => refusal),
        }),
      },
    };
  },
  activate() {
    if (steer.fail === "activate") throw untextual();
  },
});
