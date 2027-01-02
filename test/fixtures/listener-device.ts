/**
 * The device of the listener tests, which serves HTTP and WebSocket on listeners of its own.
 * `devices/listener.ts` mounts it without a state handover, `devices/listener-state.ts` with one,
 * and `devices/listener-cold.ts` with one in cold swaps.
 *
 * A test steers the next instance through `RACKU_TEST_LISTENER` in the environment, which a
 * Worker copies when it starts: JSON with
 * - `fail`: the hook that the instance fails, with the URL of its first listener in the message;
 * - `busyMs`: how long the instance keeps its thread busy as the rack has it stop its listeners,
 *   before they stop;
 * - `lateMs`: how long it does once it listens, before the rack hears of that;
 * - `wait`: the hook that waits before it goes on, for how many ms, and logs that it does, or
 *   `serve`, by which it does so between its first listener and the next;
 * - `spin`: the hook that keeps the thread busy, and for how many ms;
 * - `jam`: a pipe that `/jam` blocks the thread on, and with `jamIn` the hook of that name;
 * - `reverse`: the instance opens its listeners last to first;
 * - `loads`: the file without which the device doesn't finish loading;
 * - `crashMs`: how long after its `activate` the instance crashes;
 * - `endMs`: how long native code holds the thread when the rack asks it to end;
 * - `badClose`: each WebSocket has a `close` of the device's own, which throws;
 * - `exited`: the file that the device's own listener of its thread's `exit` writes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  device,
  fileResponse,
  type Listener,
  type ListenerHandlers,
  type ListenerTls,
  type NoPorts,
  RackError,
  type ServeOptions,
  wholeResponse,
} from "racku";
import * as v from "valibot";
import { ListenerControl, PairPaths } from "./connectors.ts";

const Address = v.object({ port: v.number(), hostname: v.optional(v.string()) });

/** The configuration of the device. */
export const ListenerConfig = v.optional(
  v.object({
    port: v.optional(v.number(), 0),
    hostname: v.optional(v.string()),
    label: v.optional(v.string(), "v1"),
    tls: v.optional(v.union([PairPaths, v.array(PairPaths)])),
    allowedHosts: v.optional(v.array(v.string())),
    maxRequestBodySize: v.optional(v.number()),
    idleTimeout: v.optional(v.number()),
    maxPayloadLength: v.optional(v.number()),
    maxBuffered: v.optional(v.number()),
    /** How long the state handover's snapshot takes, in ms. */
    snapshotMs: v.optional(v.number(), 0),
    /** Catches a rejection of the first serve() and powers on all the same. */
    catchServe: v.optional(v.boolean(), false),
    /** Calls serve() once more from activate, which must fail. */
    lateServe: v.optional(v.boolean(), false),
    /** More listeners, after the first. */
    more: v.optional(v.array(Address), []),
    /** Opens every listener at once, with serve() calls that don't wait for each other. */
    atOnce: v.optional(v.boolean(), false),
  }),
  {},
);

type Config = v.InferOutput<typeof ListenerConfig>;
type Data = { id: number };

const steer = JSON.parse(process.env.RACKU_TEST_LISTENER ?? "{}") as {
  fail?: string;
  busyMs?: number;
  lateMs?: number;
  wait?: { hook: string; ms: number };
  spin?: { hook: string; ms: number };
  jam?: string;
  jamIn?: string;
  reverse?: boolean;
  loads?: string;
  crashMs?: number;
  endMs?: number;
  badClose?: boolean;
  exited?: string;
};
const { busyMs = 0, endMs, exited, lateMs = 0, loads } = steer;
if (busyMs > 0 || lateMs > 0) {
  // racku stops a listener with stop(), and a server that only checks a port with stop(true).
  const serve = Bun.serve;
  Reflect.set(Bun, "serve", (options: Parameters<typeof serve>[0]) => {
    const server = serve(options);
    const { stop } = server;
    server.stop = (force) => {
      if (force !== true) spin(busyMs);
      return stop.call(server, force);
    };
    spin(lateMs);
    return server;
  });
}
if (exited !== undefined) process.on("exit", () => writeFileSync(exited, "exited"));
if (endMs !== undefined) process.exit = () => Bun.sleepSync(endMs) as never;
if (loads !== undefined) while (!existsSync(loads)) await Bun.sleep(1);
/** Which instance this is: every instance of the device has its own. */
const instance = Math.random().toString(36).slice(2, 8);
let label = "v1";
let served = 0;
const closes: number[] = [];
const sockets = new Map<number, Bun.ServerWebSocket<Data>>();
let nextSocket = 1;
let first: Listener<Data> | undefined;
let lateServe: string | undefined;
/** What the calls of `hold` wait for, until a request for `/let-go` comes. */
const letGo = Promise.withResolvers<undefined>();

/**
 * Keeps the thread busy in JavaScript for `ms`. It reads the clock only at every 1,000th turn: a
 * loop that calls `Date.now()` at each turn is nearly always in that native function, where a
 * termination doesn't take effect, so that on a busy machine its thread takes seconds to end.
 */
function spin(ms: number): void {
  const until = Date.now() + ms;
  for (let turn = 1; turn % 1_000 !== 0 || Date.now() < until; turn++) {
    // Busy on purpose: the event loop gets no turn.
  }
}

/** Has a hook do what the test steers it to: wait, block the thread, or fail. */
async function steered(hook: string, log: { info(message: string): void }): Promise<void> {
  if (steer.wait?.hook === hook) {
    log.info(`waiting in ${hook}`);
    await Bun.sleep(steer.wait.ms);
  }
  if (steer.spin?.hook === hook) spin(steer.spin.ms);
  if (steer.jamIn === hook && steer.jam !== undefined) readFileSync(steer.jam);
  if (steer.fail !== hook) return;
  throw new RackError("TEST_FAILED", `${hook} failed on purpose at ${first?.url.href}`);
}

function tlsOf(
  config: Pick<Config, "tls">,
  baseDir: string,
): ListenerTls | ListenerTls[] | undefined {
  const pair = (p: v.InferOutput<typeof PairPaths>): ListenerTls => ({
    cert: Bun.file(join(baseDir, p.cert)),
    key: Bun.file(join(baseDir, p.key)),
    ...(p.serverName === undefined ? {} : { serverName: p.serverName }),
  });
  if (config.tls === undefined) return undefined;
  return Array.isArray(config.tls) ? config.tls.map(pair) : pair(config.tls);
}

function handlers(): ListenerHandlers<Data> {
  return {
    async fetch(request, listener) {
      const url = new URL(request.url);
      served++;
      switch (url.pathname) {
        case "/who":
          return new Response(`${label}:${instance} ${served}`);
        case "/slow":
          await Bun.sleep(Number(url.searchParams.get("ms") ?? 300));
          return new Response(`${label}:${instance} slow`);
        case "/long":
          // Lifts Bun's timer for this request, which would cut an exchange this long.
          listener.timeout(request, 0);
          await Bun.sleep(Number(url.searchParams.get("ms") ?? 300));
          return new Response(`${label}:${instance} long`);
        case "/ip":
          return new Response(listener.requestIP(request)?.address ?? "none");
        case "/throw":
          throw new Error("thrown on purpose");
        case "/stream": {
          const n = Number(url.searchParams.get("n") ?? 5);
          const gap = Number(url.searchParams.get("gap") ?? 50);
          let sent = 0;
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (sent > 0) await Bun.sleep(gap);
              if (sent === n) {
                controller.close();
                return;
              }
              controller.enqueue(new TextEncoder().encode(`${label}:${instance} ${sent++}\n`));
            },
          });
          return new Response(body);
        }
        case "/body":
          return new Response(String((await request.arrayBuffer()).byteLength));
        case "/whole": {
          // A body in memory, answered after an await, as most devices answer.
          await Bun.sleep(1);
          const size = Number(url.searchParams.get("size") ?? 20_000);
          return wholeResponse(request, new Uint8Array(size).fill(7));
        }
        case "/file":
          // The file that the query names, answered after an await.
          await Bun.sleep(1);
          return fileResponse(url.searchParams.get("path") ?? "");
        case "/ws": {
          const id = nextSocket++;
          if (listener.upgrade(request, { data: { id } })) return undefined;
          return new Response("upgrade failed", { status: 400 });
        }
        case "/block":
          spin(Number(url.searchParams.get("ms") ?? 3_000));
          return new Response("blocked");
        case "/jam":
          // Blocks the thread in a system call until the test releases the pipe.
          if (steer.jam !== undefined) readFileSync(steer.jam);
          return new Response("jammed");
        case "/let-go":
          letGo.resolve(undefined);
          return new Response("let go");
        case "/crash":
          setTimeout(() => process.exit(3), 10);
          return new Response("crashing");
        default:
          return new Response("not found", { status: 404 });
      }
    },
    routes: {
      "/route/:name": (request) => new Response(`${label} route ${request.params.name}`),
      "/static": new Response("static"),
      "/methods": { POST: () => new Response(`${label} post`) },
    },
    error: (error) => new Response(`handled: ${error.message}`, { status: 500 }),
    websocket: {
      open(ws) {
        if (steer.badClose === true) {
          ws.close = () => {
            throw new Error("closing failed on purpose");
          };
        }
        sockets.set(ws.data.id, ws);
        ws.subscribe("news");
        ws.send(`${label}:${instance} open ${ws.data.id}`);
      },
      async message(ws, message) {
        const text = typeof message === "string" ? message : `${message.byteLength} bytes`;
        if (text === "slow") {
          await Bun.sleep(400);
          ws.send(`${label}:${instance} slow done`);
          return;
        }
        ws.send(`${label}:${instance} ${text}`);
      },
      close(ws, code) {
        sockets.delete(ws.data.id);
        closes.push(code);
      },
    },
  };
}

/** The device, with or without a state handover, replaced by hot or cold swaps. */
export function listenerDevice(model: string, handover: boolean, swap: "hot" | "cold" = "hot") {
  return device<NoPorts, { control: typeof ListenerControl }, typeof ListenerConfig>({
    model,
    swap,
    config: ListenerConfig,
    provides: { control: ListenerControl },
    async powerOn(ctx) {
      label = ctx.config.label;
      const options = (address: { port: number; hostname?: string | undefined }) => {
        const serve: ServeOptions<Data> = { ...handlers(), port: address.port };
        if (address.hostname !== undefined) serve.hostname = address.hostname;
        const { allowedHosts, maxRequestBodySize, idleTimeout, maxPayloadLength, maxBuffered } =
          ctx.config;
        if (allowedHosts !== undefined) serve.allowedHosts = allowedHosts;
        if (maxRequestBodySize !== undefined) serve.maxRequestBodySize = maxRequestBodySize;
        if (idleTimeout !== undefined) serve.idleTimeout = idleTimeout;
        serve.websocket = {
          ...serve.websocket,
          ...(maxPayloadLength === undefined ? {} : { maxPayloadLength }),
          ...(maxBuffered === undefined ? {} : { maxBuffered }),
        };
        return serve;
      };
      const main = options(ctx.config);
      const tls = tlsOf(ctx.config, ctx.baseDir);
      if (tls !== undefined) main.tls = tls;
      const all = [main, ...ctx.config.more.map(options)];
      if (steer.reverse === true) all.reverse();
      if (ctx.config.atOnce) {
        const opened = await Promise.all(all.map((each) => ctx.serve(each)));
        first = opened[all.indexOf(main)];
      } else {
        for (const [place, each] of all.entries()) {
          if (place === 1) await steered("serve", ctx.log);
          if (each !== main) await ctx.serve(each);
          else if (ctx.config.catchServe) {
            try {
              first = await ctx.serve(main);
            } catch {
              // On purpose: the device powers on without its listener, which the rack refuses.
            }
          } else first = await ctx.serve(main);
        }
      }
      await steered("powerOn", ctx.log);
      return {
        control: {
          url: () => first?.url.href ?? "",
          async setTls(paths) {
            const tls = tlsOf({ tls: paths }, ctx.baseDir);
            if (tls !== undefined) await first?.setTls(tls);
          },
          publish: ({ topic, data }) => first?.publish(topic, data) ?? 0,
          reload(next) {
            label = next;
            first?.reload(handlers());
          },
          async flood({ id, size, count }) {
            const ws = sockets.get(id);
            let sent = 0;
            const chunk = new Uint8Array(size);
            for (let i = 0; i < count && ws !== undefined; i++) {
              if (ws.send(chunk) === 0) break;
              sent++;
              if (i % 16 === 0) await Bun.sleep(1);
            }
            return { sent, closed: !sockets.has(id) };
          },
          hold: () => letGo.promise,
          state: () => ({
            label: lateServe === undefined ? label : `${label} ${lateServe}`,
            served,
            closes: [...closes],
          }),
        },
      };
    },
    async selfTest(ctx) {
      await steered("selfTest", ctx.log);
    },
    async activate(ctx) {
      await steered("activate", ctx.log);
      if (steer.crashMs !== undefined) {
        setTimeout(() => {
          throw new Error("crashed on purpose");
        }, steer.crashMs);
      }
      if (ctx.config.lateServe) {
        await ctx.serve({ port: 0, fetch: () => new Response("late") }).then(
          () => {
            lateServe = "served late";
          },
          (error: unknown) => {
            lateServe = error instanceof RackError ? error.code : String(error);
          },
        );
      }
    },
    ...(handover
      ? {
          async snapshot(ctx) {
            ctx.log.info("hook", { hook: "snapshot" });
            if (ctx.config.snapshotMs > 0) await Bun.sleep(ctx.config.snapshotMs);
            return { served };
          },
          async restore(ctx, state) {
            await steered("restore", ctx.log);
            const parsed = v.safeParse(v.object({ served: v.number() }), state);
            if (parsed.success) served = parsed.output.served;
          },
        }
      : {}),
    async powerOff(ctx) {
      await steered("powerOff", ctx.log);
    },
  });
}
