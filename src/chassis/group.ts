/**
 * The process groups of chassis children, on Linux and macOS: whether a process leads a group of
 * its own, the process group of the calling process, the kill of a child's group, and the wait
 * until no process of a group runs, which passes over the processes that have ended and that
 * nothing has reaped. Windows has no process groups: there, a child's own end and the job objects
 * end the rest, and the rack doesn't wait for them.
 *
 * The bridge starts its child detached, so that the child leads a process group and a session of
 * its own, and the child's id is the group's. A process that the device starts without `detached`
 * stays in that group, and one that it starts detached, or that moves itself to a group or a
 * session of its own, leaves it.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261210_142909-chassis-processes.md#when-a-bridge-ends-without-ending-its-child
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 */
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";

const WINDOWS = process.platform === "win32";
const LINUX = process.platform === "linux";

/** The first pause of {@link waitGroup} between two looks at a group, in ms. */
const FIRST_PAUSE_MS = 2;
/** The pause that the pauses of {@link waitGroup} double up to, in ms. */
const LAST_PAUSE_MS = 100;
/** The longest pause of {@link waitGroup}, which it reaches once it has waited 20 s, in ms. */
const SLOWEST_PAUSE_MS = 2_000;
/** The longest that a run of `ps` may take, after which it is killed, in ms. */
const PS_MS = 10_000;

/**
 * Whether the calling process leads a process group of its own: whether a group with the
 * process's id exists, which only the process itself makes, as a child that starts detached does.
 * A host that doesn't lead its group exits at its start: when its channel closes, its kill of its
 * own group would end nothing that its device started. Always `false` on Windows, which has no
 * process groups.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 */
export function leadsOwnGroup(): boolean {
  if (WINDOWS) return false;
  try {
    process.kill(-process.pid, 0);
    return true;
  } catch {
    // ESRCH: no group has the process's id.
    return false;
  }
}

/** The calling process's group, once read; `null` when it couldn't be read. */
let own: number | null | undefined;

/**
 * The process group of the calling process, which the main thread spares when it kills the group
 * of a bridge's child: on Linux from `/proc/self/stat`, and on macOS from one run of `ps`, the
 * first time that a thread asks. `undefined` on Windows, or when it can't be read.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 */
export function ownGroup(): number | undefined {
  if (WINDOWS) return undefined;
  if (own === undefined) own = readOwnGroup() ?? null;
  return own ?? undefined;
}

function readOwnGroup(): number | undefined {
  if (LINUX) {
    try {
      return statOf(readFileSync("/proc/self/stat", "utf8"))?.pgrp;
    } catch {
      // No /proc mounted: the group is unknown.
      return undefined;
    }
  }
  try {
    const ps = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: PS_MS,
    });
    const pgid = Number(ps.stdout.toString().trim());
    return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : undefined;
  } catch {
    // No ps to run: the group is unknown.
    return undefined;
  }
}

/**
 * What {@link killGroup} did: sent the kill; found no process of the group; found the group, but
 * no process of it that the system let it signal; or refused the id.
 */
export type GroupKill = "killed" | "gone" | "denied" | "refused";

/**
 * Kills every process of a process group with SIGKILL, once, at once. The caller knows that the
 * id names the group of a child that it started, as the bridge knows of its child: the child leads
 * the group until it is reaped, and the group's id names it while any process of it is left. The
 * main thread, which acts on the id that a bridge reported, also spares {@link ownGroup}. The
 * caller then waits for the group with {@link waitGroup}, whatever the kill did, but for a refused
 * id.
 *
 * @param pgid The group's id: the child's process id.
 * @returns `killed` once the kill is sent; `gone` when no process of the group is left; `denied`
 *   when the system refuses the kill with `EPERM`, having found the group and signalled none of its
 *   processes: macOS answers so for a group whose processes have all ended and that nothing has
 *   reaped, such as the group of a child whose bridge ended too soon, which Linux signals instead,
 *   and both systems for a group whose processes the caller may not signal; `refused` for an id
 *   that isn't a safe integer above 1, or is the calling process's own, and on Windows, which has
 *   no process groups.
 * @throws Error when the system refuses the kill for another reason.
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 */
export function killGroup(pgid: number): GroupKill {
  if (WINDOWS || !isGroupId(pgid) || pgid === process.pid) return "refused";
  try {
    process.kill(-pgid, "SIGKILL");
    return "killed";
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ESRCH") return "gone";
    // XNU's killpg1() passes over the zombies of a group, and refuses a kill that signalled no
    // process with EPERM, though POSIX takes the signal of a zombie for done.
    if (code === "EPERM") return "denied";
    throw error;
  }
}

/**
 * Whether a process of the group still runs: one that hasn't ended. A process that has ended and
 * that nothing has reaped, a zombie, doesn't count, as it holds only its id. When a signal 0 to
 * the group finds a process of it, it reads every process's `/proc/<pid>/stat` on Linux, which
 * takes a few milliseconds for a thousand processes, without blocking its thread, and on macOS
 * the list of `ps`, which takes tens of milliseconds and at most {@link PS_MS}. A list that can't
 * be read counts as a process that runs. Always `false` on Windows, which has no process groups.
 *
 * @param pgid The group's id, a safe integer above 1.
 * @throws RangeError for any other id, which would name the caller's group or every process, on
 *   every system.
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 */
export async function groupRuns(pgid: number): Promise<boolean> {
  if (!isGroupId(pgid)) throw new RangeError(`${pgid} isn't the id of a child's process group`);
  if (WINDOWS) return false;
  // At once when no process of the group is left, zombies included.
  try {
    process.kill(-pgid, 0);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ESRCH") return false;
    // EPERM: a process of the group is there, which the list below tells about. macOS answers so
    // for a group that holds zombies only.
  }
  return LINUX ? await procRuns(pgid) : await psListRuns(pgid);
}

/**
 * Waits until no process of the group runs, as {@link groupRuns} tells, looking at once and then
 * after the pauses of {@link nextPause}. It sets no bound of its own: the rack's end of the
 * instance waits for it within `hookTimeout`, and takes the instance for stuck after that, while
 * the wait goes on until the group's last process has ended, which a process in uninterruptible
 * sleep can put off for hours. Resolves at once on Windows.
 *
 * @param pgid The group's id, a safe integer above 1.
 * @param signal Ends the wait.
 * @returns `true` once no process of the group runs, `false` when `signal` aborted first.
 * @throws RangeError for an id that isn't a safe integer above 1, on every system, before it looks
 *   at `signal`.
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 */
export async function waitGroup(pgid: number, signal?: AbortSignal): Promise<boolean> {
  if (!isGroupId(pgid)) throw new RangeError(`${pgid} isn't the id of a child's process group`);
  const started = performance.now();
  let pause = FIRST_PAUSE_MS;
  for (;;) {
    if (signal?.aborted === true) return false;
    if (!(await groupRuns(pgid))) return true;
    if (!(await sleep(pause, signal))) return false;
    pause = nextPause(pause, performance.now() - started);
  }
}

/**
 * The pause of {@link waitGroup} before its next look at a group: twice the last one, from 2 ms
 * up to 100 ms, and from 1 s of waiting on, a tenth of the time that it has waited, up to 2 s. So
 * the wait notices the end of a group within 100 ms of it, or a tenth of the time that it waited,
 * while a group that outlives its instance's end costs a look every 2 s: each look reads every
 * process's `/proc/<pid>/stat` on Linux, which took 17 ms of processor time for 1 200 processes on
 * a workstation, and runs `ps` on macOS.
 *
 * @param last The last pause, in ms.
 * @param waited The time since the wait began, in ms.
 * @returns The next pause, in ms.
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 */
export function nextPause(last: number, waited: number): number {
  const doubled = Math.min(last * 2, LAST_PAUSE_MS);
  return Math.min(Math.max(doubled, Math.floor(waited / 10)), SLOWEST_PAUSE_MS);
}

/** Waits `ms`: `true` after it, `false` as soon as `signal` aborts. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Whether `pgid` can name a child's process group: not 0 or below, nor 1, init's. */
function isGroupId(pgid: number): boolean {
  return Number.isSafeInteger(pgid) && pgid > 1;
}

/** How many `/proc/<pid>/stat` files {@link procRuns} reads at once. */
const PROC_BATCH = 32;

/**
 * Whether a process of the group runs, by the `/proc/<pid>/stat` of every process, on Linux. It
 * reads them in batches, without blocking its thread, so that the main thread's wait for the group
 * of a bridge that ended too soon holds up nothing else.
 */
async function procRuns(pgid: number): Promise<boolean> {
  let entries: string[];
  try {
    entries = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry));
  } catch {
    // No /proc to read: the group may run, as the signal found.
    return true;
  }
  for (let start = 0; start < entries.length; start += PROC_BATCH) {
    const batch = entries.slice(start, start + PROC_BATCH);
    // A file that can't be read is of a process that ended, and was reaped, since the directory
    // was read: "" names no process.
    const stats = await Promise.all(
      batch.map((entry) => readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")),
    );
    if (stats.some((stat) => statRuns(stat, pgid))) return true;
  }
  return false;
}

/** Whether a process of the group runs, by one run of `ps`, on macOS. */
async function psListRuns(pgid: number): Promise<boolean> {
  let ps: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    // One -o for each field: BSD's ps takes the rest of an argument after `=` for the header.
    ps = Bun.spawn(["ps", "-A", "-o", "pid=", "-o", "pgid=", "-o", "stat="], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    // No ps to run: the group may run, as the signal found.
    return true;
  }
  const timer = setTimeout(() => ps.kill("SIGKILL"), PS_MS);
  try {
    const output = await new Response(ps.stdout).text();
    return (await ps.exited) !== 0 || psRuns(output, pgid);
  } finally {
    clearTimeout(timer);
  }
}

/** A process's state and group, from its `/proc/<pid>/stat`. */
function statOf(stat: string): { state: string; pgrp: number } | undefined {
  // The command's name, in parentheses, can hold spaces and parentheses itself.
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const [state, , pgrp] = stat.slice(close + 2).split(" ", 3);
  const group = Number(pgrp);
  if (state === undefined || !Number.isSafeInteger(group)) return undefined;
  return { state, pgrp: group };
}

/**
 * Whether the process of a `/proc/<pid>/stat` line, on Linux, is of the group and runs: not a
 * zombie, `Z`, nor dead, `X`.
 */
export function statRuns(stat: string, pgid: number): boolean {
  const member = statOf(stat);
  return (
    member !== undefined && member.pgrp === pgid && member.state !== "Z" && member.state !== "X"
  );
}

/**
 * Whether the output of `ps -A -o pid= -o pgid= -o stat=`, on macOS, lists a process of the group
 * that runs: one whose state doesn't start with `Z`, a zombie's.
 */
export function psRuns(output: string, pgid: number): boolean {
  for (const line of output.split("\n")) {
    const match = /^\s*\d+\s+(\d+)\s+(\S+)/.exec(line);
    if (match !== null && Number(match[1]) === pgid && !(match[2] ?? "Z").startsWith("Z"))
      return true;
  }
  return false;
}
