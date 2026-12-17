// Probe of the watches of `rack start` and `rack dev` with hot-plug directories: one that a link
// (a junction on Windows) leads out of the base directory; ones in node_modules, under a dot name,
// and behind a link within the base directory to a dot name; and `.rack` as a hot-plug directory.
// Run: bun rack-watch.ts <repository> <scratch dir> <case>, where case is start-out, dev-out,
// start-hidden, dev-hidden, start-rackdir, or dev-rackdir.
import { mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [repo, scratch, which] = process.argv.slice(2) as [string, string, string];
const WINDOWS = process.platform === "win32";
const { CONNECTORS, HOST, tool } = (await import(
  pathToFileURL(join(repo, "test", "fixtures", "tools.ts")).href
)) as { CONNECTORS: string; HOST: string; tool: (model: string, expression: string) => string };
await rm(scratch, { recursive: true, force: true });
const app = join(scratch, "app");
const runtime = join(scratch, "run");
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
/** A tool `depth` directories below the app, importing the app's connectors. */
const toolAt = (depth: number, model: string, expression: string) =>
  tool(model, expression).replace('"../connectors.ts"', `"${"../".repeat(depth)}connectors.ts"`);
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
const manifest = (hotplug: string[]) =>
  write(
    join(app, "rack.ts"),
    `import { rack } from "racku";\n\nexport default rack("app", ${JSON.stringify({ devices: ["./devices"], hotplug, roots: ["host"] })});\n`,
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
const report = (what: string, seen: boolean) => console.log(`${which}: ${what}: ${seen ? "yes" : "no"}`);
const command = which.startsWith("dev") ? "dev" : "start";
const started = Date.now();
let child: ReturnType<typeof run> | undefined;
try {
  if (which.endsWith("-out")) {
    const plugs = join(scratch, "outside", "plugs");
    await mkdir(plugs, { recursive: true });
    await writeFile(join(plugs, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    await link(plugs, join(app, "far"));
    await manifest(["far"]);
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    report("upper plugged at start", /upper powered on|upper plugged|hot-plug directory far\/ holds 1 device file/.test(output));
    await writeFile(join(plugs, "twice.ts"), outsideTool("twice", "text + text"));
    report("twice plugged within 5 s of its write in far/", await waitFor(/twice plugged in at U/, 5_000));
    console.log(`${which}: rack ctl reload: ${await ctl("reload")}`);
    report("twice plugged after rack ctl reload", await waitFor(/twice plugged in at U/, 20_000));
  } else if (which.endsWith("-lateout")) {
    // far comes after the start, as a link out of the base directory.
    const plugs = join(scratch, "outside", "plugs");
    await mkdir(plugs, { recursive: true });
    await writeFile(join(plugs, "upper.ts"), outsideTool("upper", "text.toUpperCase()"));
    await manifest(["far"]);
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    await link(plugs, join(app, "far"));
    report("upper plugged within 5 s of the link's making", await waitFor(/upper plugged in at U/, 5_000));
    report("a warning names far/ within 5 s of the link's making", await waitFor(/hot-plug directory far\/ leads out/, 5_000));
  } else if (which.endsWith("-hidden")) {
    await manifest(["node_modules/acme/plugins", ".plugins", "linked"]);
    await mkdir(join(app, "node_modules", "acme", "plugins"), { recursive: true });
    await mkdir(join(app, ".plugins"), { recursive: true });
    await mkdir(join(app, ".real-linked"), { recursive: true });
    await link(join(app, ".real-linked"), join(app, "linked"));
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    await write(join(app, "node_modules", "acme", "plugins", "twice.ts"), toolAt(3, "twice", "text + text"));
    report("node_modules/acme/plugins/twice.ts plugged within 5 s", await waitFor(/twice plugged in at U/, 5_000));
    await write(join(app, ".plugins", "third.ts"), toolAt(1, "third", "text"));
    report(".plugins/third.ts plugged within 5 s", await waitFor(/third plugged in at U/, 5_000));
    await write(join(app, "linked", "fourth.ts"), toolAt(1, "fourth", "text"));
    report("linked/fourth.ts (linked -> .real-linked) plugged within 5 s", await waitFor(/fourth plugged in at U/, 5_000));
    if (command === "dev") {
      await write(join(app, "notes.ts"), "export {};\n");
      const all = await waitFor(/twice plugged in at U[\s\S]*/, 10_000);
      report(
        "all three plugged after a write of notes.ts at the top of the base directory",
        all && (await waitFor(/third plugged in at U/, 10_000)) && (await waitFor(/fourth plugged in at U/, 10_000)),
      );
    }
  } else if (which.endsWith("-edited")) {
    // rack dev, whose edited manifest adds a hot-plug directory under a dot name.
    await manifest(["plugins"]);
    await mkdir(join(app, "plugins"), { recursive: true });
    await mkdir(join(app, ".plugins"), { recursive: true });
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    await manifest(["plugins", ".plugins"]);
    report("the edited manifest applied", await waitFor(/the manifest changed; applying it/, 10_000));
    await Bun.sleep(1_000);
    await write(join(app, ".plugins", "third.ts"), toolAt(1, "third", "text"));
    report(".plugins/third.ts plugged within 5 s", await waitFor(/third plugged in at U/, 5_000));
  } else if (which.endsWith("-rackplugins")) {
    // A hot-plug directory in .rack/ that the rack doesn't write itself.
    await manifest([".rack/plugins"]);
    await mkdir(join(app, ".rack", "plugins"), { recursive: true });
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    await write(join(app, ".rack", "plugins", "twice.ts"), toolAt(2, "twice", "text + text"));
    report(".rack/plugins/twice.ts plugged within 5 s", await waitFor(/twice plugged in at U/, 5_000));
    await Bun.sleep(3_000);
    console.log(`${which}: reloads that replaced nothing in the 3 s after: ${output.split("\n").filter((l) => l.includes("reload: no firmware changed")).length}`);
  } else if (which.endsWith("-rackdir")) {
    await write(join(app, "plugins", "upper.ts"), toolAt(1, "upper", "text.toUpperCase()"));
    await manifest(["plugins", ".rack"]);
    child = run(command);
    report("watching", await waitFor(/watching .* for changes/, 60_000));
    await write(join(app, "plugins", "twice.ts"), toolAt(1, "twice", "text + text"));
    await Bun.sleep(8_000);
    const lines = output.split("\n");
    console.log(`${which}: reloads that replaced nothing in the 8 s after a write: ${lines.filter((l) => l.includes("reload: no firmware changed")).length}`);
    console.log(`${which}: left-out entries naming .rack: ${lines.filter((l) => l.includes(".rack") && l.includes("left out")).length}`);
  }
} finally {
  child?.kill("SIGINT");
  const ended = await Promise.race([child?.exited, Bun.sleep(15_000).then(() => "timeout")]);
  if (ended === "timeout") child?.kill("SIGKILL");
  console.log(
    `--- ${which} (${((Date.now() - started) / 1000).toFixed(1)} s), lines of the output that name watching, hot-plug, plugged, reload, or left out ---\n${output
      .split("\n")
      .filter((line) => /watching|plugged|left out|hot-plug|reload|cannot|stopped/i.test(line))
      .slice(0, 30)
      .map((line) => line.slice(0, 240))
      .join("\n")}`,
  );
  // The links into the repository go first, so that no removal follows one.
  for (const path of [["node_modules", "racku"], ["node_modules", "valibot"], ["node_modules", "@standard-schema", "spec"]]) {
    await unlink(join(app, ...path)).catch(() => undefined);
  }
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
}
