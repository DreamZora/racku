/**
 * Tests of the process groups of chassis children, `src/chassis/group.ts`: a process leads a group
 * of its own when it starts detached; the kill of a group ends its processes, and the wait returns
 * once they have ended, passing over a zombie and a process that left the group; the kill and the
 * wait of a group of zombies; the system's answers to a kill; and the ids that a kill refuses
 * before it sends any signal. On Windows, which has no process groups, the helpers have nothing to
 * do.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261210_142909-chassis-processes.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  groupRuns,
  killGroup,
  leadsOwnGroup,
  nextPause,
  ownGroup,
  psRuns,
  statRuns,
  waitGroup,
} from "../src/chassis/group.ts";

const WINDOWS = process.platform === "win32";
const LINUX = process.platform === "linux";
const CHILD = join(import.meta.dir, "fixtures", "group-child.ts");

/** The processes that a test started, which it ends if they still run. */
const started: number[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ended already, as the test expects of most.
    }
  }
});

/** Starts `group-child.ts` with `mode`, and returns it with the first line that it prints. */
async function child(
  mode: string,
  detached: boolean,
): Promise<{ proc: Bun.Subprocess<"ignore", "pipe", "inherit">; line: string }> {
  const proc = Bun.spawn([process.execPath, CHILD, mode], {
    stdio: ["ignore", "pipe", "inherit"],
    detached,
  });
  started.push(proc.pid);
  return { proc, line: await firstLine(proc.stdout) };
}

/** The first line of a stream, or what it held when it ended without one. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.includes("\n")) break;
  }
  reader.releaseLock();
  return text.split("\n")[0]?.trim() ?? "";
}

/** A process's state, `Z` for a zombie, or `gone`, and its group, from the system's own view. */
function look(pid: number): { state: string; pgid: number | undefined } {
  if (LINUX) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return { state: fields[0] ?? "gone", pgid: Number(fields[2]) };
    } catch {
      return { state: "gone", pgid: undefined };
    }
  }
  const ps = Bun.spawnSync(["ps", "-o", "stat=", "-o", "pgid=", "-p", String(pid)]);
  const [state, pgid] = ps.stdout.toString().trim().split(/\s+/);
  return state === undefined || state === ""
    ? { state: "gone", pgid: undefined }
    : { state: state.charAt(0), pgid: Number(pgid) };
}

/** Whether a process runs: it is there, and isn't a zombie. */
function runs(pid: number): boolean {
  const { state } = look(pid);
  return state !== "gone" && state !== "Z" && state !== "X";
}

/** Polls `check` every 10 ms until it holds, at most `ms`. */
async function until(check: () => boolean, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await Bun.sleep(10);
  }
  return true;
}

describe.skipIf(WINDOWS)("on Linux and macOS", () => {
  test("a process leads a group of its own when it starts detached, and not when it doesn't", async () => {
    expect((await child("leads", true)).line).toBe("true");
    expect((await child("leads", false)).line).toBe("false");
  });

  test("the kill of a child's group ends a process that the child started, and the wait returns once it has ended", async () => {
    const { proc, line } = await child("sleep", true);
    const sleeper = Number(line);
    started.push(sleeper);
    expect(look(sleeper).pgid).toBe(proc.pid);
    expect(await groupRuns(proc.pid)).toBe(true);
    expect(killGroup(proc.pid)).toBe("killed");
    expect(await waitGroup(proc.pid, AbortSignal.timeout(10_000))).toBe(true);
    expect(runs(sleeper)).toBe(false);
    expect(runs(proc.pid)).toBe(false);
    await proc.exited;
  });

  test("the wait doesn't wait for a process that left the group", async () => {
    const { proc, line } = await child("sleep-detached", true);
    const sleeper = Number(line);
    started.push(sleeper);
    expect(await until(() => look(sleeper).pgid === sleeper)).toBe(true);
    expect(killGroup(proc.pid)).toBe("killed");
    expect(await waitGroup(proc.pid, AbortSignal.timeout(10_000))).toBe(true);
    expect(runs(sleeper)).toBe(true);
    await proc.exited;
  });

  test("a kill of an id that leads no group finds no process", async () => {
    const { proc, line } = await child("sleep", false);
    started.push(Number(line));
    expect(look(proc.pid).pgid).not.toBe(proc.pid);
    expect(killGroup(proc.pid)).toBe("gone");
    expect(runs(proc.pid)).toBe(true);
  });

  test("the wait ends with false when its signal aborts", async () => {
    const { proc, line } = await child("sleep", true);
    started.push(Number(line));
    expect(await waitGroup(proc.pid, AbortSignal.abort())).toBe(false);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const waited = Date.now();
    expect(await waitGroup(proc.pid, controller.signal)).toBe(false);
    expect(Date.now() - waited).toBeLessThan(2000);
    expect(killGroup(proc.pid)).toBe("killed");
    await proc.exited;
  });

  // The wait's pauses are recorded and cut short, and its clock moves by each of them, so that the
  // wait runs through 22 s of pauses in a moment; a pause of 10 s or more is the run of ps that
  // looks at a group on macOS, which keeps its own timer.
  test("the wait takes its pauses from nextPause(), by the time that it has waited", async () => {
    const { proc, line } = await child("sleep", true);
    started.push(Number(line));
    const controller = new AbortController();
    const pauses: number[] = [];
    let clock = 0;
    const realSetTimeout = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      if (ms === undefined || ms >= 10_000) return realSetTimeout(run, ms);
      pauses.push(ms);
      clock += ms;
      if (clock >= 22_000) controller.abort();
      return realSetTimeout(run, 0);
    }) as typeof setTimeout);
    const now = spyOn(performance, "now").mockImplementation(() => clock);
    try {
      expect(await waitGroup(proc.pid, controller.signal)).toBe(false);
    } finally {
      timers.mockRestore();
      now.mockRestore();
    }
    const expected = [2];
    for (let waited = 2; waited < 22_000; ) {
      const next = nextPause(expected.at(-1) as number, waited);
      expected.push(next);
      waited += next;
    }
    expect(pauses).toEqual(expected);
    expect(pauses.at(-1)).toBe(2_000);
    expect(killGroup(proc.pid)).toBe("killed");
    await proc.exited;
  });

  test("the calling process's group is the one that ps names", () => {
    const ps = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)]);
    expect(ownGroup()).toBe(Number(ps.stdout.toString().trim()));
    expect(ownGroup()).toBe(ownGroup());
  });

  // Bash with job control runs its background job in a group of its own, which its parent, a
  // `sleep` that took the shell's place, doesn't reap once the job has ended: the state of the
  // group of a child whose bridge ended too soon.
  test("the kill and the wait pass over a group whose processes have ended and that nothing has reaped", async () => {
    const shell = Bun.spawn(["bash", "-c", "set -m; sleep 0.1 & echo $!; exec sleep 30"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    started.push(shell.pid);
    const zombie = Number(await firstLine(shell.stdout));
    expect(await until(() => look(zombie).state === "Z")).toBe(true);
    expect(look(zombie).pgid).toBe(zombie);
    // The zombie keeps its group, which a signal finds: Linux takes the signal of a zombie for
    // done, and macOS refuses a signal to a group of zombies with EPERM, by XNU's killpg1().
    expect(codeOf(() => process.kill(-zombie, 0))).toBe(LINUX ? undefined : "EPERM");
    expect(killGroup(zombie)).toBe(LINUX ? "killed" : "denied");
    expect(await groupRuns(zombie)).toBe(false);
    expect(await waitGroup(zombie, AbortSignal.timeout(10_000))).toBe(true);
  });
});

/** The code of what `run` throws, or `undefined` when it throws nothing. */
function codeOf(run: () => void): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: unknown }).code;
  }
}

/** An error as `process.kill()` throws it, with the system's code. */
function systemError(code: string): Error {
  return Object.assign(new Error(`kill ${code}`), { code });
}

describe("the kill's checks, and the lists that tell what runs", () => {
  // A kill that the check failed to refuse would reach every process of the user's, or the test
  // runner's own group, so no kill is sent here: process.kill() only records its calls.
  test("refuses an id that can't name a child's group, and its own, before it sends a signal", () => {
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw new Error("process.kill() was called");
    });
    try {
      for (const pgid of [0, 1, -1, -7, 1.5, Number.NaN, Number.POSITIVE_INFINITY, process.pid]) {
        expect(killGroup(pgid)).toBe("refused");
      }
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  test.skipIf(WINDOWS)("takes the system's answers to the kill of a group", () => {
    // An id above 1 that isn't the test runner's own, which killGroup() would refuse.
    const pgid = process.pid === 4321 ? 4322 : 4321;
    const kill = spyOn(process, "kill").mockImplementation(() => true);
    try {
      expect(killGroup(pgid)).toBe("killed");
      expect(kill).toHaveBeenCalledWith(-pgid, "SIGKILL");
      kill.mockImplementation(() => {
        throw systemError("ESRCH");
      });
      expect(killGroup(pgid)).toBe("gone");
      // macOS's answer for a group whose processes have all ended and that nothing has reaped.
      kill.mockImplementation(() => {
        throw systemError("EPERM");
      });
      expect(killGroup(pgid)).toBe("denied");
      kill.mockImplementation(() => {
        throw systemError("EINVAL");
      });
      expect(() => killGroup(pgid)).toThrow("kill EINVAL");
      expect(kill).toHaveBeenCalledTimes(4);
    } finally {
      kill.mockRestore();
    }
  });

  test("an id that can't name a child's group is no group to look at or wait for, on every system", async () => {
    for (const pgid of [0, 1, -1, -process.pid, 1.5, Number.NaN]) {
      await expect(groupRuns(pgid)).rejects.toThrow(RangeError);
      await expect(waitGroup(pgid)).rejects.toThrow(RangeError);
      await expect(waitGroup(pgid, AbortSignal.abort())).rejects.toThrow(RangeError);
    }
  });

  test("a /proc stat line counts a process of the group that isn't a zombie or dead", () => {
    const line = (state: string, pgrp: number) =>
      `4321 (sleep (x) y) ${state} 4300 ${pgrp} ${pgrp} 0 -1 4194560 120 0 0 0 0`;
    expect(statRuns(line("S", 4300), 4300)).toBe(true);
    expect(statRuns(line("R", 4300), 4300)).toBe(true);
    expect(statRuns(line("T", 4300), 4300)).toBe(true);
    expect(statRuns(line("D", 4300), 4300)).toBe(true);
    expect(statRuns(line("Z", 4300), 4300)).toBe(false);
    expect(statRuns(line("X", 4300), 4300)).toBe(false);
    expect(statRuns(line("S", 4301), 4300)).toBe(false);
    expect(statRuns("", 4300)).toBe(false);
    expect(statRuns("4321 no parentheses", 4300)).toBe(false);
  });

  // A group whose process outlives its instance's end, as one in uninterruptible sleep can for
  // hours, costs a look every 2 s, where a look every 100 ms took a sixth of a core on a
  // workstation of 1 200 processes.
  test("the wait's pauses double from 2 ms to 100 ms, and grow from 1 s of waiting on to a tenth of the time waited, 2 s at most", () => {
    const pauses: number[] = [];
    for (let pause = 2, waited = 0; pauses.length < 7; waited += pause) {
      pause = nextPause(pause, waited);
      pauses.push(pause);
    }
    expect(pauses).toEqual([4, 8, 16, 32, 64, 100, 100]);
    expect(nextPause(100, 999)).toBe(100);
    expect(nextPause(100, 5_000)).toBe(500);
    expect(nextPause(500, 12_345)).toBe(1_234);
    expect(nextPause(1_234, 20_000)).toBe(2_000);
    expect(nextPause(2_000, 3_600_000)).toBe(2_000);
  });

  test("the list of ps counts a process of the group whose state isn't a zombie's", () => {
    const output = ["  101   100 Ss", "  102   100 Z+", "  103   200 S", "garbage", ""].join("\n");
    expect(psRuns(output, 100)).toBe(true);
    expect(psRuns(output, 200)).toBe(true);
    expect(psRuns("  102   100 Z\n  104   100 Z+\n", 100)).toBe(false);
    expect(psRuns(output, 300)).toBe(false);
    expect(psRuns("", 100)).toBe(false);
  });
});

test.skipIf(!WINDOWS)(
  "on Windows, which has no process groups, there is nothing to kill or wait for",
  async () => {
    expect(leadsOwnGroup()).toBe(false);
    expect(ownGroup()).toBeUndefined();
    expect(killGroup(4321)).toBe("refused");
    expect(await groupRuns(4321)).toBe(false);
    expect(await waitGroup(4321)).toBe(true);
  },
);
