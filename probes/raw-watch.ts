// Probe of Bun's fs.watch on this system: what a recursive watch of a base directory reports for
// paths behind symbolic links (junctions on Windows) within it and out of it, in node_modules,
// and under dot names; what a watch of the directory where a link leads reports, also for its
// removal and its return; and what a watch of a missing path does.
// Run: bun raw-watch.ts <scratch dir>
import { type FSWatcher, realpathSync, watch } from "node:fs";
import { mkdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const WINDOWS = process.platform === "win32";
const root = process.argv[2] as string;
await rm(root, { recursive: true, force: true });
const base = join(root, "base");
const outside = join(root, "outside");
const link = (target: string, path: string) => symlink(target, path, WINDOWS ? "junction" : "dir");
await mkdir(join(base, "real-plugins"), { recursive: true });
await mkdir(join(base, "node_modules", "acme", "plugins"), { recursive: true });
await mkdir(join(base, ".hidden"), { recursive: true });
await mkdir(join(outside, "plugs"), { recursive: true });
await mkdir(join(outside, "plugs2"), { recursive: true });
await link(join(base, "real-plugins"), join(base, "plugins"));
await link(join(outside, "plugs"), join(base, "far"));
await link(join(base, "node_modules", "acme", "plugins"), join(base, "nm-link"));

console.log(`system ${process.platform} ${process.arch}, bun ${Bun.version}`);
const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch (error) {
    return `throws ${(error as NodeJS.ErrnoException).code}`;
  }
};
console.log(`realpath base: ${real(base)}`);
console.log(`realpath base/plugins (link within): ${real(join(base, "plugins"))}`);
console.log(`realpath base/far (link out): ${real(join(base, "far"))}`);

const events: string[] = [];
const on = (label: string) => (event: string, filename: string | Buffer | null | undefined) =>
  events.push(`${label} ${event} ${filename === null || filename === undefined ? "<none>" : filename.toString()}`);
const step = async (what: string, act: () => Promise<unknown>) => {
  events.length = 0;
  try {
    await act();
  } catch (error) {
    events.push(`act throws ${(error as NodeJS.ErrnoException).code ?? ""} ${(error as Error).message}`);
  }
  await Bun.sleep(1_000);
  console.log(`${what}: ${events.length === 0 ? "(no event)" : [...new Set(events)].join(" | ")}`);
};

const baseWatch: FSWatcher = watch(base, { recursive: true }, on("base"));
baseWatch.on("error", (error) => events.push(`base error ${(error as Error).message}`));
await Bun.sleep(1_000);
await step("write plugins/c.ts (plugins -> real-plugins, within)", () => writeFile(join(base, "plugins", "c.ts"), "x"));
await step("write real-plugins/c2.ts directly", () => writeFile(join(base, "real-plugins", "c2.ts"), "x"));
await step("write far/d.ts (far -> outside/plugs)", () => writeFile(join(base, "far", "d.ts"), "x"));
await step("write outside/plugs/d2.ts directly", () => writeFile(join(outside, "plugs", "d2.ts"), "x"));
await step("write node_modules/acme/plugins/a.ts", () => writeFile(join(base, "node_modules", "acme", "plugins", "a.ts"), "x"));
await step("write .hidden/b.ts", () => writeFile(join(base, ".hidden", "b.ts"), "x"));
await step("write nm-link/e.ts (nm-link -> node_modules/acme/plugins)", () => writeFile(join(base, "nm-link", "e.ts"), "x"));
await step("make far2 -> outside/plugs2 after the start", () => link(join(outside, "plugs2"), join(base, "far2")));
await step("write far2/g.ts", () => writeFile(join(base, "far2", "g.ts"), "x"));
await step("unlink far", () => unlink(join(base, "far")));
baseWatch.close();

// A watch of the directory where a link leads, by its real path, and of that directory's parent.
const outWatch = watch(join(outside, "plugs"), { recursive: true }, on("out"));
outWatch.on("error", (error) => events.push(`out error ${(error as Error).message}`));
const parentWatch = watch(outside, { recursive: false }, on("parent"));
parentWatch.on("error", (error) => events.push(`parent error ${(error as Error).message}`));
await Bun.sleep(1_000);
await step("write outside/plugs/h.ts", () => writeFile(join(outside, "plugs", "h.ts"), "x"));
await step("write outside/plugs/sub/j.ts", async () => {
  await mkdir(join(outside, "plugs", "sub"));
  await writeFile(join(outside, "plugs", "sub", "j.ts"), "x");
});
await step("rename outside/plugs to plugs.old", () => rename(join(outside, "plugs"), join(outside, "plugs.old")));
await step("make outside/plugs again, write k.ts", async () => {
  await mkdir(join(outside, "plugs"));
  await writeFile(join(outside, "plugs", "k.ts"), "x");
});
await step("rm -rf outside/plugs.old", () => rm(join(outside, "plugs.old"), { recursive: true }));
outWatch.close();
const outWatch2 = watch(join(outside, "plugs"), { recursive: true }, on("out2"));
outWatch2.on("error", (error) => events.push(`out2 error ${(error as Error).message}`));
await Bun.sleep(1_000);
await step("rm -rf outside/plugs (watched again)", () => rm(join(outside, "plugs"), { recursive: true }));
await step("make outside/plugs again, write l.ts", async () => {
  await mkdir(join(outside, "plugs"));
  await writeFile(join(outside, "plugs", "l.ts"), "x");
});
outWatch2.close();
parentWatch.close();

// A watch through the link itself.
await link(join(outside, "plugs"), join(base, "far3"));
const linkWatch = watch(join(base, "far3"), { recursive: true }, on("link"));
linkWatch.on("error", (error) => events.push(`link error ${(error as Error).message}`));
await Bun.sleep(1_000);
await step("write outside/plugs/m.ts (watched through far3)", () => writeFile(join(outside, "plugs", "m.ts"), "x"));
linkWatch.close();

for (const [what, path] of [
  ["a missing path", join(root, "missing")],
  ["a dangling link", join(base, "dangling")],
] as const) {
  if (what === "a dangling link") await link(join(root, "nowhere"), path);
  try {
    const w = watch(path, { recursive: true }, () => undefined);
    console.log(`watch of ${what}: started`);
    w.close();
  } catch (error) {
    console.log(`watch of ${what}: throws ${(error as NodeJS.ErrnoException).code}`);
  }
}
await rm(root, { recursive: true, force: true });
console.log("done");
