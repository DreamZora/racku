/**
 * A device for the test of Bun's options in a `chassis` child: as it powers on, it appends to
 * `reports/<name>.jsonl` under the rack's base directory a line of JSON with its process id, and
 * what its environment holds of `BUN_OPTIONS`, `BUN_INSPECT_PRELOAD`, `FROM_ENV_FILE`, and
 * `LATER`; with `grandchild` in its configuration, also what a Bun process that it starts without
 * `env` sees of the first two.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";
import * as v from "valibot";

const NAMES = ["BUN_OPTIONS", "BUN_INSPECT_PRELOAD", "FROM_ENV_FILE", "LATER"];

/** What `env` holds of the variables in `names`, `null` for each that it lacks. */
function pick(env: Record<string, string | undefined>, names: string[]): Record<string, unknown> {
  return Object.fromEntries(names.map((name) => [name, env[name] ?? null]));
}

/** What a Bun process that the device starts without `env` sees of Bun's options. */
function grandchild(): unknown {
  const names = JSON.stringify(NAMES.slice(0, 2));
  const code = `process.stdout.write(JSON.stringify(Object.fromEntries(${names}.map((name) => [name, process.env[name] ?? null]))))`;
  const run = Bun.spawnSync([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  return JSON.parse(run.stdout.toString());
}

export default device({
  model: "options",
  config: v.optional(v.object({ grandchild: v.optional(v.boolean()) })),
  powerOn(ctx) {
    const report = {
      pid: process.pid,
      env: pick(process.env, NAMES),
      grandchild: ctx.config?.grandchild ? grandchild() : null,
    };
    mkdirSync(join(ctx.baseDir, "reports"), { recursive: true });
    appendFileSync(
      join(ctx.baseDir, "reports", `${ctx.slot.name}.jsonl`),
      `${JSON.stringify(report)}\n`,
    );
    return {};
  },
});
