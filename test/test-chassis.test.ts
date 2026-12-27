/**
 * Tests of the parity run's script, `scripts/test-chassis.ts`: its arguments, the runs of
 * `bun test` that it makes, the check of its list of the tests left out, and its patterns of `-t`,
 * which a test runs with `bun test` on a fixture file; and of the jobs of CI, their steps and their
 * bounds, and of the script of `package.json` that runs it.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-script
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-tests-left-out
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#tests
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkList,
  describePattern,
  ENDING,
  escapeTitle,
  filesPattern,
  HUNG,
  LEFT_OUT,
  type LeftOut,
  parseArguments,
  type Run,
  runPass,
  runsOf,
  SET,
} from "../scripts/test-chassis.ts";
import { ROOT } from "./fixtures/app.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// @doc README.md#development
describe("the script's arguments", () => {
  test("no argument runs the chassis pass on the set and on the describe of a hung instance", () => {
    expect(parseArguments([])).toEqual({ pass: "chassis", files: [...SET], ending: true });
    expect(parseArguments(["--alternate"])).toEqual({
      pass: "alternate",
      files: [...SET],
      ending: true,
    });
  });

  test("paths of files of the set narrow a pass to them, with or without ./ and in any order, and test/ending.test.ts to its describe", () => {
    expect(
      parseArguments(["./test/metrics.test.ts", "--alternate", "test\\links.test.ts"]),
    ).toEqual({
      pass: "alternate",
      files: ["test/links.test.ts", "test/metrics.test.ts"],
      ending: false,
    });
    expect(parseArguments([ENDING])).toEqual({ pass: "chassis", files: [], ending: true });
  });

  test("any other argument is a usage error", () => {
    for (const argument of ["--alternating", "streams", "test/rack.test.ts", "test/ending.ts"]) {
      expect(parseArguments([argument])).toEqual({
        error: `${argument} is neither --alternate, a file of the set, nor ${ENDING}`,
      });
    }
  });

  test("an argument that isn't --alternate, a file of the set, or test/ending.test.ts exits with code 2 before any run", async () => {
    const run = Bun.spawn(
      [process.execPath, join(ROOT, "scripts", "test-chassis.ts"), "test/links.test.ts", "-x"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      run.exited,
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ]);
    expect([code, stdout]).toEqual([2, ""]);
    expect(stderr).toContain("-x is neither --alternate, a file of the set, nor");
  });
});

describe("the runs of bun test", () => {
  const titles = LEFT_OUT.map((entry) => entry.title);

  test("a pass runs the set's files, each a path that starts with ./, then the describe of test/ending.test.ts in a run of its own", () => {
    const runs = runsOf({ pass: "chassis", files: [...SET], ending: true });
    expect(runs.map((run) => run.paths)).toEqual([SET.map((file) => `./${file}`), [`./${ENDING}`]]);
    expect(runs.map((run) => run.pattern)).toEqual([
      filesPattern(titles),
      describePattern(titles, HUNG),
    ]);
    expect(runs[1]?.pattern.endsWith("a hung instance ")).toBe(true);
  });

  test("a pass that names no file of the set makes no run on files, and one that doesn't name test/ending.test.ts none on it", () => {
    expect(runsOf({ pass: "alternate", files: [], ending: true }).map((run) => run.paths)).toEqual([
      [`./${ENDING}`],
    ]);
    expect(
      runsOf({ pass: "chassis", files: ["test/links.test.ts"], ending: false }).map(
        (run) => run.paths,
      ),
    ).toEqual([["./test/links.test.ts"]]);
  });

  test("the list leaves out nine tests, the same in both runs", () => {
    expect(LEFT_OUT.length).toBe(9);
    const runs = runsOf({ pass: "chassis", files: [...SET], ending: true });
    for (const run of runs) {
      for (const title of titles) expect(run.pattern).toContain(escapeTitle(title));
    }
  });
});

describe("the check of the list", () => {
  const entry: LeftOut = {
    file: "test/links.test.ts",
    title: "a test that differs",
    why: ".agents/decisions/261210_082430-chassis-form.md#values-that-cross",
    counterpart: { file: "test/chassis.test.ts", title: "what chassis does instead" },
  };
  const sources = (extra: Record<string, string> = {}) =>
    new Map(
      Object.entries({
        "test/links.test.ts": 'test("a test that differs", () => {});',
        "test/chassis.test.ts": 'test("what chassis does instead", () => {});',
        ...extra,
      }),
    );
  const named = `"a test that differs" of test/links.test.ts`;

  test("an entry whose title appears once in its file, and whose counterpart exists, passes", () => {
    expect(checkList([entry], sources())).toEqual([]);
  });

  test("a stale entry fails, naming it", () => {
    expect(
      checkList([entry], sources({ "test/links.test.ts": 'test("renamed", () => {});' })),
    ).toEqual([`${named}: the title appears 0 times in the file, not once`]);
  });

  test("an entry found twice in its file, as when another title ends with it, fails", () => {
    const twice =
      'test("a test that differs", () => {});\ntest("not a test that differs", () => {});';
    expect(checkList([entry], sources({ "test/links.test.ts": twice }))).toEqual([
      `${named}: the title appears 2 times in the file, not once`,
    ]);
  });

  test("an entry found in another file of the set, or in test/ending.test.ts, fails", () => {
    expect(
      checkList(
        [entry],
        sources({
          "test/swap.test.ts": 'test("a test that differs", () => {});',
          [ENDING]: "// a test that differs",
        }),
      ),
    ).toEqual([
      `${named}: the title appears in test/swap.test.ts too`,
      `${named}: the title appears in ${ENDING} too`,
    ]);
  });

  test("an entry whose counterpart doesn't exist fails", () => {
    expect(checkList([entry], sources({ "test/chassis.test.ts": "" }))).toEqual([
      `${named}: its counterpart "what chassis does instead" isn't in test/chassis.test.ts`,
    ]);
  });

  test("the script's own list holds against the repository", async () => {
    const files = new Set([
      ...SET,
      ENDING,
      ...LEFT_OUT.flatMap((left) => [left.file, left.counterpart.file]),
    ]);
    const texts = new Map<string, string>();
    for (const file of files) texts.set(file, await readFile(join(ROOT, file), "utf8"));
    expect(checkList(LEFT_OUT, texts)).toEqual([]);
  });
});

describe("the patterns", () => {
  // The titles and the describe's label of `fixtures/pass-patterns.ts`, which this file doesn't
  // import, since a file that imports it registers its tests.
  const TITLES = {
    listed: "status() lists the listeners of a device (twice)",
    special: "a call [of] {two} parts costs $5 + tax? or 1.5 * 2 | 3 ^ 4 \\ 5",
    plain: "a title without special characters",
    near: "status lists the listeners of a device twice",
    inside: "a test (kept) of the group",
  };
  const LABEL = "a group (of tests)";

  /** Runs the fixture file with `-t pattern`, and returns the full names of the tests that ran. */
  async function ranWith(pattern: string): Promise<{ code: number; ran: string[] }> {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    dirs.push(dir);
    const journal = join(dir, "ran");
    const env: Record<string, string | undefined> = { ...process.env, RACKU_TEST_JOURNAL: journal };
    delete env.RACKU_TEST_FORM;
    const run = Bun.spawn(
      [process.execPath, "test", "./test/fixtures/pass-patterns.ts", "-t", pattern],
      { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" },
    );
    const [code] = await Promise.all([
      run.exited,
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ]);
    const text = await readFile(journal, "utf8").catch(() => "");
    return {
      code,
      ran: text
        .split("\n")
        .filter((line) => line !== "")
        .sort(),
    };
  }

  const listed = [TITLES.listed, TITLES.special];

  test("the pattern of the files leaves out exactly the tests whose names end with a listed title, special characters and all", async () => {
    expect(await ranWith(filesPattern(listed))).toEqual({
      code: 0,
      ran: [TITLES.near, TITLES.plain, `${LABEL} ${TITLES.inside}`].sort(),
    });
  });

  test("the pattern of a describe takes exactly the tests of the describe but the listed ones", async () => {
    expect(await ranWith(describePattern(listed, LABEL))).toEqual({
      code: 0,
      ran: [`${LABEL} ${TITLES.inside}`],
    });
  });

  test("a pattern of a describe that the file doesn't hold matches no test, which fails the run", async () => {
    const { code, ran } = await ranWith(describePattern(listed, "a group that went"));
    expect([code, ran]).toEqual([1, []]);
  });
});

// @doc README.md#development
describe("a pass", () => {
  /** A run of `fixtures/pass-runs.ts`, whose one test writes its pass to the journal. */
  const run = (pattern: string, what: string): Run => ({
    paths: ["./test/fixtures/pass-runs.ts"],
    pattern,
    what,
  });
  const passing = run("^a run of a pass", "the test of the fixture");
  const matchingNone = run("^a test that the fixture doesn't hold$", "no test of the fixture");
  const stale: LeftOut = {
    file: "test/links.test.ts",
    title: "a test that went",
    why: ".agents/decisions/261210_082430-chassis-form.md#values-that-cross",
    counterpart: { file: "test/chassis.test.ts", title: "what chassis does instead" },
  };

  /**
   * Runs a pass of `runs` in the run's own process, with the runs' output dropped, and returns its
   * exit code, the passes that the fixture's runs wrote, and the lines that the pass printed.
   */
  async function passOf(
    pass: "chassis" | "alternate",
    runs: Run[],
    list: readonly LeftOut[] = [],
    sources: ReadonlyMap<string, string> = new Map(),
  ): Promise<{ code: number; journal: string[]; lines: string[] }> {
    const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
    dirs.push(dir);
    const journal = join(dir, "journal");
    const env: Record<string, string | undefined> = { ...process.env, RACKU_TEST_JOURNAL: journal };
    delete env.RACKU_TEST_FORM;
    const lines: string[] = [];
    const code = await runPass(pass, runs, {
      list,
      sources,
      cwd: ROOT,
      env,
      stdio: "ignore",
      print: {
        log: (line) => lines.push(`log: ${line}`),
        error: (line) => lines.push(`error: ${line}`),
      },
    });
    const text = await readFile(journal, "utf8").catch(() => "");
    return { code, journal: text.split("\n").filter((line) => line !== ""), lines };
  }

  test("a pass makes its runs one after the other, each with the pass in RACKU_TEST_FORM, and exits with the first code that isn't 0", async () => {
    // A pattern that matches no test fails its run with code 1, and the next run still runs.
    expect(await passOf("alternate", [matchingNone, passing])).toEqual({
      code: 1,
      journal: ["alternate"],
      lines: [
        "log: test:chassis: the alternate pass, no test of the fixture; it leaves out ",
        "log: test:chassis: the alternate pass, the test of the fixture; it leaves out ",
      ],
    });
    expect(await passOf("chassis", [passing, matchingNone])).toMatchObject({
      code: 1,
      journal: ["chassis"],
    });
  });

  test("a pass whose runs all exit with 0 exits with 0", async () => {
    expect(await passOf("chassis", [passing, passing], [], new Map())).toMatchObject({
      code: 0,
      journal: ["chassis", "chassis"],
    });
  });

  test("a pass whose list fails its check exits with 1 before any run, naming the entry", async () => {
    const sources = new Map([
      ["test/links.test.ts", 'test("a test that stays", () => {});'],
      ["test/chassis.test.ts", 'test("what chassis does instead", () => {});'],
    ]);
    expect(await passOf("chassis", [passing], [stale], sources)).toEqual({
      code: 1,
      journal: [],
      lines: [
        'error: test:chassis: the list: "a test that went" of test/links.test.ts: the title appears 0 times in the file, not once',
      ],
    });
  });
});

// @doc README.md#development
// @decision .agents/decisions/261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs
// @decision .agents/decisions/261224_201424-ci-jobs-end-after-45-minutes.md
// @decision .agents/decisions/261226_221627-listener-handover.md#tests
describe("CI", () => {
  interface Step {
    env?: Record<string, string>;
    if?: string;
    run?: string;
  }
  interface Job {
    name: string;
    "timeout-minutes": number;
    steps: Step[];
  }

  test("each job installs what the lockfile names, then runs its steps, the second also when the first failed, and ends after 45 minutes", async () => {
    const workflow = Bun.YAML.parse(
      await readFile(join(ROOT, ".github", "workflows", "check.yml"), "utf8"),
    ) as { jobs: Record<string, Job> };
    const install: Step = { run: "bun install --frozen-lockfile" };
    const second = (run: string): Step => ({ if: `\${{ !cancelled() }}`, run });
    // A job has no condition of its own, by which GitHub could skip it in a run that passes.
    for (const job of Object.values(workflow.jobs)) {
      expect(Object.keys(job).sort()).toEqual(["name", "runs-on", "steps", "timeout-minutes"]);
    }
    // The first two steps check out the repository and install Bun.
    expect(
      Object.values(workflow.jobs).map((job) => [
        job.name,
        job["timeout-minutes"],
        job.steps.slice(0, 2).map((step) => step.if ?? "always"),
        job.steps.slice(2),
      ]),
    ).toEqual(
      (
        [
          [
            "Linux",
            [
              { run: "bun run check" },
              {
                ...second(
                  "sudo sysctl -w net.ipv4.tcp_migrate_req=1 net.ipv4.ip_unprivileged_port_start=80 && " +
                    'bun test test/listeners.test.ts test/ports.test.ts -t "migrate_req|own port"',
                ),
                env: { RACKU_TEST_LINUX_SETTINGS: "1" },
              },
            ],
          ],
          [
            "Linux, chassis",
            [{ run: "bun run test:chassis" }, second("bun run test:chassis --alternate")],
          ],
          ["macOS", [{ run: "bun test" }, second("bun run test:chassis")]],
          ["Windows", [{ run: "bun test" }]],
          ["Windows, chassis", [{ run: "bun run test:chassis" }]],
          ["Linux, latest Bun", [{ run: "bun test" }]],
          ["Linux, latest Bun, chassis", [{ run: "bun run test:chassis" }]],
        ] as Array<[string, Step[]]>
      ).map(([name, steps]) => [name, 45, ["always", "always"], [install, ...steps]]),
    );
  });
});

// @doc README.md#development
describe("package.json", () => {
  test("bun run test:chassis runs the script", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts["test:chassis"]).toBe("bun scripts/test-chassis.ts");
  });
});
