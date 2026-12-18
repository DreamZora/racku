/**
 * Tests of the parity run's script, `scripts/test-chassis.ts`: its arguments, the runs of
 * `bun test` that it makes, the check of its list of the tests left out, and its patterns of `-t`,
 * which a test runs with `bun test` on a fixture file; and of the script of `package.json` that
 * runs it.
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
  fillsOf,
  HUNG,
  isCaseOf,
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

  test("the list leaves out twenty-two tests, the same in both runs", () => {
    expect(LEFT_OUT.length).toBe(22);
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

  test("an entry of a case of test.each is found by the title as its source writes it, of which its title must be a case", () => {
    const each = "a %s test that differs by %d (%#) at 100%%";
    const of = (title: string): LeftOut => ({ ...entry, title, each });
    const call = `test.each([["hot", 3], ["cold", 4]] as const)(${JSON.stringify(each)}, () => {});`;
    const written = sources({ "test/links.test.ts": call });
    expect(checkList([of("a hot test that differs by 3 (0) at 100%")], written)).toEqual([]);
    expect(checkList([of("a cold test that differs by 4 (1) at 100%")], written)).toEqual([]);
    expect(checkList([of("a hot test that differs by 3 (0) at 100%")], sources())).toEqual([
      `"a hot test that differs by 3 (0) at 100%" of test/links.test.ts: the title appears 0 times in the file, not once`,
    ]);
    expect(checkList([of("a hot test that differs at 100%")], written)).toEqual([
      `"a hot test that differs at 100%" of test/links.test.ts: the title isn't a case of "${each}"`,
    ]);
    expect(
      checkList(
        [of("a hot test that differs by 3 (0) at 100%")],
        sources({ "test/links.test.ts": call, "test/swap.test.ts": call }),
      ),
    ).toEqual([
      `"a hot test that differs by 3 (0) at 100%" of test/links.test.ts: the title appears in test/swap.test.ts too`,
    ]);
  });

  test("an entry of a case of test.each whose own title appears in another file of the set, in test/ending.test.ts, or written out in its file fails", () => {
    const each = "a crash by %s names exit code %d";
    const title = "a crash by an uncaught exception names exit code 0";
    const listed: LeftOut = { ...entry, title, each };
    const call = `test.each([["an uncaught exception", 0], ["a rejection", 0]] as const)(${JSON.stringify(each)}, () => {});`;
    const named = `"${title}" of test/links.test.ts`;
    // A test of another file whose title ends with the case's would be left out of the passes too.
    expect(
      checkList(
        [listed],
        sources({
          "test/links.test.ts": call,
          "test/swap.test.ts": `test("after a swap, ${title}", () => {});`,
          [ENDING]: `// ${title}`,
        }),
      ),
    ).toEqual([
      `${named}: the title appears in test/swap.test.ts too`,
      `${named}: the title appears in ${ENDING} too`,
    ]);
    expect(
      checkList(
        [listed],
        sources({ "test/links.test.ts": `${call}\ntest("under rack start, ${title}", () => {});` }),
      ),
    ).toEqual([`${named}: the file writes the title out, besides its test.each`]);
  });

  test("an entry of a case of test.each whose table no longer holds the case is stale, as is one whose title no test.each writes", () => {
    const each = "a change by a %s swap, with code %d";
    const of = (title: string): LeftOut => ({ ...entry, title, each });
    const call = (table: string) =>
      sources({ "test/links.test.ts": `test.each(${table})(${JSON.stringify(each)}, () => {});` });
    expect(checkList([of("a change by a hot swap, with code 0")], call('[["hot", 0]]'))).toEqual(
      [],
    );
    expect(checkList([of("a change by a hot swap, with code 0")], call('[["cold", 0]]'))).toEqual([
      `"a change by a hot swap, with code 0" of test/links.test.ts: the table of its test.each holds no case of "hot"`,
    ]);
    expect(checkList([of("a change by a hot swap, with code 1")], call('[["hot", 10]]'))).toEqual([
      `"a change by a hot swap, with code 1" of test/links.test.ts: the table of its test.each holds no case of "1"`,
    ]);
    // A table that the call names by a variable lies elsewhere, so the check finds no case there.
    expect(checkList([of("a change by a hot swap, with code 0")], call("CASES"))).toEqual([
      `"a change by a hot swap, with code 0" of test/links.test.ts: the table of its test.each holds no case of "hot"`,
      `"a change by a hot swap, with code 0" of test/links.test.ts: the table of its test.each holds no case of "0"`,
    ]);
    expect(
      checkList(
        [of("a change by a hot swap, with code 0")],
        sources({ "test/links.test.ts": `test(${JSON.stringify(each)}, () => {});` }),
      ),
    ).toEqual([
      `"a change by a hot swap, with code 0" of test/links.test.ts: no test.each in the file writes "${each}"`,
    ]);
  });

  test("a case of test.each fills each placeholder with some text, and %% with %", () => {
    expect(isCaseOf("by an uncaught exception, code 0", "by %s, code %d")).toBe(true);
    expect(isCaseOf("by a (rejection), code 0", "by %s, code %d")).toBe(true);
    expect(isCaseOf("by , code 0", "by %s, code %d")).toBe(false);
    expect(isCaseOf("by an exception, kode 0", "by %s, code %d")).toBe(false);
    expect(isCaseOf("so by an exception, code 0", "by %s, code %d")).toBe(false);
    expect(isCaseOf("at 100%", "at 100%%")).toBe(true);
    expect(isCaseOf("at 100x", "at 100%%")).toBe(false);
    expect(
      fillsOf("by an uncaught exception, code 0 (2) at 100%", "by %s, code %d (%#) at 100%%"),
    ).toEqual([
      { placeholder: "%s", text: "an uncaught exception" },
      { placeholder: "%d", text: "0" },
      { placeholder: "%#", text: "2" },
    ]);
    expect(fillsOf("by an exception, kode 0", "by %s, code %d")).toBeUndefined();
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
describe("package.json", () => {
  test("bun run test:chassis runs the script", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts["test:chassis"]).toBe("bun scripts/test-chassis.ts");
  });
});
