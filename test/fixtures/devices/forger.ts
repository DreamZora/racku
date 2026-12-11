/**
 * A device whose code posts on its Worker's own channel, where the Worker host posts too: what a
 * test gives it, and replies to the rack's requests ahead of the host's.
 *
 * A test steers the next instance through `RACKU_TEST_FORGER` in the environment, which a Worker
 * copies when it starts: JSON, in which the text `<hole>` in a list leaves a hole, with
 * - `boot`, a reply that the device posts as it loads, for the request that loads it, which is
 *   the Worker's first: a boot, or a describe when the rack only reads what the device declares;
 * - `replies`, by the kind of a request, or by the hook of a `hook` request, the reply that the
 *   device posts for each later such request, with its id;
 * - `serve`, how many listeners the device opens in powerOn, all at once;
 * - `asks`, the asks for listeners' addresses that the device posts in powerOn, before it waits
 *   for their answers: a number of them, each for a host name of its own, or a list of the asks;
 * - `fail: "activate"`, to throw from `activate` an error whose message isn't text.
 */
import { connector, device, type Listener, RackError, rpc } from "racku";
import * as v from "valibot";

const Forger = connector("test.forger/v1", {
  /** Posts its input on the Worker's own channel. */
  post: rpc(v.unknown(), v.null()),
  /** Throws an error whose message isn't text, or a RackError whose code isn't. */
  fail: rpc(v.picklist(["message", "code"]), v.null()),
  /** Crashes the device from a task of its own, once it has answered. */
  crash: rpc(v.undefined(), v.null()),
  /** The URL of its first listener, or null without one. */
  url: rpc(v.undefined(), v.nullable(v.string())),
  /**
   * What the instance saw on its Worker's channel: the listeners that its powerOn inherited,
   * and the answers to its asks, in their order, `ok` or the code of the refusal.
   */
  seen: rpc(v.undefined(), v.object({ inherited: v.unknown(), answers: v.array(v.string()) })),
});

const steer = JSON.parse(process.env.RACKU_TEST_FORGER ?? "{}", (_key, value: unknown) =>
  value === "<hole>" ? undefined : value,
) as {
  boot?: Record<string, unknown>;
  replies?: Record<string, Record<string, unknown>>;
  serve?: number;
  asks?: number | Record<string, unknown>[];
  fail?: string;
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

/** The Worker's own channel, as device code reaches it. */
const channel = globalThis as unknown as {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
};

/** The first id of the device's asks, far from those of the host's. */
const FIRST_ASK = 1_000_000;
/** The answers to the device's asks, by id. */
const answers = new Map<number, string>();
/** Settles once every ask has its answer. */
const allAnswered = Promise.withResolvers<void>();
let inherited: unknown;

if (steer.boot !== undefined) channel.postMessage({ ...steer.boot, id: 1 });

// Bun runs the microtasks of a message once all its listeners have run, so this listener, which
// comes after the host's, posts before the host's reply does.
channel.addEventListener("message", (event) => {
  const message = event.data as {
    id?: unknown;
    op?: unknown;
    hook?: unknown;
    listeners?: unknown;
    ok?: unknown;
    error?: { code?: unknown };
  };
  if (message.op === "answer") {
    if (typeof message.id !== "number" || message.id < FIRST_ASK) return;
    answers.set(message.id, message.ok === true ? "ok" : String(message.error?.code));
    if (answers.size === asks.length) allAnswered.resolve();
    return;
  }
  if (message.op === "hook" && message.hook === "powerOn") inherited = message.listeners;
  const kind = message.op === "hook" ? message.hook : message.op;
  const reply = typeof kind === "string" ? steer.replies?.[kind] : undefined;
  if (reply !== undefined) channel.postMessage({ ...reply, id: message.id });
});

/** An error whose message is an object without a conversion to text. */
function untextual(): Error {
  const error = new Error("replaced");
  (error as { message: unknown }).message = { toString: 1 };
  return error;
}

/** Posts the asks, and waits for their answers, at most 5 s. */
async function ask(): Promise<void> {
  for (const [index, ask] of asks.entries()) {
    channel.postMessage({ op: "ask", id: FIRST_ASK + index, ask });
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
          channel.postMessage(message);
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
        }),
      },
    };
  },
  activate() {
    if (steer.fail === "activate") throw untextual();
  },
});
