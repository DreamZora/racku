/**
 * What the tests of the processes around a `chassis` child share: the states of processes, their
 * process groups and sessions, a bounded wait, the ways in which device code starts a process, and
 * the end of every process that a test started, which reads the process's command line first, so
 * that an id that the system has given to another process since is never ended.
 *
 * Ported from the probes of the decision on a chassis device's processes, `probes/chassis/lib.ts`
 * of commit f235171 on the branch `chassis-probe`, with three ways that the probes didn't have:
 * through a shell, a process that moves itself to a session of its own with `setsid`, and on
 * Windows one that breaks away from the job objects of the process that starts it.
 *
 * Device code imports {@link startIn}; the tests import the rest. Every process that it starts
 * lives a minute at most, as `idle.ts` and {@link NON_BUN} do.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#tests
 */
import { dlopen, FFIType } from "bun:ffi";
import { spawn as spawnChild } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

export const WINDOWS = process.platform === "win32";
export const LINUX = process.platform === "linux";
export const MACOS = process.platform === "darwin";

/** The idle process: see `idle.ts`. */
const IDLE = join(import.meta.dir, "idle.ts");
/** How long a process that a way starts has to say that it runs. */
const READY_MS = 10_000;
/** The longest that an external tool, such as `ps` or PowerShell, may run. */
const TOOL_MS = 30_000;

/**
 * The longest that {@link endOwned} takes: two runs of an external tool, on macOS `ps` for the
 * states and again for the command lines, one of PowerShell on Windows, and none on Linux. A hook
 * that calls it needs a timeout of its own above this, since Bun gives a hook 5 s by default, and
 * PowerShell's first query of a run took 2.5 to 4.4 s on GitHub's Windows runners.
 */
export const END_OWNED_MS = 2 * TOOL_MS;

/**
 * The ways in which device code starts a process:
 * - `spawn+env`: `Bun.spawn` with `env: { ...process.env }`, the calling thread's environment;
 * - `spawn`: `Bun.spawn` without `env`, which passes the process's own environment;
 * - `child_process`: `node:child_process`'s `spawn` without `env`, which passes `process.env`;
 * - `non-bun`: `Bun.spawn` of {@link NON_BUN}, a program that isn't Bun;
 * - `shell`: `node:child_process`'s `spawn` with `shell: true`, `/bin/sh` or `cmd.exe`, which
 *   starts a Bun process and waits for it;
 * - `spawn+detached` and `child_process+detached`: the same as `spawn` and `child_process`, with
 *   `detached: true`;
 * - `setsid`, on Linux and macOS: `Bun.spawn` of a Bun process that moves itself to a session and a
 *   process group of its own, through `bun:ffi`, as a daemon does;
 * - `breakaway`, on Windows: a Bun process that `CreateProcessW` of `kernel32.dll` creates, through
 *   `bun:ffi`, with `CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW`, which breaks away from the job
 *   objects of the process that starts it, as a device does that starts a process that is to
 *   outlive its instance; it gets the calling process's environment and none of its handles.
 *
 * Every Bun process that they start runs `idle.ts`.
 */
export const WAYS = [
  "spawn+env",
  "spawn",
  "child_process",
  "non-bun",
  "shell",
  "spawn+detached",
  "child_process+detached",
  "setsid",
  "breakaway",
] as const;

export type Way = (typeof WAYS)[number];

/**
 * The ways whose processes stay in the process group, or the job object, of a `chassis` child that
 * starts them: on Windows, those started detached too, since the job object that the child makes
 * for itself holds every process that its device starts, but one that breaks away from it.
 *
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
 */
export const STAYING: readonly Way[] = WINDOWS
  ? [
      "spawn+env",
      "spawn",
      "child_process",
      "non-bun",
      "shell",
      "spawn+detached",
      "child_process+detached",
    ]
  : ["spawn+env", "spawn", "child_process", "non-bun", "shell"];

/**
 * The ways whose processes leave it: on Linux and macOS, those started detached, and `setsid`,
 * which only they have; on Windows, `breakaway`, which only it has.
 *
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
 */
export const LEAVING: readonly Way[] = WINDOWS
  ? ["breakaway"]
  : ["spawn+detached", "child_process+detached", "setsid"];

/** Whether `value` names a way. */
export function isWay(value: unknown): value is Way {
  return (WAYS as readonly unknown[]).includes(value);
}

/**
 * The program that isn't Bun, which `non-bun` starts: one that waits about a minute without a
 * console and writes nothing, `sleep 60`, or on Windows `ping -n 60 127.0.0.1`.
 */
export const NON_BUN = WINDOWS ? ["ping", "-n", "60", "127.0.0.1"] : ["sleep", "60"];

/** A process that a way started, with the command that started it. */
export interface Started {
  way: Way;
  pid: number;
  /** The program and its arguments, which {@link endOwned} compares with the command line. */
  command: string[];
  /** For `shell`, the Bun process that the shell started and waits for. */
  program?: { pid: number; command: string[] };
}

/** How {@link startIn} starts a process. */
export interface StartOptions {
  /** Its standard error: the calling process's, by default, or none. */
  stderr?: "inherit" | "ignore";
  /** A TCP port of 127.0.0.1 that a Bun process takes before it says that it runs, and holds. */
  listen?: number;
  /**
   * The Bun that a Bun process runs, and the `idle.ts` that it runs: by default the calling
   * process's executable and the `idle.ts` beside this module. A device in an executable that
   * `rack compile` made, whose `process.execPath` is that executable, and whose packaged code names
   * no file beside its source, gives the test's.
   */
  program?: readonly [bun: string, idle: string];
}

/**
 * Starts a process in `way`, from the calling thread, as device code would, and waits until it
 * runs: until a Bun process wrote its id, which `idle.ts` does once its event loop runs, or at once
 * for {@link NON_BUN}. Its standard input is closed, and its standard output, but for
 * {@link NON_BUN}'s, is a pipe that only its first line is read from; `breakaway`'s has none of
 * the calling process's handles, and writes its id to a file instead, with `idle.ts`'s `ready=`.
 *
 * @throws Error when it can't start, when a Bun process writes something else than its id, such as
 *   when it can't take its port, or when it says nothing within 10 s.
 */
export async function startIn(way: Way, options: StartOptions = {}): Promise<Started> {
  const stderr = options.stderr ?? "inherit";
  const [bun, idle] = options.program ?? [process.execPath, IDLE];
  const args = [idle, ...(options.listen === undefined ? [] : [`listen=${options.listen}`])];
  if (way === "breakaway") return startBreakaway(bun, args);
  if (way === "non-bun") {
    const proc = Bun.spawn(NON_BUN, { stdio: ["ignore", "ignore", stderr] });
    return { way, pid: proc.pid, command: NON_BUN };
  }
  if (way === "child_process" || way === "child_process+detached") {
    const child = spawnChild(bun, args, {
      stdio: ["ignore", "pipe", stderr],
      ...(way === "child_process+detached" ? { detached: true } : {}),
    });
    const pid = idOf(await firstLine(child.stdout), way);
    return { way, pid, command: [bun, ...args] };
  }
  if (way === "shell") {
    // The shell stays as the program's parent: `; exit $?` keeps it from running the program in its
    // own place, and `cmd.exe /c` waits for it.
    const line = WINDOWS
      ? [bun, ...args].map((arg) => `"${arg}"`).join(" ")
      : `${[bun, ...args].map((arg) => `'${arg}'`).join(" ")}; exit $?`;
    const child = spawnChild(line, { shell: true, stdio: ["ignore", "pipe", stderr] });
    const program = idOf(await firstLine(child.stdout), way);
    const shell = WINDOWS
      ? [process.env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", `"${line}"`]
      : ["/bin/sh", "-c", line];
    return {
      way,
      pid: child.pid ?? 0,
      command: shell,
      program: { pid: program, command: [bun, ...args] },
    };
  }
  const command = [bun, ...args, ...(way === "setsid" ? ["setsid"] : [])];
  const proc = Bun.spawn(command, {
    // Without the key for `spawn`, as device code that passes no env writes it.
    ...(way === "spawn+env" ? { env: { ...process.env } } : {}),
    stdio: ["ignore", "pipe", stderr],
    ...(way === "spawn+detached" ? { detached: true } : {}),
  });
  return { way, pid: idOf(await firstLine(proc.stdout), way), command };
}

/**
 * Starts the Bun `bun` with `args`, a process that breaks away from the calling process's job
 * objects, as {@link WAYS} has `breakaway`, and waits until it has written its id to a file of a
 * directory of its own, which it then removes.
 */
async function startBreakaway(bun: string, args: readonly string[]): Promise<Started> {
  const dir = mkdtempSync(join(tmpdir(), "racku-breakaway-"));
  const file = join(dir, "ready");
  const command = [bun, ...args, `ready=${file}`];
  try {
    createBreakingAway(command);
    // A whole line: the id, which the process writes in one piece, then its end.
    const written = await waitUntil(() => textOf(file)?.includes("\n") === true, READY_MS);
    const line = written === null ? undefined : textOf(file)?.split("\n")[0]?.trim();
    return { way: "breakaway", pid: idOf(line, "breakaway"), command };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A file's text, or `undefined` while it doesn't exist. */
function textOf(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    // Not written yet.
    return undefined;
  }
}

/**
 * Creates the process of `command` with `CreateProcessW` of `kernel32.dll`, and
 * `CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW`: in none of the calling process's job objects, as
 * long as they let a process break away, and with no console window. It inherits no handle, and
 * closes the handles of the process and its thread that it gets.
 *
 * @throws Error when `CreateProcessW` fails, such as in a job object that doesn't let a process
 *   break away, with the number that `GetLastError()` gave.
 */
function createBreakingAway(command: readonly string[]): void {
  const kernel32 = dlopen("kernel32.dll", {
    CreateProcessW: {
      args: [
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.i32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
  });
  try {
    // A command line that CreateProcessW may write to, as it says, in UTF-16 with its end.
    const line = Buffer.from(`${command.map((arg) => `"${arg}"`).join(" ")}\0`, "utf16le");
    // STARTUPINFOW, of 104 bytes on 64-bit Windows, with only its size set.
    const startup = new Uint8Array(104);
    new DataView(startup.buffer).setUint32(0, startup.length, true);
    // PROCESS_INFORMATION: the process's handle and its thread's, then their ids.
    const info = new Uint8Array(24);
    const CREATE_BREAKAWAY_FROM_JOB = 0x0100_0000;
    const CREATE_NO_WINDOW = 0x0800_0000;
    const flags = CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW;
    const { symbols } = kernel32;
    if (symbols.CreateProcessW(null, line, null, null, 0, flags, null, null, startup, info) === 0) {
      throw new Error(`CreateProcessW failed with error ${symbols.GetLastError()}`);
    }
    const view = new DataView(info.buffer);
    symbols.CloseHandle(view.getBigUint64(0, true));
    symbols.CloseHandle(view.getBigUint64(8, true));
  } finally {
    kernel32.close();
  }
}

/** The id that a Bun process wrote, or an error that says what it wrote instead. */
function idOf(line: string | undefined, way: Way): number {
  if (line !== undefined && /^\d+$/.test(line)) return Number(line);
  throw new Error(
    line === undefined
      ? `the process that ${way} started said nothing within ${READY_MS} ms`
      : `the process that ${way} started said ${JSON.stringify(line)}, not its id`,
  );
}

/**
 * The first line of a process's standard output, or what came before its end when it wrote no
 * whole line; `undefined` when nothing came within 10 s.
 */
async function firstLine(
  stream: ReadableStream<Uint8Array> | Readable | null,
): Promise<string | undefined> {
  if (stream === null) return "";
  let text = "";
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    if (stream instanceof ReadableStream) void stream.cancel().catch(() => undefined);
    else stream.destroy();
  }, READY_MS);
  try {
    if (stream instanceof ReadableStream) {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        text += decoder.decode(chunk, { stream: true });
        if (text.includes("\n")) break;
      }
    } else {
      stream.setEncoding("utf8");
      for await (const chunk of stream) {
        text += chunk as string;
        if (text.includes("\n")) break;
      }
    }
  } catch {
    // The stream ended in a failure, as the timeout ends it: what came before it is the answer.
  } finally {
    clearTimeout(timer);
  }
  if (late && !text.includes("\n")) return undefined;
  return (text.split("\n")[0] ?? "").replace(/\r$/, "").trim();
}

/** What a test can tell about a process. */
export type ProcessState = "running" | "zombie" | "gone";

/**
 * Whether `process.kill(pid, 0)` finds the process, a zombie included: only `ESRCH` says that it
 * is gone.
 */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}

/** Runs an external tool to its end, at most 30 s, and gives its standard output, or `""`. */
function tool(command: string[]): string {
  try {
    const out = Bun.spawnSync(command, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: TOOL_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    return out.stdout.toString();
  } catch {
    // Not installed: the caller reads "" as no answer.
    return "";
  }
}

/**
 * The state of a process: on Linux from `/proc/<pid>/stat`, where a stopped process counts as one
 * that runs; on macOS from `process.kill(pid, 0)`, then `ps -o stat=`, which tells a zombie; and
 * on Windows from `process.kill(pid, 0)`.
 */
export function processState(pid: number): ProcessState {
  return processStates([pid]).get(pid) ?? "gone";
}

/** The states of several processes, as {@link processState} tells each, with one `ps` on macOS. */
export function processStates(pids: readonly number[]): Map<number, ProcessState> {
  const states = new Map<number, ProcessState>();
  const alive: number[] = [];
  for (const pid of pids) {
    // 0 and negative ids name process groups, not a process.
    if (pid > 0 && exists(pid)) alive.push(pid);
    else states.set(pid, "gone");
  }
  if (LINUX) {
    for (const pid of alive) {
      let stat: string;
      try {
        stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      } catch {
        states.set(pid, "gone");
        continue;
      }
      const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
      states.set(pid, state === "Z" ? "zombie" : state === "X" ? "gone" : "running");
    }
    return states;
  }
  if (!MACOS || alive.length === 0) {
    for (const pid of alive) states.set(pid, "running");
    return states;
  }
  const listed = new Map<number, string>();
  for (const line of tool(["ps", "-o", "pid=", "-o", "stat=", "-p", alive.join(",")]).split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (match !== null) listed.set(Number(match[1]), match[2] ?? "");
  }
  for (const pid of alive) {
    const stat = listed.get(pid);
    // Not listed: gone since the first look, or ps failed, which a second look tells apart.
    if (stat === undefined) states.set(pid, exists(pid) ? "running" : "gone");
    else states.set(pid, stat.startsWith("Z") ? "zombie" : "running");
  }
  return states;
}

/** The process group and the session of a process, on Linux and macOS. */
export interface Group {
  pgid: number;
  /** The id of the process's parent. */
  ppid: number;
  /** Whether it leads its session: its id is the session's on Linux, its state has `s` on macOS. */
  sessionLeader: boolean;
}

/**
 * The groups and sessions of processes, a zombie's included: on Linux from `/proc/<pid>/stat`, and
 * on macOS from one run of `ps`. A process that is gone isn't in the map, and neither is any on
 * Windows, which has no process groups.
 */
export function groupsOf(pids: readonly number[]): Map<number, Group> {
  const groups = new Map<number, Group>();
  const wanted = pids.filter((pid) => pid > 0);
  if (wanted.length === 0 || WINDOWS) return groups;
  if (LINUX) {
    for (const pid of wanted) {
      let stat: string;
      try {
        stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      } catch {
        // Gone: not in the map.
        continue;
      }
      // After the command's name: the state, the parent, the group, and the session.
      const [, ppid, pgid, sid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      groups.set(pid, {
        pgid: Number(pgid),
        ppid: Number(ppid),
        sessionLeader: Number(sid) === pid,
      });
    }
    return groups;
  }
  // One -o for each field, as BSD's ps takes the rest of an argument after `=` for a header.
  const out = tool([
    "ps",
    "-o",
    "pid=",
    "-o",
    "ppid=",
    "-o",
    "pgid=",
    "-o",
    "stat=",
    "-p",
    wanted.join(","),
  ]);
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    if (match === null) continue;
    groups.set(Number(match[1]), {
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      sessionLeader: (match[4] ?? "").includes("s"),
    });
  }
  return groups;
}

/**
 * Checks `check` every `every` ms, and gives the time it took to hold, or `null` after `ms`.
 */
export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  ms: number,
  every = 20,
): Promise<number | null> {
  const start = performance.now();
  for (;;) {
    if (await check()) return performance.now() - start;
    if (performance.now() - start >= ms) return null;
    await Bun.sleep(every);
  }
}

/**
 * The command lines of the processes that still exist, by their ids: on Linux from
 * `/proc/<pid>/cmdline`, on macOS from one run of `ps`, and on Windows from one query of
 * PowerShell. A process whose command line can't be read isn't in the map.
 */
function commandLines(pids: readonly number[]): Map<number, string> {
  const lines = new Map<number, string>();
  if (pids.length === 0) return lines;
  if (LINUX) {
    for (const pid of pids) {
      try {
        const line = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
        if (line !== "") lines.set(pid, line);
      } catch {
        // Gone since it was found.
      }
    }
    return lines;
  }
  const out = MACOS
    ? tool(["ps", "-o", "pid=", "-o", "args=", "-p", pids.join(",")])
    : tool([
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(
          `Get-CimInstance Win32_Process -Filter '${pids.map((pid) => `ProcessId=${pid}`).join(" OR ")}' | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`,
          "utf16le",
        ).toString("base64"),
      ]);
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+) (.*)$/.exec(line.replace(/\r$/, ""));
    if (match !== null && match[2] !== undefined && match[2].trim() !== "") {
      lines.set(Number(match[1]), match[2].trim());
    }
  }
  return lines;
}

/** A path or a command line as Windows compares paths, without a leading quote. */
function normalize(text: string): string {
  return (WINDOWS ? text.replaceAll("\\", "/").toLowerCase() : text).replace(/^"/, "");
}

/**
 * Whether a command line is the one that `command` started: the same arguments after the program,
 * and a program of the same name, with or without its directory, quotes, or `.exe`.
 */
function sameCommand(line: string, command: readonly string[]): boolean {
  const [program = "", ...args] = command.map(normalize);
  const text = normalize(line).trim();
  const unquoted = text.replaceAll('"', "");
  const tail = args.join(" ");
  const rest = [text, unquoted].find((candidate) => candidate.endsWith(tail));
  if (rest === undefined) return false;
  const head = rest
    .slice(0, rest.length - tail.length)
    .trim()
    .replace(/"$/, "");
  const name = (path: string) => (path.split("/").pop() ?? "").replace(/\.exe$/, "");
  return name(head) === name(program);
}

/** The processes that a test started, by their ids, with the command that started each. */
export type Owned = Map<number, readonly string[]>;

/** Records the processes that a way started, and the program of a shell, in `owned`. */
export function own(owned: Owned, started: readonly Started[]): void {
  for (const one of started) {
    owned.set(one.pid, one.command);
    if (one.program !== undefined) owned.set(one.program.pid, one.program.command);
  }
}

/**
 * Ends each process of `owned` that still runs and whose command line is the one that started it,
 * at once: SIGKILL, or on Windows `TerminateProcess`. An id whose process has ended may name
 * another process by now, which this leaves alone. It forgets every process of `owned`.
 */
export function endOwned(owned: Owned): void {
  const states = processStates([...owned.keys()]);
  const running = [...owned.keys()].filter((pid) => states.get(pid) === "running");
  const lines = commandLines(running);
  for (const pid of running) {
    const line = lines.get(pid);
    const command = owned.get(pid);
    if (line === undefined || command === undefined || !sameCommand(line, command)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It ended in between.
    }
  }
  owned.clear();
}
