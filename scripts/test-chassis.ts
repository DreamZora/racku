/**
 * The parity run: runs the suites of swaps, links, streams, backlogs, listeners, watchdogs,
 * faults, metrics, and the HTTP panel again, with their devices `chassis`, through the switch of
 * `test/fixtures/forms.ts`.
 *
 * `bun run test:chassis` runs the chassis pass, in which every device that the switch reaches is
 * `chassis`; `bun run test:chassis --alternate` the alternating pass, in which a placed rack's
 * devices are `chassis` and `sled` in turn. Paths of files of the set narrow a pass to them, and
 * `test/ending.test.ts` to its `describe` "a hung instance". Any other argument is a usage error,
 * with exit code 2.
 *
 * Before it starts `bun test`, it checks its list of the tests left out, and fails with exit code 1
 * naming an entry that is stale or ambiguous, or whose counterpart is missing. It then runs
 * `bun test` once on the set's files, and once on `test/ending.test.ts`, one after the other,
 * since each run removes `test/fixtures/.rack` as it loads, each with the Bun that runs this
 * script, `RACKU_TEST_FORM` in its environment, and a pattern of `-t` that leaves out the tests of
 * the list. It exits with code 0 when every run does, and otherwise with the first code that isn't.
 *
 * Never run it beside `bun test`, or beside another pass, in one checkout.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-script
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#what-runs-again
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-tests-left-out
 */
import { join } from "node:path";

/** The repository's root, from which the runs name their files. */
const ROOT = join(import.meta.dir, "..");

/**
 * The set: the suites of the nine kinds that the chassis decision names, the file of the checks of
 * a device's control channel, the file of the worker-channels decision's checks, the file of the
 * ports of listeners, the file of stale states, and those of connected racks.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#tests
 * @decision .agents/decisions/261226_183908-connected-racks.md#tests
 */
export const SET: readonly string[] = [
  "test/swap.test.ts",
  "test/replace.test.ts",
  "test/stale-state.test.ts",
  "test/changes.test.ts",
  "test/hotplug.test.ts",
  "test/safety.test.ts",
  "test/links.test.ts",
  "test/backplane.test.ts",
  "test/every.test.ts",
  "test/transfer.test.ts",
  "test/streams.test.ts",
  "test/backlogs.test.ts",
  "test/listeners.test.ts",
  "test/ports.test.ts",
  "test/watchdog.test.ts",
  "test/metrics.test.ts",
  "test/http-panel.test.ts",
  "test/reset.test.ts",
  "test/control-channel.test.ts",
  "test/channels.test.ts",
  "test/racks.test.ts",
  "test/racks-bounds.test.ts",
  "test/racks-guide.test.ts",
  "test/racks-hostile.test.ts",
  "test/racks-http.test.ts",
  "test/racks-loss.test.ts",
  "test/racks-port.test.ts",
  "test/racks-swaps.test.ts",
  "test/racks-tls.test.ts",
];

/** The file whose `describe` {@link HUNG} the passes run by itself, in a run of its own. */
export const ENDING = "test/ending.test.ts";

/** The label of the `describe` of {@link ENDING} that the passes run: swaps of hung devices. */
export const HUNG = "a hung instance";

/** A test that an accepted decision makes differ for `chassis`, and the test that checks it. */
export interface LeftOut {
  /** The test's file. */
  file: string;
  /** The test's title, which its full name ends with. */
  title: string;
  /** The section of an accepted decision that makes what it expects differ for `chassis`. */
  why: string;
  /** A test among the chassis tests that `bun test` runs, which checks what `chassis` does. */
  counterpart: { file: string; title: string };
}

const ENDING_AND_CRASHES = ".agents/decisions/261210_082430-chassis-form.md#ending-and-crashes";
const COUNTERS_LAG = ".agents/decisions/261211_025602-chassis-details.md#bounds";
const VALUES_THAT_CROSS = ".agents/decisions/261210_082430-chassis-form.md#values-that-cross";
const BLOCKED_AND_BITTEN = {
  file: "test/chassis.test.ts",
  title:
    "a chassis device blocked in native code is bitten, its process is killed, and its slot serves again, with no stuck instance",
};
const CANT_CROSS_BETWEEN_DEVICES = {
  file: "test/chassis-values.test.ts",
  title:
    "%s fails a call and a result, and its event doesn't arrive, through a bridge and through a host, and the counters count it where a host sees it",
};
const CANT_CROSS_FROM_OUTSIDE = {
  file: "test/chassis.test.ts",
  title:
    "a call whose input, or a result whose value, holds a SharedArrayBuffer fails at once, and the chassis device serves on",
};

/**
 * The list of the tests left out of both passes, and of both runs of `bun test`: only the tests
 * whose expectations an accepted decision makes differ for `chassis`.
 */
export const LEFT_OUT: readonly LeftOut[] = [
  {
    file: "test/watchdog.test.ts",
    title:
      "a Worker stuck in native code faults its slot once hookTimeout passes, and a swap brings the device back",
    why: ENDING_AND_CRASHES,
    counterpart: BLOCKED_AND_BITTEN,
  },
  {
    file: "test/watchdog.test.ts",
    title:
      "an update stuck in native code on probation doesn't become known-good while the rack waits for it",
    why: ENDING_AND_CRASHES,
    counterpart: {
      file: "test/chassis.test.ts",
      title:
        "an update on probation whose chassis instance blocks in native code is bitten, and the device falls back to the firmware before it",
    },
  },
  {
    file: "test/listeners.test.ts",
    title: "a thread stuck in native code keeps its port, and status() lists its listeners",
    why: ENDING_AND_CRASHES,
    counterpart: {
      file: "test/chassis.test.ts",
      title:
        "a chassis device blocked in native code is bitten, and its next instance listens on its port again",
    },
  },
  {
    file: "test/metrics.test.ts",
    title: "active and pending count calls in flight, which status() counts as well",
    why: COUNTERS_LAG,
    counterpart: {
      file: "test/chassis.test.ts",
      title:
        "active and pending count a chassis device's calls in flight, which status() counts as well once the counters' lag has passed",
    },
  },
  {
    file: "test/streams.test.ts",
    title: "the streams counters, and active and pending while a stream is open",
    why: COUNTERS_LAG,
    counterpart: {
      file: "test/chassis.test.ts",
      title:
        "the streams counters of chassis devices, and active and pending while a stream is open, which status() counts once the counters' lag has passed",
    },
  },
  {
    file: "test/transfer.test.ts",
    title: "a SharedArrayBuffer in a call between devices is shared, not copied",
    why: VALUES_THAT_CROSS,
    counterpart: CANT_CROSS_BETWEEN_DEVICES,
  },
  {
    file: "test/transfer.test.ts",
    title: "rack.call shares a typed array on a SharedArrayBuffer with the provider",
    why: VALUES_THAT_CROSS,
    counterpart: CANT_CROSS_FROM_OUTSIDE,
  },
  {
    file: "test/transfer.test.ts",
    title: "a SharedArrayBuffer in a result is shared with the caller",
    why: VALUES_THAT_CROSS,
    counterpart: CANT_CROSS_FROM_OUTSIDE,
  },
  {
    file: "test/transfer.test.ts",
    title: "a SharedArrayBuffer in an event is shared with the subscribers",
    why: VALUES_THAT_CROSS,
    counterpart: CANT_CROSS_BETWEEN_DEVICES,
  },
];

/** A pass, as its arguments ask for it. */
export interface Invocation {
  pass: "chassis" | "alternate";
  /** The files of the set that the pass runs; all of them when no argument names one. */
  files: string[];
  /** Whether the pass runs the `describe` {@link HUNG} of {@link ENDING}. */
  ending: boolean;
}

/** An argument that names a file, as a path from the root with `/`, without `./`. */
function fileOf(argument: string): string {
  return argument.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

/**
 * Reads the arguments of a pass.
 *
 * @param args The arguments after the script's path.
 * @returns The pass and what it runs, or the usage error, for an argument that is neither
 *   `--alternate`, a file of the set, nor `test/ending.test.ts`.
 */
export function parseArguments(args: readonly string[]): Invocation | { error: string } {
  let pass: Invocation["pass"] = "chassis";
  const named = new Set<string>();
  for (const argument of args) {
    if (argument === "--alternate") {
      pass = "alternate";
      continue;
    }
    const file = fileOf(argument);
    if (!SET.includes(file) && file !== ENDING) {
      return {
        error: `${argument} is neither --alternate, a file of the set, nor ${ENDING}`,
      };
    }
    named.add(file);
  }
  if (named.size === 0) return { pass, files: [...SET], ending: true };
  return { pass, files: SET.filter((file) => named.has(file)), ending: named.has(ENDING) };
}

/** A title with the characters that a regular expression gives a meaning escaped. */
export function escapeTitle(title: string): string {
  return title.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/**
 * The pattern of `-t` that leaves out the tests whose full names end with a listed title, and runs
 * every other test of the files.
 */
export function filesPattern(titles: readonly string[]): string {
  return `^(?!.*(?:${titles.map(escapeTitle).join("|")})$).*$`;
}

/**
 * The pattern of `-t` that takes the tests of the `describe` `label`, but those whose full names
 * end with a listed title. A test's full name is its `describe`'s label and its title, joined by
 * a space, so a `describe` that the file no longer holds matches no test, which fails the run.
 */
export function describePattern(titles: readonly string[], label: string): string {
  return `^(?!.*(?:${titles.map(escapeTitle).join("|")})$)${escapeTitle(label)} `;
}

/** One run of `bun test` in a pass. */
export interface Run {
  /** The files, each a path from the root that starts with `./`, so that Bun takes no others. */
  paths: string[];
  /** The pattern of `-t`. */
  pattern: string;
  /** What the run takes, as its line before it says. */
  what: string;
}

/**
 * The runs of `bun test` that a pass makes: one on its files of the set, and one on the
 * `describe` {@link HUNG} of {@link ENDING}, each only when the pass takes them.
 */
export function runsOf(invocation: Invocation, list: readonly LeftOut[] = LEFT_OUT): Run[] {
  const titles = list.map((entry) => entry.title);
  const runs: Run[] = [];
  if (invocation.files.length > 0) {
    const paths = invocation.files.map((file) => `./${file}`);
    runs.push({
      paths,
      pattern: filesPattern(titles),
      what: `${paths.length} ${paths.length === 1 ? "file" : "files"}: ${paths.join(", ")}`,
    });
  }
  if (invocation.ending) {
    runs.push({
      paths: [`./${ENDING}`],
      pattern: describePattern(titles, HUNG),
      what: `the describe "${HUNG}" of ./${ENDING}`,
    });
  }
  return runs;
}

/** How many times `part` appears in `text`. */
function count(text: string, part: string): number {
  let found = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) found++;
  return found;
}

/**
 * Checks the list against the sources of the files: each entry's title appears in the source of
 * its file exactly once, as when no other test's title ends with it, and in no other file of the
 * set or {@link ENDING}; and its counterpart's title appears in the source of the counterpart's
 * file.
 *
 * @param list The list.
 * @param sources The text of each file that the list names, and of each file of the set and
 *   {@link ENDING}, by its path from the root; a file that is missing has none.
 * @returns One problem for each failure of an entry, naming it.
 */
export function checkList(
  list: readonly LeftOut[],
  sources: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  for (const entry of list) {
    const named = `"${entry.title}" of ${entry.file}`;
    const own = sources.get(entry.file);
    const times = own === undefined ? 0 : count(own, entry.title);
    if (times !== 1) {
      problems.push(
        own === undefined
          ? `${named}: the file doesn't exist`
          : `${named}: the title appears ${times} times in the file, not once`,
      );
    }
    for (const file of [...SET, ENDING]) {
      if (file === entry.file) continue;
      const text = sources.get(file);
      if (text?.includes(entry.title)) {
        problems.push(`${named}: the title appears in ${file} too`);
      }
    }
    const counterpart = sources.get(entry.counterpart.file);
    if (counterpart === undefined || !counterpart.includes(entry.counterpart.title)) {
      problems.push(
        `${named}: its counterpart "${entry.counterpart.title}" isn't in ${entry.counterpart.file}`,
      );
    }
  }
  return problems;
}

/** Reads the files that {@link checkList} takes, from the root. */
async function readSources(list: readonly LeftOut[]): Promise<Map<string, string>> {
  const files = new Set([
    ...SET,
    ENDING,
    ...list.flatMap((entry) => [entry.file, entry.counterpart.file]),
  ]);
  const sources = new Map<string, string>();
  for (const file of files) {
    const handle = Bun.file(join(ROOT, file));
    if (await handle.exists()) sources.set(file, await handle.text());
  }
  return sources;
}

/** Where the script prints its lines: the line before each run, and the problems of the list. */
export interface Printer {
  log(line: string): void;
  error(line: string): void;
}

/** What a pass's runs check first, where they start, what they get, and where their output goes. */
export interface PassOptions {
  /** The list of the tests left out, which {@link checkList} checks before any run. */
  list: readonly LeftOut[];
  /** The text of each file that {@link checkList} reads, by its path from the root. */
  sources: ReadonlyMap<string, string>;
  /** The directory in which each run of `bun test` starts: the repository's root. */
  cwd: string;
  /** The environment of each run, to which the pass adds `RACKU_TEST_FORM`. */
  env: Readonly<Record<string, string | undefined>>;
  /** Where each run's input and output go: the script's own, or nowhere, as in its tests. */
  stdio: "inherit" | "ignore";
  /** Where the script's own lines go. */
  print: Printer;
}

/**
 * Runs a pass: checks the list, then runs `bun test` once for each run, one after the other,
 * since each run removes `test/fixtures/.rack` as it loads, each with the Bun that runs this
 * process, `RACKU_TEST_FORM` set to the pass, and the run's files and pattern, after a line that
 * names the pass, what the run takes, and the titles that it leaves out.
 *
 * @param pass The pass, which `RACKU_TEST_FORM` gives each run.
 * @param runs The runs, as {@link runsOf} makes them.
 * @param options The list and its sources, and where the runs start, with what, and print.
 * @returns 1 when the list fails its check, before any run, with each problem printed; otherwise
 *   0 when every run exits with 0, and the first exit code that isn't 0 when one doesn't.
 */
export async function runPass(
  pass: Invocation["pass"],
  runs: readonly Run[],
  options: PassOptions,
): Promise<number> {
  const problems = checkList(options.list, options.sources);
  if (problems.length > 0) {
    for (const problem of problems) options.print.error(`test:chassis: the list: ${problem}`);
    return 1;
  }
  const leftOut = options.list.map((entry) => `"${entry.title}"`).join(", ");
  let exitCode = 0;
  for (const run of runs) {
    options.print.log(`test:chassis: the ${pass} pass, ${run.what}; it leaves out ${leftOut}`);
    const child = Bun.spawn([process.execPath, "test", ...run.paths, "-t", run.pattern], {
      cwd: options.cwd,
      env: { ...options.env, RACKU_TEST_FORM: pass },
      stdio: [options.stdio, options.stdio, options.stdio],
    });
    const code = await child.exited;
    if (exitCode === 0 && code !== 0) exitCode = code;
  }
  return exitCode;
}

if (import.meta.main) {
  const invocation = parseArguments(process.argv.slice(2));
  if ("error" in invocation) {
    console.error(`test:chassis: ${invocation.error}`);
    console.error("usage: bun run test:chassis [--alternate] [test/<file>.test.ts ...]");
    process.exit(2);
  }
  process.exit(
    await runPass(invocation.pass, runsOf(invocation), {
      list: LEFT_OUT,
      sources: await readSources(LEFT_OUT),
      cwd: ROOT,
      env: process.env,
      stdio: "inherit",
      print: console,
    }),
  );
}
