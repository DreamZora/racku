/**
 * Helpers for rack tests: fixture paths, temporary app directories, log capture, and waits.
 *
 * @decision .agents/decisions/261115_222025-p0-api-details.md#test-fixtures
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-switch
 */
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type LogEntry,
  RackError,
  type RackEvent,
  type RackHandle,
  type RackSpec,
  rack,
  type StartOptions,
  start,
} from "racku";
import { readTestForm, TEST_FORM_VARIABLE, type TestForm, useFormSwitch } from "./forms.ts";

/**
 * The pass of the suites that `RACKU_TEST_FORM` sets, read once as this module loads: `sled` when
 * it is unset, as in `bun test`, or `chassis` or `alternate`, which `bun run test:chassis` sets.
 * Any other value throws here, so that every file of the run fails.
 */
export const TEST_FORM: TestForm = readTestForm(process.env[TEST_FORM_VARIABLE]);

/** The repository root. */
export const ROOT = join(import.meta.dir, "..", "..");

/** This directory; use it as the base directory of racks that mount fixture devices. */
export const FIXTURES = import.meta.dir;

/**
 * Removes `.rack/` under {@link FIXTURES}, where racks on the fixture devices write their
 * firmware, once per run, before any test builds there. Every build writes its bundle again, so
 * what an earlier run left has no use. The removal waits for the next run, since a run can't lose
 * the directory: on Windows, a rack that builds into it again, after it was removed while the
 * run went on, can't load its firmware.
 */
function removeFixtureRackDir(): void {
  try {
    rmSync(join(FIXTURES, ".rack"), { recursive: true, force: true });
  } catch {
    // A file another process holds stays; builds write their bundles again over what is left.
  }
}
removeFixtureRackDir();

/** Whether the tests run on Windows, which lacks POSIX signals, FIFOs, and Unix sockets. */
export const WINDOWS = process.platform === "win32";

/**
 * The exit code of a Worker in the two cases that Bun 1.5.0 changed, from the 0 of 1.4.4 and 1.4.5
 * to 1: one that an uncaught exception ends in a `bun test` process, the fifth Bun bug under watch,
 * and one that a late rejection that nothing handles ends, in any process. An uncaught exception
 * that ends a Worker elsewhere, such as in a `chassis` device's process, gives 1 with each.
 *
 * @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
 */
export const LATE_ERROR_CODE = Bun.semver.order(Bun.version, "1.5.0") < 0 ? 0 : 1;

// The fixtures of the chassis tests that abort their process refuse to in the process of this id,
// the test runner's, as when a test mounted one as sled; the environment of every Worker and
// chassis child of a rack that a test starts carries it.
// @decision .agents/decisions/261210_082430-chassis-form.md#tests
process.env.RACKU_TEST_RUNNER_PID = String(process.pid);

/**
 * Runs `rack` processes on Windows, where a test can stop one in order only through a console.
 *
 * @decision .agents/decisions/261118_015204-windows.md#changes-to-the-repository-and-the-tests
 */
const CONSOLE_HOST = join(import.meta.dir, "console-host.ts");

/**
 * The variable that carries a hosted command's extra environment variables to the console host,
 * as JSON, which the host gives to the command alone; `console-host.ts` names it too.
 */
const COMMAND_ENV = "RACKU_TEST_COMMAND_ENV";

/**
 * Where {@link CONTROL_DIR} sits. Outside Windows it is `/tmp`: the temporary directory of macOS
 * is long enough to push a socket path past the 104-byte limit of its Unix sockets.
 */
const CONTROL_PARENT = WINDOWS ? tmpdir() : "/tmp";

/** The name of a test run's runtime directory, before the id of the run's process. */
const CONTROL_PREFIX = "racku-test-control-";

/**
 * The runtime directory of the `rack` processes that tests start, so their management sockets
 * and control files stay out of the user's own. {@link useControlDir} removes it.
 */
export const CONTROL_DIR = join(CONTROL_PARENT, `${CONTROL_PREFIX}${process.pid}`);

/** Whether the running test file called {@link useControlDir}. */
let controlDirInUse = false;

/**
 * Removes {@link CONTROL_DIR} after the tests of the file that calls it, so that the directory
 * doesn't outlive the file; the racks of a later file create it again. Call it at the top level of
 * every test file that runs `rack` processes or gives a rack a control endpoint: {@link Cli}
 * refuses to start a process in a file that didn't.
 */
export function useControlDir(): void {
  beforeAll(() => {
    controlDirInUse = true;
  });
  afterAll(async () => {
    controlDirInUse = false;
    await removeDir(CONTROL_DIR);
  });
}

/**
 * Removes the runtime directories of earlier test runs whose process has ended, such as a run
 * stopped with Ctrl+C, which couldn't remove its own. A directory whose process still runs, or
 * belongs to another user, stays.
 */
function removeEndedRunsControlDirs(): void {
  let names: string[];
  try {
    names = readdirSync(CONTROL_PARENT);
  } catch {
    // A temporary directory that can't be read holds nothing this suite could remove either.
    return;
  }
  for (const name of names) {
    if (!name.startsWith(CONTROL_PREFIX)) continue;
    const pid = Number(name.slice(CONTROL_PREFIX.length));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      try {
        rmSync(join(CONTROL_PARENT, name), { recursive: true, force: true });
      } catch {
        // Another user's run left it, and only that user may remove it.
      }
    }
  }
}
removeEndedRunsControlDirs();

/** How long {@link removeDir} goes on trying, in ms. */
const REMOVE_MS = 10_000;

/**
 * Removes a directory, if there is one, and tries again for {@link REMOVE_MS} while it fails:
 * Windows keeps the files that a process ran or holds open until the process has ended, which can
 * come a moment after its exit is known.
 *
 * @throws Error naming the directory when it is still there after that.
 */
export async function removeDir(dir: string): Promise<void> {
  const until = Date.now() + REMOVE_MS;
  for (;;) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (Date.now() >= until) {
        const { message } = error as Error;
        throw new Error(`${dir} couldn't be removed within ${REMOVE_MS} ms: ${message}`);
      }
      await Bun.sleep(100);
    }
  }
}

/** A temporary app directory whose `node_modules` links to this repository. */
export interface TempApp {
  dir: string;
  /** Writes a file relative to the app directory. */
  write(path: string, content: string): Promise<void>;
  /** Reads a file relative to the app directory. */
  read(path: string): Promise<string>;
  remove(): Promise<void>;
}

/**
 * Creates an app directory outside the repository, so tests can edit its files freely.
 *
 * @param copy Paths relative to the repository root, copied into the app with the same layout
 *   relative to `from`.
 * @param from Directory that `copy` paths are relative to inside the app; defaults to the root.
 */
export async function tempApp(copy: string[] = [], from = ROOT): Promise<TempApp> {
  const dir = await mkdtemp(join(tmpdir(), "racku-test-"));
  await mkdir(join(dir, "node_modules", "@standard-schema"), { recursive: true });
  await symlink(ROOT, join(dir, "node_modules", "racku"), "dir");
  await symlink(join(ROOT, "node_modules", "valibot"), join(dir, "node_modules", "valibot"), "dir");
  await symlink(
    join(ROOT, "node_modules", "@standard-schema", "spec"),
    join(dir, "node_modules", "@standard-schema", "spec"),
    "dir",
  );
  await Bun.write(
    join(dir, "package.json"),
    JSON.stringify({
      name: "racku-test-app",
      private: true,
      type: "module",
      dependencies: { racku: "*", valibot: "*" },
    }),
  );
  for (const path of copy) {
    await cp(join(from, path), join(dir, path), { recursive: true });
  }
  return {
    dir,
    write: (path, content) => Bun.write(join(dir, path), content).then(() => undefined),
    read: (path) => Bun.file(join(dir, path)).text(),
    remove: () => removeDir(dir),
  };
}

/** Collects log entries and rack events for assertions. */
export class Recorder {
  readonly logs: LogEntry[] = [];
  readonly events: RackEvent[] = [];
  readonly logger = (entry: LogEntry) => {
    this.logs.push(entry);
  };

  /** Subscribes to a rack's events. */
  attach(running: RackHandle): this {
    running.subscribe((event) => {
      if (event.type !== "log") this.events.push(event);
    });
    return this;
  }

  /** The `hook` field of every `hook` log entry, as `<device>.<hook>`. */
  hooks(): string[] {
    return this.logs
      .filter((entry) => entry.message === "hook")
      .map((entry) => `${entry.device}.${(entry.data as { hook: string }).hook}`);
  }

  /** The URL from the last `listening` entry of an HTTP panel, by default `http-panel`. */
  panelUrl(device = "http-panel"): string {
    const entry = this.logs.findLast((e) => e.message === "listening" && e.device === device);
    if (entry === undefined) throw new Error(`${device} did not listen`);
    return (entry.data as { url: string }).url;
  }
}

/** A rack started by {@link useRacks}, with its recorder. */
export interface TestRack {
  running: RackHandle;
  rec: Recorder;
}

/**
 * Returns a function that starts racks on the fixture devices and stops them after each test.
 * Call it at the top level of a test file.
 *
 * In a pass of `bun run test:chassis`, it starts each rack through the switch of `forms.ts`, which
 * gives its devices the pass's forms, and checks each instance that powers on against them: it is
 * {@link racksIn} with the pass that `RACKU_TEST_FORM` sets.
 */
export function useRacks(): (spec: RackSpec, options?: StartOptions) => Promise<TestRack> {
  return racksIn(TEST_FORM);
}

/**
 * Returns a function that starts racks on the fixture devices through the switch of `forms.ts` in
 * a pass, and stops them after each test: {@link useRacks} in the pass that `RACKU_TEST_FORM` sets,
 * and the tests of the switch in each pass. Call it at the top level of a test file, or of a
 * `describe`, whose tests its hooks then cover.
 *
 * @param form The pass: on `sled`, each rack starts as its test gives it.
 */
export function racksIn(
  form: TestForm,
): (spec: RackSpec, options?: StartOptions) => Promise<TestRack> {
  const startRack = useFormSwitch(form, (spec, options) => start(rack("test", spec), options));
  return async (spec, options = {}) => {
    const rec = new Recorder();
    const running = await startRack(spec, { baseDir: FIXTURES, logger: rec.logger, ...options });
    rec.attach(running);
    return { running, rec };
  };
}

/**
 * A `rack` command-line process with its combined output. On Windows, `rack start` and `rack dev`
 * run through `console-host.ts`, which turns {@link Cli.kill} into Ctrl+C or Ctrl+Break. Other
 * commands end by themselves, and run directly, which spares a process. A command with
 * `--stop-on-stdin-close` runs directly on every system, with its standard input a pipe that
 * {@link Cli.closeInput} closes.
 */
export class Cli {
  readonly process: Bun.Subprocess<"ignore" | "pipe", "pipe", "pipe">;
  /** Standard output and standard error together, in the order they arrived. */
  output = "";
  /** Standard output alone. */
  stdout = "";
  /**
   * Resolves when standard output and standard error have ended, once every process that writes
   * to them has exited, such as a child that inherited them from the command.
   */
  readonly ended: Promise<void>;
  readonly #hosted: boolean;
  readonly #detached: boolean;

  /**
   * Runs `bun src/cli.ts <args>` with the Bun that runs the tests.
   *
   * @param args Command-line arguments, for example `["start", "rack.ts"]`.
   * @param cwd Working directory.
   * @param env Extra environment variables of the command. On Windows, the console host doesn't
   *   take them: it is a Bun process too, in which Bun's options among them, such as `--inspect`
   *   in `BUN_OPTIONS`, would act first, and it gives them to the command alone.
   * @param command Replaces the whole command line, for running the CLI another way.
   * @param input `"pipe"` runs the command directly with its standard input a pipe, as
   *   `--stop-on-stdin-close` does. `"console"` runs it on a console of its own on Windows, as
   *   `start` and `dev` run, for a command without either word, such as an executable's.
   * @param detached On Linux and macOS, runs the command in a session and a process group of its
   *   own, which {@link Cli.signalGroup} signals as a terminal signals its foreground group; on
   *   Windows, where `start` and `dev` run on a console of their own, it changes nothing.
   */
  constructor(
    args: string[],
    cwd: string,
    env: Record<string, string> = {},
    command = [process.execPath, join(ROOT, "src", "cli.ts"), ...args],
    input?: "pipe" | "console",
    detached = false,
  ) {
    if (!controlDirInUse) {
      throw new Error("call useControlDir() at the top level of this test file");
    }
    const piped = input === "pipe" || command.includes("--stop-on-stdin-close");
    this.#hosted =
      WINDOWS &&
      !piped &&
      (input === "console" || command.includes("start") || command.includes("dev"));
    this.#detached = detached && !WINDOWS;
    const base = { ...process.env, XDG_RUNTIME_DIR: CONTROL_DIR };
    this.process = Bun.spawn(
      this.#hosted ? [process.execPath, CONSOLE_HOST, ...command] : command,
      {
        cwd,
        env: this.#hosted ? { ...base, [COMMAND_ENV]: JSON.stringify(env) } : { ...base, ...env },
        stdin: this.#hosted || piped ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: this.#detached,
      },
    );
    this.ended = Promise.all([
      this.#pump(this.process.stdout, true),
      this.#pump(this.process.stderr, false),
    ]).then(() => undefined);
  }

  async #pump(stream: ReadableStream<Uint8Array>, stdout: boolean): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      this.output += text;
      if (stdout) this.stdout += text;
    }
  }

  /** Waits until the output matches `pattern`. */
  waitFor(pattern: RegExp, timeout = 15_000): Promise<RegExpMatchArray> {
    return waitFor(() => this.output.match(pattern) ?? undefined, timeout).catch(() => {
      throw new Error(`no output matching ${pattern} in:\n${this.output}`);
    });
  }

  /** Waits for the HTTP panel, `http-panel`, to listen, and returns its URL. */
  async panelUrl(): Promise<string> {
    const match = await this.waitFor(/\[http-panel\] info listening \{"url":"([^"]+)"\}/);
    return match[1] as string;
  }

  /** Resolves with the exit code once the process has exited and its output is read. */
  async exited(): Promise<number> {
    const code = await this.process.exited;
    await Bun.sleep(20);
    return code;
  }

  /**
   * Sends `signal`. On Windows, `SIGINT` arrives as Ctrl+C and `SIGBREAK` as Ctrl+Break, and any
   * other signal ends the process at once, since Windows has no others.
   */
  kill(signal: NodeJS.Signals = "SIGINT"): void {
    if (!this.#hosted) {
      this.process.kill(signal);
      return;
    }
    const stdin = this.process.stdin;
    if (typeof stdin !== "object" || stdin === null) return;
    try {
      ignoreFailure(stdin.write(`${signal}\n`));
      ignoreFailure(stdin.flush());
    } catch {
      // The console host has exited, and with it the command: there is nothing left to signal.
    }
  }

  /**
   * Sends `signal` to the command's process group, as a terminal sends Ctrl-C to its foreground
   * group: on Linux and macOS, to every process of the group that a command run `detached` leads;
   * on Windows, to the command's console as {@link Cli.kill} does, whose events every process on
   * the console receives.
   *
   * @throws Error on Linux and macOS for a command not run `detached`, whose group is the test's.
   */
  signalGroup(signal: NodeJS.Signals = "SIGINT"): void {
    if (WINDOWS) {
      this.kill(signal);
      return;
    }
    if (!this.#detached) throw new Error("only a command run detached leads a group of its own");
    process.kill(-this.process.pid, signal);
  }

  /** Closes the standard input of a command run with `--stop-on-stdin-close`. */
  async closeInput(): Promise<void> {
    const stdin = this.process.stdin;
    if (typeof stdin === "object" && stdin !== null) await stdin.end();
  }

  /** Ends the process at once and waits until it has exited, so that its directory can go. */
  async stop(): Promise<void> {
    this.kill("SIGKILL");
    await this.process.exited;
  }
}

/**
 * Drops the failure of a write, or a flush, to the standard input of a console host that has
 * exited before Bun saw its exit, such as one that `bun test` killed at a test's timeout while a
 * cleanup held the event loop: Bun then gives a promise that rejects with `EPIPE`, which would fail
 * the run as an unhandled error. As when the write throws, the command has ended with its host.
 */
function ignoreFailure(result: unknown): void {
  if (result instanceof Promise) {
    result.catch(() => {
      // The console host has exited, and with it the command: there is nothing left to signal.
    });
  }
}

/**
 * Returns a function that tells the warnings that Bun printed for its own timers on the test's
 * thread during the test, such as a `TimeoutOverflowWarning` for a timer armed with a delay longer
 * than a timer can wait, which Bun runs after 1 ms. It waits first for warnings still on their
 * way, which Bun delivers after a microtask. Call it at the top level of a test file.
 *
 * The timers of the rack's main thread and of the bench run on the test's thread; a device's run
 * in its Worker, whose warnings the test's thread doesn't see.
 *
 * @decision .agents/decisions/261210_222347-long-timeouts.md#tests
 */
export function useTimerWarnings(): () => Promise<string[]> {
  const seen: string[] = [];
  const listener = (warning: Error) => {
    if (/^Timeout\w*Warning$/.test(warning.name)) seen.push(`${warning.name}: ${warning.message}`);
  };
  beforeEach(() => {
    seen.length = 0;
    process.on("warning", listener);
  });
  afterEach(() => {
    process.off("warning", listener);
  });
  return async () => {
    await Bun.sleep(1);
    return [...seen];
  };
}

/** Polls `check` until it returns a value other than `undefined` or `false`. */
export async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeout = 5_000,
): Promise<T> {
  const until = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

/** Returns the code of the `RackError` that `promise` rejects with. */
export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  throw new Error("expected a rejection");
}

/** Returns the `RackError` that `promise` rejects with. */
export async function errorOf(promise: Promise<unknown>): Promise<RackError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RackError) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}
