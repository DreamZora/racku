/**
 * A device for the tests of what ends with a `chassis` instance and with its rack: it starts
 * processes in the ways that `test/fixtures/processes.ts` names, when a test calls it, as it powers
 * on, or as its file loads, and appends a line of JSON for each such start to a report, so that a
 * test learns the ids of processes that no call returns. It logs each hook at `info`, as `hook`
 * with the hook's name, and blocks in native code, fails its `powerOn`, or takes long to
 * deactivate, when its configuration says so. It ends its own process when asked, as a crash in
 * native code would, and refuses to in the test runner's.
 *
 * With `RACKU_TEST_SPAWN_AT_LOAD` in its environment, naming a file, its top level starts a process
 * in every way, and appends `{ at: "load", device: null, pid, started, time }` to the file, before
 * the file has loaded: an inspection of the file starts them too.
 *
 * Its configuration:
 * - `report`: the file to which it appends its records, each with the device's name, the id of its
 *   process, and the time;
 * - `start`: the ways in which it starts a process as it powers on, `{ at: "powerOn" }`;
 * - `keep`: as it powers on, it starts a process that is to outlive the rack, without its standard
 *   error, and on Windows detached, out of the rack's job object, `{ at: "keep" }`;
 * - `hold`: as it powers on, it starts a process that takes this TCP port of 127.0.0.1 and holds
 *   it, `{ at: "hold" }`, and fails its `powerOn` when the process can't take it;
 * - `block`: after its `activate`, or after its `powerOn`, it appends `{ at: "blocking" }` and
 *   reads the pipe at `path`, which blocks its thread in native code until the test lets it go;
 * - `failPowerOn`: its `powerOn` fails once it started its processes;
 * - `slowDeactivateMs`: how long its `deactivate` takes.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 */
import { appendFileSync, readFileSync } from "node:fs";
import { device } from "racku";
import * as v from "valibot";
import { Spawner } from "../connectors.ts";
import { isWay, LEAVING, STAYING, startIn, WAYS, WINDOWS } from "../processes.ts";
import { killProcess } from "./guard.ts";

const Config = v.optional(
  v.object({
    report: v.optional(v.string()),
    start: v.optional(v.array(v.picklist(WAYS))),
    keep: v.optional(v.boolean()),
    hold: v.optional(v.number()),
    block: v.optional(v.object({ path: v.string(), after: v.picklist(["activate", "powerOn"]) })),
    failPowerOn: v.optional(v.boolean()),
    slowDeactivateMs: v.optional(v.number()),
  }),
  {},
);

/** Appends a record to the report at `file`, with the id of the device's process and the time. */
function record(file: string | undefined, entry: Record<string, unknown>): void {
  if (file === undefined) return;
  appendFileSync(file, `${JSON.stringify({ ...entry, pid: process.pid, time: Date.now() })}\n`);
}

/** Appends `blocking` to the report, then blocks the thread in native code on the pipe. */
function block(report: string | undefined, name: string, path: string): void {
  record(report, { at: "blocking", device: name });
  readFileSync(path);
}

const atLoad = process.env.RACKU_TEST_SPAWN_AT_LOAD;
if (atLoad !== undefined && atLoad !== "") {
  const started = await Promise.all([...STAYING, ...LEAVING].map((way) => startIn(way)));
  record(atLoad, { at: "load", device: null, started });
}

export default device({
  model: "spawner",
  provides: { spawner: Spawner },
  config: Config,
  async powerOn(ctx) {
    ctx.log.info("hook", { hook: "powerOn" });
    const { report, start, keep, hold, block: blocking, failPowerOn } = ctx.config;
    const name = ctx.slot.name;
    if (start !== undefined) {
      const started = await Promise.all(start.map((way) => startIn(way)));
      record(report, { at: "powerOn", device: name, started });
    }
    if (keep === true) {
      const kept = await startIn(WINDOWS ? "spawn+detached" : "spawn", { stderr: "ignore" });
      record(report, { at: "keep", device: name, started: [kept] });
    }
    if (hold !== undefined) {
      record(report, {
        at: "hold",
        device: name,
        started: [await startIn("spawn", { listen: hold })],
      });
    }
    if (blocking?.after === "powerOn") setTimeout(() => block(report, name, blocking.path), 0);
    if (failPowerOn === true) throw new Error("powerOn failed on purpose");
    return {
      spawner: {
        start: (ways) =>
          Promise.all(
            ways.map((way) => {
              if (!isWay(way)) throw new Error(`no way ${way} to start a process`);
              return startIn(way);
            }),
          ),
        pid: () => process.pid,
        die() {
          setTimeout(killProcess, 0);
        },
      },
    };
  },
  activate(ctx) {
    ctx.log.info("hook", { hook: "activate" });
    const blocking = ctx.config.block;
    if (blocking?.after === "activate") {
      setTimeout(() => block(ctx.config.report, ctx.slot.name, blocking.path), 0);
    }
  },
  async deactivate(ctx) {
    ctx.log.info("hook", { hook: "deactivate" });
    if (ctx.config.slowDeactivateMs !== undefined) await Bun.sleep(ctx.config.slowDeactivateMs);
  },
  powerOff(ctx) {
    ctx.log.info("hook", { hook: "powerOff" });
  },
});
