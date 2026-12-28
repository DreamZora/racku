/**
 * A device for the tests of the `chassis` form: it aborts its process when asked, in `powerOn`
 * when its configuration says so, ends it on Windows with an exit code that it names, writes a
 * frame that no receiver can take to its child's channel when asked, or when its configuration
 * says so, tells its process id, working directory, and environment, starts a program of its own,
 * logs, and emits. It refuses to abort the test runner's process, or to write to its descriptor 3.
 *
 * With `frameOnce` in its configuration, the first instance that finds no file at its `path` makes
 * it, and writes a frame of its `kind` 200 ms after its `powerOn`.
 */
import { existsSync, writeFileSync } from "node:fs";
import { device } from "racku";
import * as v from "valibot";
import { Native } from "../connectors.ts";
import { abortProcess, terminateProcess, writeFrame } from "./guard.ts";

const WINDOWS = process.platform === "win32";

/** The smallest WebAssembly module: its magic number and its version. */
const WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

export default device({
  model: "native",
  provides: { native: Native },
  config: v.optional(
    v.object({
      abortIn: v.optional(v.literal("powerOn")),
      frameOnce: v.optional(
        v.object({ path: v.string(), kind: v.picklist(["corrupt", "string"]) }),
      ),
    }),
  ),
  powerOn(ctx) {
    if (ctx.config?.abortIn === "powerOn") abortProcess();
    const once = ctx.config?.frameOnce;
    if (once !== undefined && !existsSync(once.path)) {
      writeFileSync(once.path, "written");
      setTimeout(() => writeFrame(once.kind), 200);
    }
    return {
      native: {
        echo: (input) => input,
        abort() {
          // With its core dump, so that where the system writes one, the exit comes late.
          setTimeout(() => abortProcess({ dump: true }), 0);
        },
        frame(kind) {
          setTimeout(() => writeFrame(kind), 0);
        },
        terminate(code) {
          setTimeout(() => terminateProcess(code), 0);
        },
        whoami: () => ({
          pid: process.pid,
          cwd: process.cwd(),
          env: Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
        }),
        spawn() {
          // A program other than Bun, which runs a minute, started without `detached`.
          const program = WINDOWS ? ["ping", "-n", "60", "127.0.0.1"] : ["sleep", "60"];
          return Bun.spawn(program, { stdio: ["ignore", "ignore", "ignore"] }).pid;
        },
        log({ length, char, data }) {
          const message = (char ?? "m").repeat(length);
          if (data === undefined) ctx.log.info(message);
          else ctx.log.info(message, data);
        },
        logKinds() {
          const kinds: [string, () => object][] = [
            ["SharedArrayBuffer", () => new SharedArrayBuffer(8)],
            ["Blob", () => new Blob(["b"])],
            ["File", () => new File(["f"], "f.txt")],
            ["WebAssembly.Module", () => new WebAssembly.Module(WASM)],
            [
              "shared WebAssembly.Memory",
              () => new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
            ],
          ];
          for (const [name, make] of kinds) {
            ctx.log.info(`kind ${name}`, make());
            ctx.log.info(`kind ${name} with x`, Object.assign(make(), { x: 1 }));
          }
        },
        shared: () => ({ buffer: new SharedArrayBuffer(8) }),
        async ping({ n }) {
          await ctx.emit.native.pinged({ n });
        },
      },
    };
  },
});
