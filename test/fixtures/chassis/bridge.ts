/**
 * A chassis bridge for the tests, which the bridge seam of `src/chassis/entries.ts` starts in
 * place of racku's: it runs racku's bridge, `src/chassis/bridge.ts`, and adds the fault that a
 * variable of its environment names, each with the path of a file, which racku's own bridge never
 * makes:
 * - `RACKU_TEST_HOLD_ENDED`: it holds back the bridge's report that no process of its child's
 *   group runs, while the file exists, as a bridge that doesn't end would, so that the instance is
 *   stuck until the test removes the file;
 * - `RACKU_TEST_HOLD_END`: it holds back the rack's request to end the child, while the file
 *   exists, as a bridge that doesn't end would, so that the child still runs past `hookTimeout`;
 * - `RACKU_TEST_BRIDGE_EXIT`: once the file exists, it removes the file, and its Worker ends at
 *   once, with code 7, before the bridge reported its child's exit, as a bridge that ends too soon
 *   by a defect of racku's would;
 * - `RACKU_TEST_BRIDGE_EXIT_REPORTED`: once the file exists, it removes the file and kills its
 *   child's process alone, as a crash of the child would end it, and its Worker ends with code 7
 *   right after the bridge reported the child's exit, before the bridge reported that no process
 *   of the child's group runs. On Linux and macOS, the bridge's kill of the child's group doesn't
 *   reach the group's other processes then, as a process that a kill doesn't end at once, such as
 *   one in uninterruptible sleep, would run on, so that the group outlives the bridge;
 * - `RACKU_TEST_KILL_CHILD_ALONE`, set to anything, without a file: on Linux and macOS, the
 *   bridge's kill of its child's process group ends the child alone, so that the group's other
 *   processes run on, as one that a kill doesn't end at once, such as one in uninterruptible sleep,
 *   would; the bridge then waits for them, as for any process of its group, until the test ends
 *   them;
 * - `RACKU_TEST_EARLY_EXIT`, set to an exit code, without a file: its `Bun.spawn()` calls the
 *   bridge's `onExit` with that code before it returns, as Bun's types say that it may, while the
 *   child still runs, which racku's bridge then ends; the child's own exit, later, goes nowhere;
 * - `RACKU_TEST_LATE_EXIT`, set to anything, without a file: its `Bun.spawn()` passes Bun's report
 *   of the child's exit on to the bridge's `onExit` from a timer of 20 ms, once Bun has closed its
 *   handle to the child, as a release of Bun that closed it before `onExit` would, so that on
 *   Windows the bridge's read of the child's whole exit code fails, or finds another process;
 * - `RACKU_TEST_OTHER_CODE`, set to an exit code, without a file: its `Bun.spawn()` passes Bun's
 *   report of the child's exit on to the bridge's `onExit` in the same task, while Bun still holds
 *   its handle to the child, with that code in place of the code that Bun reports, as a release of
 *   Bun whose code agrees with neither the code that Windows gives nor its low byte would.
 *
 * The bridges of a rack's later instances find no file once one of them has removed it, and add no
 * fault. Without any of the variables, it adds none. `RACKU_TEST_KILL_CHILD_ALONE`,
 * `RACKU_TEST_EARLY_EXIT`, and the kill that goes nowhere in `RACKU_TEST_BRIDGE_EXIT_REPORTED` are
 * among the faults that the decision on the tests' faults adds to the details decision's list, and
 * `RACKU_TEST_LATE_EXIT` and `RACKU_TEST_OTHER_CODE` among those that the decision on chassis
 * children on Windows adds to it.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
 * @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#where-it-comes-first
 */
import "../../../src/chassis/bridge.ts";
import { existsSync, unlinkSync } from "node:fs";

const WINDOWS = process.platform === "win32";

const holdEnded = process.env.RACKU_TEST_HOLD_ENDED;
const holdEnd = process.env.RACKU_TEST_HOLD_END;
const exitAtOnce = process.env.RACKU_TEST_BRIDGE_EXIT;
const exitReported = process.env.RACKU_TEST_BRIDGE_EXIT_REPORTED;
const killChildAlone = process.env.RACKU_TEST_KILL_CHILD_ALONE;
const earlyExit = process.env.RACKU_TEST_EARLY_EXIT;
const lateExit = process.env.RACKU_TEST_LATE_EXIT;
const otherCode = process.env.RACKU_TEST_OTHER_CODE;

const post = MessagePort.prototype.postMessage;
const listen = MessagePort.prototype.addEventListener;
const kill = process.kill.bind(process);

if (killChildAlone !== undefined && !WINDOWS) {
  // The kill of the group, -id, reaches the process of that id alone; the bridge's looks at the
  // group, with signal 0, stay as they are.
  process.kill = ((target: number, signal?: string | number) =>
    kill(target < 0 && signal === "SIGKILL" ? -target : target, signal)) as typeof process.kill;
}

type Exit = (child: Bun.Subprocess, code: number | null, signal: number | null) => void;
type Spawn = (cmd: string[], options: { onExit?: Exit }) => Bun.Subprocess;

if (earlyExit !== undefined) {
  const spawn = Bun.spawn.bind(Bun) as unknown as Spawn;
  // The exit comes while `Bun.spawn()` hasn't returned to racku's bridge, which keeps the child
  // only once it has; the child's own exit, which Bun would report later, is left out.
  (Bun as unknown as { spawn: Spawn }).spawn = (cmd, options) => {
    const child = spawn(cmd, { ...options, onExit: undefined });
    options.onExit?.(child, Number(earlyExit), null);
    return child;
  };
}

/** Has racku's bridge get Bun's report of its child's exit through `pass`, in place of Bun's. */
function passExit(
  pass: (onExit: Exit, child: Bun.Subprocess, code: number | null, signal: number | null) => void,
): void {
  const spawn = Bun.spawn.bind(Bun) as unknown as Spawn;
  (Bun as unknown as { spawn: Spawn }).spawn = (cmd, options) =>
    spawn(cmd, {
      ...options,
      onExit: (child, code, signal) => {
        if (options.onExit !== undefined) pass(options.onExit, child, code, signal);
      },
    });
}

if (lateExit !== undefined) {
  // Bun closes its handle to the child once its onExit has returned, before a timer runs.
  passExit((onExit, child, code, signal) => {
    setTimeout(() => onExit(child, code, signal), 20);
  });
}

if (otherCode !== undefined) {
  passExit((onExit, child, code, signal) =>
    onExit(child, signal === null && code !== null ? Number(otherCode) : code, signal),
  );
}

/** The child's process id, from the bridge's report that it started the child. */
let pid: number | undefined;
/** The Worker ends once the bridge has reported its child's exit. */
let endAfterReport = false;

/** A notice of the bridge's own kind, `kind`, as racku's bridge posts it. */
function isNotice(message: unknown, kind: string): message is { pid?: unknown } {
  const notice = message as { op?: unknown; kind?: unknown } | null;
  return typeof notice === "object" && notice?.op === "chassis" && notice.kind === kind;
}

/** Whether the file exists, and was removed now by this bridge, and by no other. */
function take(file: string): boolean {
  if (!existsSync(file)) return false;
  try {
    unlinkSync(file);
    return true;
  } catch {
    // Another bridge removed it first, and took the fault.
    return false;
  }
}

async function whileExists(file: string): Promise<void> {
  while (await Bun.file(file).exists()) await Bun.sleep(10);
}

MessagePort.prototype.postMessage = function (
  this: MessagePort,
  message: unknown,
  ...rest: unknown[]
): void {
  if (isNotice(message, "spawned") && typeof message.pid === "number") pid = message.pid;
  if (holdEnded !== undefined && isNotice(message, "ended")) {
    void whileExists(holdEnded).then(() => post.call(this, message));
    return;
  }
  (post as (message: unknown, ...rest: unknown[]) => void).call(this, message, ...rest);
  if (endAfterReport && isNotice(message, "exited")) process.exit(7);
};

if (holdEnd !== undefined) {
  // The bridge's listener on its control port gets the end request only once the file is gone.
  MessagePort.prototype.addEventListener = function (
    this: MessagePort,
    type: string,
    listener: unknown,
    ...rest: unknown[]
  ): void {
    const add = listen as (type: string, listener: unknown, ...rest: unknown[]) => void;
    if (type !== "message" || typeof listener !== "function") {
      add.call(this, type, listener, ...rest);
      return;
    }
    const call = listener as (this: MessagePort, event: MessageEvent<unknown>) => void;
    add.call(
      this,
      type,
      function (this: MessagePort, event: MessageEvent<unknown>) {
        const data = event.data as { op?: unknown } | null;
        if (typeof data === "object" && data?.op === "end") {
          void whileExists(holdEnd).then(() => call.call(this, event));
          return;
        }
        call.call(this, event);
      },
      ...rest,
    );
  };
}

if (exitAtOnce !== undefined || exitReported !== undefined) {
  setInterval(() => {
    if (pid === undefined) return;
    if (exitAtOnce !== undefined && take(exitAtOnce)) process.exit(7);
    if (exitReported !== undefined && take(exitReported)) {
      endAfterReport = true;
      if (WINDOWS) {
        kill(pid);
        return;
      }
      // The bridge's kill of the group, which it sends as it sees the child's exit, goes nowhere.
      process.kill = ((target: number, signal?: string | number) =>
        target < 0 ? true : kill(target, signal)) as typeof process.kill;
      kill(pid, "SIGKILL");
    }
  }, 10);
}
