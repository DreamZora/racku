// Probe of a prototype in which the rack's scan of the hot-plug directories warns of one that leads
// out of the base directory, at the start and at each reload, for round 2's finding 1: a link out
// that dangles at the start, whose place is made later; a link outside the base directory that
// changes where a hot-plug directory leads; a link out made after the start; start() and rack plan.
// Run: bun scan-warn.ts <repository> <scratch dir> <case>, where case is start-dangle, dev-dangle,
// chassis-dangle, start-moved, dev-moved, start-lateout, or api.
import { mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [repo, scratch, which] = process.argv.slice(2) as [string, string, string];
const WINDOWS = process.platform === "win32";
const { CONNECTORS, HOST } = (await import(
  pathToFileURL(join(repo, "test", "fixtures", "tools.ts")).href
)) as { CONNECTORS: string; HOST: string };
await rm(scratch, { recursive: true, force: true });
const app = join(scratch, "app");
const runtime = join(scratch, "run");
const outside = join(scratch, "outside");
const link = (target: string, path: string) => symlink(target, path, WINDOWS ? "junction" : "dir");
await mkdir(join(app, "node_modules", "@standard-schema"), { recursive: true });
await mkdir(runtime, { recursive: true, mode: 0o700 });
await link(repo, join(app, "node_modules", "racku"));
await link(join(repo, "node_modules", "valibot"), join(app, "node_modules", "valibot"));
await link(join(repo, "node_modules", "@standard-schema", "spec"), join(app, "node_modules", "@standard-schema", "spec"));
await writeFile(
  join(app, "package.json"),
  JSON.stringify({ name: "probe", private: true, type: "module", dependencies: { racku: "*", valibot: "*" } }),
);
const write = async (path: string, text: string) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
};
/** A tool that declares the tools' connector itself, for a directory outside the app. */
const outsideTool = (model: string, expression: string) => `import { connector, device, event, rpc } from "racku";
import * as v from "valibot";

const Tool = connector("test.tool/v1", {
  run: rpc(v.string(), v.string()),
  ran: event(v.object({ text: v.string() })),
});

export default device({
  model: "${model}",
  provides: { tool: Tool },
  powerOn: (ctx) => ({
    tool: {
      run: async (text) => {
        const out = ${expression};
        await ctx.emit.tool.ran({ text: out });
        return out;
      },
    },
  }),
});
`;
await write(join(app, "connectors.ts"), CONNECTORS);
await write(join(app, "devices", "host.ts"), HOST);
const manifest = (spec: Record<string, unknown>) =>
  write(
    join(app, "rack.ts"),
    `import { rack } from "racku";\n\nexport default rack("app", ${JSON.stringify({ devices: ["./devices"], roots: ["host"], ...spec })});\n`,
  );

const env = { ...process.env, XDG_RUNTIME_DIR: runtime };
let output = "";
const run = (command: string) => {
  const child = Bun.spawn([process.execPath, join(repo, "src", "cli.ts"), command], {
    cwd: app,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const stream of [child.stdout, child.stderr]) {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) output += decoder.decode(chunk);
    })();
  }
  return child;
};
const waitFor = async (pattern: RegExp, ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pattern.test(output)) return true;
    await Bun.sleep(50);
  }
  return pattern.test(output);
};
const ctl = async (op: string) => {
  const child = Bun.spawn([process.execPath, join(repo, "src", "cli.ts"), "ctl", op, "--dir", app], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  await child.exited;
  return `${(await new Response(child.stdout).text()).trim()} ${(await new Response(child.stderr).text()).trim()}`.trim();
};
const report = (what: string, seen: boolean | number | string) =>
  console.log(`${which}: ${what}: ${seen === true ? "yes" : seen === false ? "no" : seen}`);
const warnings = () => output.match(/hot-plug directory far\/ leads out of the base directory, to [^\n"]*/g) ?? [];
const command = which.startsWith("dev") ? "dev" : "start";
let child: ReturnType<typeof run> | undefined;
try {
  if (which.endsWith("-dangle")) {
    // far leads to outside/plugs, which is gone at the start: a dangling link, or junction.
    const plugs = join(outside, "plugs");
    await mkdir(plugs, { recursive: true });
    await link(plugs, join(app, "far"));
    await rm(plugs, { recursive: true, force: true });
    await manifest(which.startsWith("chassis") ? { hotplug: ["far"], chassis: ["."] } : { hotplug: ["far"] });
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    report("start says far/ doesn't exist", /hot-plug directory far\/ doesn't exist/.test(output));
    report("warnings at start", warnings().length);
    await write(join(plugs, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    report("upper plugged within 3 s of the place made outside", await waitFor(/upper plugged in at U/, 3_000));
    report("warnings 3 s after the place was made", warnings().length);
    console.log(`${which}: rack ctl reload: ${await ctl("reload")}`);
    report("upper plugged after rack ctl reload", await waitFor(/upper plugged in at U/, 20_000));
    report("warnings after rack ctl reload", warnings().length);
    const before = output.indexOf("leads out of the base directory");
    const plugged = output.indexOf("upper plugged in at U");
    report("the warning came before the plug's entry", before >= 0 && plugged >= 0 && before < plugged);
    const events = await ctl("events");
    report("rack ctl events holds the warning", /far\/ leads out of the base directory/.test(events));
    await write(join(plugs, "twice.ts"), outsideTool("twice", "text + text"));
    report("twice plugged within 3 s of its write", await waitFor(/twice plugged in at U/, 3_000));
    console.log(`${which}: rack ctl reload: ${await ctl("reload")}`);
    report("twice plugged after rack ctl reload", await waitFor(/twice plugged in at U/, 20_000));
    report("warnings after the second reload, at the same place", warnings().length);
    if (which.startsWith("chassis")) console.log(`${which}: status: ${(await ctl("status")).replace(/\s+/g, " ").slice(0, 600)}`);
  } else if (which.endsWith("-moved")) {
    // far leads through outside/l, a link outside the base directory, to plugs1; then l moves to
    // plugs2, which holds the same file.
    const plugs1 = join(outside, "plugs1");
    const plugs2 = join(outside, "plugs2");
    await write(join(plugs1, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    await write(join(plugs2, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    await link(plugs1, join(outside, "l"));
    await link(join(outside, "l"), join(app, "far"));
    await manifest({ hotplug: ["far"] });
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    report("warnings at start", warnings().length);
    report("the start's warning names plugs1", /far\/ leads out of the base directory, to [^\n]*plugs1/.test(output));
    await unlink(join(outside, "l"));
    await link(plugs2, join(outside, "l"));
    await Bun.sleep(3_000);
    report("warnings 3 s after outside/l moved to plugs2", warnings().length);
    console.log(`${which}: rack ctl reload: ${await ctl("reload")}`);
    report("a warning names plugs2 after rack ctl reload", await waitFor(/far\/ leads out of the base directory, to [^\n]*plugs2/, 20_000));
    report("warnings after the reload", warnings().length);
  } else if (which.endsWith("-lateout")) {
    const plugs = join(outside, "plugs");
    await write(join(plugs, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    await manifest({ hotplug: ["far"] });
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    await Bun.sleep(500);
    await link(plugs, join(app, "far"));
    report("upper plugged within 5 s of the link's making", await waitFor(/upper plugged in at U/, 5_000));
    report("a warning names far/ within 5 s of the link's making", await waitFor(/hot-plug directory far\/ leads out/, 5_000));
    report("warnings", warnings().length);
  } else if (which === "api") {
    const plugs = join(outside, "plugs");
    await write(join(plugs, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    await link(plugs, join(app, "far"));
    await manifest({ hotplug: ["far"] });
    const plan = Bun.spawn([process.execPath, join(repo, "src", "cli.ts"), "plan"], { cwd: app, env, stdout: "pipe", stderr: "pipe" });
    await plan.exited;
    report("rack plan warns on stderr", /far\/ leads out of the base directory/.test(await new Response(plan.stderr).text()));
    const { start } = (await import(pathToFileURL(join(repo, "src", "index.ts")).href)) as typeof import("../src/index.ts");
    const manifestModule = (await import(pathToFileURL(join(app, "rack.ts")).href)) as { default: Parameters<typeof start>[0] };
    const entries: string[] = [];
    const running = await start(manifestModule.default, {
      baseDir: app,
      logger: (entry) => entries.push(`${entry.level} ${entry.message}`),
    });
    report("start() warns", entries.filter((e) => e.includes("far/ leads out")).length);
    report("the feed of events() holds it", running.events().some((r) => r.type === "log" && r.message.includes("far/ leads out")));
    await running.reload();
    report("warnings after reload() at the same place", entries.filter((e) => e.includes("far/ leads out")).length);
    await running.stop();
  }
} finally {
  child?.kill("SIGTERM");
  await child?.exited;
  if (process.env.PROBE_VERBOSE === "1") console.log(output);
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
}
