// Probe of what Bun's recursive watch of a base directory reports for the writes that a build of
// firmware makes in `.rack/`: the mode of `.rack` set again, a build directory made, a bundle moved
// into `.rack/firmware/`, and the build directory removed; and for a write in `.rack/plugins/`.
// Run: bun raw-rack.ts <scratch dir>
import { watch } from "node:fs";
import { chmod, mkdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const WINDOWS = process.platform === "win32";
const root = process.argv[2] as string;
await rm(root, { recursive: true, force: true });
const base = join(root, "base");
const rack = join(base, ".rack");
await mkdir(join(rack, "firmware"), { recursive: true, mode: 0o700 });
await mkdir(join(rack, "plugins"), { recursive: true });
await mkdir(join(base, "plain"), { recursive: true });
console.log(`system ${process.platform} ${process.arch}, bun ${Bun.version}`);
const events: string[] = [];
const watcher = watch(base, { recursive: true }, (event, filename) =>
  events.push(`${event} ${filename === null || filename === undefined ? "<none>" : filename.toString()}`),
);
const step = async (what: string, act: () => Promise<unknown>) => {
  events.length = 0;
  await act();
  await Bun.sleep(1_000);
  console.log(`${what}: ${events.length === 0 ? "(no event)" : [...new Set(events)].join(" | ")}`);
};
await Bun.sleep(1_000);
let n = 0;
const build = async () => {
  n++;
  // As buildFirmware() and privateRackDir() do.
  await mkdir(rack, { recursive: true, mode: 0o700 });
  if (!WINDOWS) await chmod(rack, 0o700);
  const dir = join(rack, `firmware-${process.pid}-${n}`);
  await mkdir(dir);
  await writeFile(join(dir, `device-${n}.js`), "export {};\n");
  await rename(join(dir, `device-${n}.js`), join(rack, "firmware", `device-${n}.js`));
  await rmdir(dir);
};
await step("mode of .rack set again", async () => {
  if (!WINDOWS) await chmod(rack, 0o700);
});
await step("mode of plain set again", async () => {
  if (!WINDOWS) await chmod(join(base, "plain"), 0o755);
});
await step("a build in .rack", build);
await step("another build in .rack", build);
await step("mode of .rack set again, after the builds", async () => {
  if (!WINDOWS) await chmod(rack, 0o700);
});
await step("a write in .rack/plugins", () => writeFile(join(rack, "plugins", "x.ts"), "export {};\n"));
await step("a write in plain", () => writeFile(join(base, "plain", "y.ts"), "export {};\n"));
await step("mode of .rack set again, after the writes", async () => {
  if (!WINDOWS) await chmod(rack, 0o700);
});
watcher.close();
await rm(root, { recursive: true, force: true });
console.log("done");
