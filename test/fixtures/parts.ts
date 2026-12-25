/**
 * Device files for tests of where the devices of a rack sit: parts that provide and need
 * connectors of letters, own copies and every needs included, and that report what they reach.
 * A part fails, waits, or crashes as its test asks.
 */
import type { RackHandle } from "racku";
import { type Recorder, type TempApp, tempApp, waitFor } from "./app.ts";

export const CONNECTORS = `import { connector, rpc } from "racku";
import * as v from "valibot";

/** Names the instance that answers, with its version. */
const letter = (id: string) => connector(id, { name: rpc(v.undefined(), v.string()) });
export const B = letter("demo.b/v1");
export const D = letter("demo.d/v1");
export const D2 = letter("demo.d/v2");
export const E = letter("demo.e/v1");
export const P = letter("demo.p/v1");
export const Tool = letter("demo.tool/v1");
export const Part = connector("demo.part/v1", {
  reaches: rpc(v.undefined(), v.record(v.string(), v.unknown())),
});
`;

/** A connector of {@link CONNECTORS} that parts provide and need. */
export type Letter = "B" | "D" | "D2" | "E" | "P" | "Tool";

/** What a part declares and does. */
export interface PartOptions {
  /** Its version, which its answers name: 1 unless given. */
  v?: number;
  /** The connectors that it needs, each as a need of the letter in lower case, without a digit. */
  needs?: Letter[];
  /** The connectors of which it needs a copy of its own. */
  owns?: Letter[];
  /** Whether it has an every need for `Tool`, named `tools`. */
  host?: boolean;
  /** For how many milliseconds a host's thread works each time that what it reaches changes. */
  busy?: number;
  /** The connector that it provides. */
  gives?: Letter;
  /** The port on which it provides it: `main` unless given. */
  port?: string;
  priority?: number;
  height?: number;
  cold?: boolean;
  /**
   * Whether its `powerOn` calls each need, and a host's each of its tools, or the needs of these
   * connectors only, so that it fails while one doesn't answer.
   */
  calls?: boolean | Letter[];
  /**
   * Whether its `powerOn` waits until the app has a file `go`, for at most 10 seconds. A part that
   * waits, for this or for the end of `stall`, logs `held`.
   */
  waits?: boolean;
  /**
   * Whether its `powerOn`, or its file as it loads, waits while the app has a file `stall`, for at
   * most 10 seconds.
   */
  stalls?: boolean | "load";
  /** Whether its `powerOn` throws. */
  fails?: boolean;
  /**
   * For how many milliseconds its thread blocks, as native code does, once such a call failed. The
   * app then has a file `blocks`.
   */
  blocks?: number;
  /**
   * Whether the rack has the error before its thread blocks, rather than none until hookTimeout. The
   * rack can end the thread first, now and then.
   */
  blocksLate?: boolean;
  /**
   * For how many milliseconds its `powerOn` goes on once such a call failed, without blocking its
   * thread. The app then has a file `lingers`.
   */
  lingers?: number;
  /** Whether it asks each of its needs before it answers, so that a call to it fails with theirs. */
  passes?: boolean;
  /**
   * Whether it calls each of its needs, and a host each of its tools, again and again while the app
   * has a file `loop`, and crashes with the first call that fails.
   */
  loops?: boolean;
}

/** The device file of a part, for a directory of the app. */
export function part(model: string, options: PartOptions = {}): string {
  const { v = 1, needs = [], owns = [], host = false, gives, height = 1, priority = 0 } = options;
  const { port = "main" } = options;
  const low = (letter: Letter) => letter.toLowerCase().replace(/\d/, "");
  const declared = [
    ...needs.map((letter) => `${low(letter)}: C.${letter}`),
    ...owns.map((letter) => `${low(letter)}: own(C.${letter})`),
    ...(host ? ["tools: every(C.Tool)"] : []),
  ];
  const wired = JSON.stringify([...needs, ...owns].map(low));
  const { calls = false } = options;
  return `import { device, every, own } from "racku";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import * as C from "../connectors.ts";

const stalled = () => existsSync(import.meta.dir + "/../stall");
const until = Date.now() + 10_000;
while (${options.stalls === "load"} && stalled() && Date.now() < until) await Bun.sleep(5);

const crash = import.meta.dir + "/../crash-${model}";
setInterval(() => {
  if (!existsSync(crash)) return;
  rmSync(crash);
  process.exit(7);
}, 10).unref();

const call = async (ctx) => {
  for (const need of ${wired}) await ctx.ports[need].name(undefined);
  const tools = ${host} ? ctx.ports.tools.list() : [];
  for (const { name } of tools) await ctx.ports.tools.get(name).name(undefined);
};

export default device({
  model: "${model}",
  height: ${height},
  priority: ${priority},
  swap: "${options.cold ? "cold" : "hot"}",
  needs: { ${declared.join(", ")} },
  provides: { part: C.Part${gives === undefined ? "" : `, ${port}: C.${gives}`} },
  async powerOn(ctx) {
    const until = Date.now() + 10_000;
    const held = () =>
      (${options.waits ?? false} && !existsSync(import.meta.dir + "/../go")) ||
      (${options.stalls === true} && stalled());
    if (held()) ctx.log.info("held");
    while (held() && Date.now() < until) await Bun.sleep(5);
    if (${host}) {
      ctx.ports.tools.changed(() => {
        const end = Date.now() + ${options.busy ?? 0};
        while (Date.now() < end);
      });
    }
    if (${options.fails ?? false}) throw new Error("${model}${v} fails");
    try {
      if (${calls === true}) await call(ctx);
      for (const need of ${JSON.stringify(Array.isArray(calls) ? calls.map(low) : [])}) {
        await ctx.ports[need].name(undefined);
      }
    } catch (error) {
      const block = (turns) => {
        if (turns > 0) return queueMicrotask(() => block(turns - 1));
        writeFileSync(import.meta.dir + "/../blocks", "");
        Bun.sleepSync(${options.blocks ?? 0});
      };
      if (${options.blocks !== undefined}) block(${options.blocksLate ? 20 : 0});
      if (${options.lingers !== undefined}) {
        writeFileSync(import.meta.dir + "/../lingers", "");
        await Bun.sleep(${options.lingers ?? 0});
      }
      throw error;
    }
    return {
      part: {
        reaches: async () => {
          const reached: Record<string, unknown> = {};
          for (const need of ${wired}) {
            reached[need] = await ctx.ports[need].name(undefined).catch((error) => error.code);
          }
          if (${host}) reached.tools = ctx.ports.tools.list().map((tool) => tool.name);
          return reached;
        },
      },
      ${port}: {
        name: async () => {
          if (${options.passes ?? false}) await call(ctx);
          return ctx.slot.name + ${v};
        },
      },
    };
  },
  activate(ctx, scope) {
    ctx.log.info("active");
    void (async () => {
      while (${options.loops ?? false} && !scope.signal.aborted) {
        await Bun.sleep(5);
        if (existsSync(import.meta.dir + "/../loop")) await call(ctx);
      }
    })();
  },
});
`;
}

/** A temp app with the connectors and `files`, by path, which `apps` holds for removal. */
export async function partsApp(apps: TempApp[], files: Record<string, string>): Promise<TempApp> {
  const app = await tempApp();
  apps.push(app);
  await app.write("connectors.ts", CONNECTORS);
  for (const [path, content] of Object.entries(files)) await app.write(path, content);
  return app;
}

/** What a test asks of a rack of parts in `app`. */
export const parts = (app: TempApp, running: RackHandle) => ({
  /** Each device with its slot, from the bottom up, such as `U1 d`. */
  sit: () => running.status().map((status) => `U${status.u} ${status.name}`),
  state: (name: string) => running.status().find((status) => status.name === name)?.state,
  crashes: (name: string) => running.status().find((status) => status.name === name)?.crashes,
  /**
   * How many instances of a device have served. Unlike its state, an instance counts once it is
   * installed, from when on the devices that need it reach it, and an operation can replace it.
   */
  served: (name: string) =>
    running.events().filter((e) => e.type === "power" && e.device === name && e.state === "on")
      .length,
  /** What the log says of devices that wait for others before they start again. */
  waits: () =>
    running
      .events()
      .flatMap((e) => (e.type === "log" && e.message.includes(" waits for ") ? [e.message] : [])),
  /** The part that answers each need, or the code of its error, and the names of its tools. */
  reaches: (name: string) => running.call(`${name}.part`, "reaches", undefined),
  /** Ends the instance of a model, as a crash does, and returns once the rack has seen its end. */
  crash: async (model: string) => {
    // A copy that an `own` need made is named after the need.
    const crashed = new RegExp(`(^|-)${model} crashed: `);
    const seen = () =>
      running.events().filter((event) => event.type === "log" && crashed.test(event.message));
    const before = seen().length;
    await app.write(`crash-${model}`, "");
    await waitFor(() => seen().length > before);
  },
});

/** How many instances of a part became active. */
export const activations = (rec: Recorder, name: string) =>
  rec.logs.filter(({ device, message }) => device === name && message === "active").length;

/** A step of a reload as `<device> <mode>`, with its error's code. */
export function steps(results: { device: string; mode: string; error?: { code: string } }[]) {
  return results.map(({ device, mode, error }) =>
    error === undefined ? `${device} ${mode}` : `${device} ${mode} ${error.code}`,
  );
}

/** What the rack warned of the places of its devices, with what moved. */
export function placeWarnings(rec: Recorder): string[] {
  return rec.logs.flatMap(({ level, message, data }) => {
    if (level !== "warn") return [];
    if (message === "the devices moved to where what runs fits") {
      return (data as { moved: string[] }).moved;
    }
    const names = /^no order of slots|past the rack's|(fell back|runs) without/;
    return names.test(message) ? [message] : [];
  });
}
