/**
 * Tests of what a chassis child is started with: its environment, `src/chassis/child.ts`, without
 * Bun's no-orphans mode, `BUN_BE_BUN`, `BUN_OPTIONS`, and the variables of Bun's inspector, and
 * with its channel's token; its command and build, and the seams that tests set in their place,
 * `src/chassis/entries.ts`; and that the two keep the working directory's `bunfig.toml` and `.env`,
 * and the options of `BUN_OPTIONS`, out of a child.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { childEnvironment } from "../src/chassis/child.ts";
import {
  bridgeUrl,
  chassisStart,
  processId,
  resetSeams,
  setSeams,
} from "../src/chassis/entries.ts";
import { bunBuild, TOKEN_VAR } from "../src/chassis/wire.ts";

const WINDOWS = process.platform === "win32";
const CHASSIS = join(import.meta.dir, "..", "src", "chassis");

afterEach(() => resetSeams());

describe("childEnvironment()", () => {
  test("copies the instance's environment, and adds the channel's token", () => {
    const env = { PATH: "/bin", HOME: "/home/a", EMPTY: "", UNSET: undefined };
    expect(childEnvironment(env, "t0ken")).toEqual({
      PATH: "/bin",
      HOME: "/home/a",
      EMPTY: "",
      [TOKEN_VAR]: "t0ken",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/a", EMPTY: "", UNSET: undefined });
  });

  test("leaves out Bun's no-orphans mode, BUN_BE_BUN, BUN_OPTIONS, and the inspector's variables", () => {
    const left = {
      BUN_FEATURE_FLAG_NO_ORPHANS: "1",
      BUN_BE_BUN: "1",
      BUN_INSPECT: "ws://localhost:6499/x",
      BUN_INSPECT_CONNECT_TO: "unix:///tmp/x",
      BUN_INSPECT_NOTIFY: "unix:///tmp/y",
      BUN_INSPECT_PRELOAD: "/tmp/preload.ts",
      BUN_INSPECT_ANYTHING_LATER: "1",
    };
    const kept = {
      BUN_INSTALL: "/home/a/.bun",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      MY_BUN_INSPECT: "1",
      NODE_OPTIONS: "--max-old-space-size=100",
    };
    for (const options of ["--no-orphans", "--smol --no-orphans", "--preload ./p.ts", ""]) {
      expect(childEnvironment({ ...left, ...kept, BUN_OPTIONS: options }, "t")).toEqual({
        ...kept,
        [TOKEN_VAR]: "t",
      });
    }
  });

  test("replaces a token that the environment holds", () => {
    expect(childEnvironment({ [TOKEN_VAR]: "old" }, "new")).toEqual({ [TOKEN_VAR]: "new" });
  });

  test.skipIf(WINDOWS)(
    "keeps a name in another case, which is another variable on Linux and macOS",
    () => {
      const env = { bun_options: "--smol", Bun_Inspect: "x", racku_chassis_token: "other" };
      expect(childEnvironment(env, "t")).toEqual({ ...env, [TOKEN_VAR]: "t" });
    },
  );

  test.skipIf(!WINDOWS)("leaves out a name in any case on Windows, which reads it so", () => {
    const env = {
      bun_options: "--smol",
      Bun_Inspect: "x",
      racku_chassis_token: "other",
      Path: "C:\\",
    };
    expect(childEnvironment(env, "t")).toEqual({ Path: "C:\\", [TOKEN_VAR]: "t" });
  });
});

describe("chassisStart()", () => {
  test("under bun, starts Bun with the host's module, no .env, and an empty bunfig.toml", async () => {
    const empty = join(CHASSIS, "empty-bunfig.toml");
    expect(chassisStart()).toEqual({
      argv: [
        process.execPath,
        "--no-env-file",
        `--config=${empty}`,
        join(CHASSIS, "host-entry.ts"),
      ],
      build: bunBuild(),
    });
    expect(await Bun.file(empty).text()).toBe("");
  });

  test("keeps the working directory's bunfig.toml and .env, BUN_OPTIONS, and BUN_INSPECT_PRELOAD out of the child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-chassis-"));
    try {
      for (const name of ["bunfig", "options", "inspect"]) {
        await Bun.write(join(dir, `${name}.ts`), `console.log("preload: ${name}");\n`);
      }
      await Bun.write(join(dir, "bunfig.toml"), 'preload = ["./bunfig.ts"]\n');
      await Bun.write(join(dir, ".env"), "RACKU_TEST_DOTENV=read\n");
      await Bun.write(
        join(dir, "probe.ts"),
        [
          "const env = process.env;",
          "console.log(JSON.stringify({",
          "  dotenv: env.RACKU_TEST_DOTENV ?? null,",
          "  options: env.BUN_OPTIONS ?? null,",
          "  inspect: env.BUN_INSPECT_PRELOAD ?? null,",
          `  token: env.${TOKEN_VAR} ?? null,`,
          "}));",
          "",
        ].join("\n"),
      );
      const rackEnv: Record<string, string | undefined> = {
        ...process.env,
        // A path from the runs' working directory: Bun reads a backslash in BUN_OPTIONS as an
        // escape, so an absolute path on Windows would name no file.
        BUN_OPTIONS: "--preload ./options.ts",
        BUN_INSPECT_PRELOAD: join(dir, "inspect.ts"),
      };
      delete rackEnv.RACKU_TEST_DOTENV;
      const run = async (argv: string[], env: Record<string, string | undefined>) => {
        const proc = Bun.spawn(argv, { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
        const lines = (await new Response(proc.stdout).text()).trim().split("\n");
        expect(await proc.exited).toBe(0);
        return lines;
      };
      const probe = join(dir, "probe.ts");
      const child = await run(
        [...chassisStart().argv.slice(0, -1), probe],
        childEnvironment(rackEnv, "t0ken"),
      );
      expect(child).toEqual([
        JSON.stringify({ dotenv: null, options: null, inspect: null, token: "t0ken" }),
      ]);
      // Bun started without them reads both files, and runs the preload of BUN_OPTIONS.
      const plain = { ...rackEnv };
      delete plain.BUN_INSPECT_PRELOAD;
      const bare = await run([process.execPath, probe], plain);
      expect(bare.filter((line) => line.startsWith("preload: ")).sort()).toEqual([
        "preload: bunfig",
        "preload: options",
      ]);
      expect(JSON.parse(bare.at(-1) ?? "null").dotenv).toBe("read");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the seams for tests", () => {
  test("replace the bridge's module, the child's command, and the rack's process id, until reset", () => {
    expect(bridgeUrl()).toBe(pathToFileURL(join(CHASSIS, "bridge.ts")).href);
    expect(processId()).toBe(process.pid);
    const ownStart = chassisStart();
    setSeams({ bridgeUrl: "file:///tests/faulty-bridge.ts" });
    setSeams({ command: [process.execPath, "faulty-host.ts"], processId: 1 });
    expect(bridgeUrl()).toBe("file:///tests/faulty-bridge.ts");
    expect(chassisStart()).toEqual({
      argv: [process.execPath, "faulty-host.ts"],
      build: ownStart.build,
    });
    expect(processId()).toBe(1);
    resetSeams();
    expect(bridgeUrl()).toBe(pathToFileURL(join(CHASSIS, "bridge.ts")).href);
    expect(chassisStart()).toEqual(ownStart);
    expect(processId()).toBe(process.pid);
  });

  test("take only what the rack could start or read, and a refused one changes nothing", () => {
    const ownStart = chassisStart();
    const bad: unknown[] = [
      { bridgeUrl: 1 },
      { command: [] },
      { command: "bun host.ts" },
      { command: [process.execPath, 1] },
      { processId: 0 },
      { processId: 1.5 },
      { processId: "1" },
      { bridgeUrl: "file:///tests/faulty-bridge.ts", processId: -1 },
    ];
    for (const seams of bad) expect(() => setSeams(seams as never)).toThrow(TypeError);
    expect(bridgeUrl()).toBe(pathToFileURL(join(CHASSIS, "bridge.ts")).href);
    expect(chassisStart()).toEqual(ownStart);
    expect(processId()).toBe(process.pid);
  });

  test("hand out a copy of the command, which a caller can't change", () => {
    setSeams({ command: ["a", "b"] });
    chassisStart().argv.push("c");
    expect(chassisStart().argv).toEqual(["a", "b"]);
  });
});
