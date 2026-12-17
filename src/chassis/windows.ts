/**
 * What a `chassis` instance does on Windows through `bun:ffi`, with `kernel32.dll`: the job object
 * that the chassis host makes for its own process, which holds every process that its device
 * starts, whatever program starts it, and ends them as the child's process ends; and the bridge's
 * read of its child's whole exit code, which Bun 1.4.4 and 1.4.5 give as its low byte only.
 *
 * Each loads the library where it acts, takes no value that a device gives, and closes the library
 * once it is done. A call that fails comes back to the caller, with its error, for the caller's
 * warning, and nothing throws: the host then runs its device with Bun's job objects alone, and the
 * bridge keeps Bun's code. racku's runtime calls them on Windows only.
 *
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#bunffi-in-rackus-runtime
 */
import { dlopen, FFIType } from "bun:ffi";

/** The library of the calls, which comes with Windows. */
export const KERNEL32 = "kernel32.dll";

/**
 * A call that failed: `dlopen` of the library, with the text of what it threw, or a call of the
 * library, with the number that `GetLastError()` gave right after it.
 */
export interface FailedCall {
  readonly call: string;
  readonly error: string | number;
}

/** A call that failed, as the warnings name it: `<call> failed with error <n>`, or with a text. */
export function failedText(failed: FailedCall): string {
  return typeof failed.error === "number"
    ? `${failed.call} failed with error ${failed.error}`
    : `${failed.call} failed: ${failed.error}`;
}

const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x0000_0800;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x0000_2000;
/** `JobObjectExtendedLimitInformation`, the class whose structure holds the limits above. */
const EXTENDED_LIMIT_INFORMATION = 9;
/** The size of `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` on 64-bit Windows, which Bun requires. */
const EXTENDED_LIMIT_SIZE = 144;
/** The offset of its `BasicLimitInformation.LimitFlags`. */
const LIMIT_FLAGS_AT = 16;

/**
 * Makes a job object without a name or security attributes, so that no process inherits its
 * handle, with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK` and no other
 * limit, and puts the calling process in it. The process holds the job's only handle until it
 * ends, however it ends; Windows then closes the handle, and the job ends every process in it.
 * Every process that the calling process starts joins the job, and theirs, unless it is created
 * with `CREATE_BREAKAWAY_FROM_JOB`; Bun's own job objects, which Bun makes at the first spawn,
 * nest inside it.
 *
 * @param library The library through which it makes the job: {@link KERNEL32}, unless a test host
 *   names one that doesn't exist, so that this `dlopen` fails.
 * @returns Nothing once the process is in the job; otherwise the call that failed, after it closed
 *   a job that it made but couldn't set or join.
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#what-ends-with-a-chassis-instance-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-host-whose-job-object-cant-be-made
 */
export function joinOwnJob(library: string): FailedCall | undefined {
  let lib: ReturnType<typeof openForJob>;
  try {
    lib = openForJob(library);
  } catch (error) {
    return { call: "dlopen", error: textOf(error) };
  }
  try {
    const k = lib.symbols;
    const job = k.CreateJobObjectW(null, null);
    if (job === 0n) return { call: "CreateJobObjectW", error: k.GetLastError() };
    const limits = new Uint8Array(EXTENDED_LIMIT_SIZE);
    new DataView(limits.buffer).setUint32(
      LIMIT_FLAGS_AT,
      JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK,
      true,
    );
    if (
      k.SetInformationJobObject(job, EXTENDED_LIMIT_INFORMATION, limits, EXTENDED_LIMIT_SIZE) === 0
    ) {
      const error = k.GetLastError();
      k.CloseHandle(job);
      return { call: "SetInformationJobObject", error };
    }
    if (k.AssignProcessToJobObject(job, k.GetCurrentProcess()) === 0) {
      const error = k.GetLastError();
      k.CloseHandle(job);
      return { call: "AssignProcessToJobObject", error };
    }
    // The handle stays open, the job's only one, until the process ends.
    return undefined;
  } finally {
    lib.close();
  }
}

function openForJob(library: string) {
  return dlopen(library, {
    GetLastError: { args: [], returns: FFIType.u32 },
    GetCurrentProcess: { args: [], returns: FFIType.u64 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
    SetInformationJobObject: {
      args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
  });
}

/**
 * What {@link readExitCode} gave:
 * - `whole`: the child's whole exit code, as an unsigned 32-bit value, which agrees with Bun's;
 * - `failed`: a call failed, so the read gave no code;
 * - `running`: a process with the child's id still runs;
 * - `disagrees`: the code that Windows gave, which agrees with Bun's neither as the same unsigned
 *   32-bit value nor as its low byte.
 */
export type ExitCodeRead =
  | { readonly kind: "whole"; readonly code: number }
  | { readonly kind: "failed"; readonly failed: FailedCall }
  | { readonly kind: "running" }
  | { readonly kind: "disagrees"; readonly whole: number };

const PROCESS_QUERY_LIMITED_INFORMATION = 0x0000_1000;
const SYNCHRONIZE = 0x0010_0000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;

/**
 * Reads the whole exit code of the child `pid`, whose exit Bun reported with `code` and no signal,
 * in the task of Bun's report, while Bun still holds its handle to the child, so that the id still
 * names the child: it opens the process, checks with a wait of 0 ms that it has exited, reads its
 * code, and closes the handle. It holds no handle to the child before or after.
 *
 * Bun's code agrees with the code that Windows gives when the two are the same unsigned 32-bit
 * value, such as from a release of Bun that gives the whole code, or when Bun's code is its low
 * byte, as Bun 1.4.4 and 1.4.5 give it, the sixth Bun bug under watch.
 *
 * @param pid The child's process id.
 * @param code The code with which Bun reported the child's exit.
 * @returns The whole code when it agrees with Bun's, or why the read doesn't give it.
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#the-childs-whole-exit-code-on-windows
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#a-sixth-bug-of-buns-under-watch
 */
export function readExitCode(pid: number, code: number): ExitCodeRead {
  let lib: ReturnType<typeof openForRead>;
  try {
    lib = openForRead();
  } catch (error) {
    return { kind: "failed", failed: { call: "dlopen", error: textOf(error) } };
  }
  try {
    const k = lib.symbols;
    const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
    if (handle === 0n) {
      return { kind: "failed", failed: { call: "OpenProcess", error: k.GetLastError() } };
    }
    try {
      const waited = k.WaitForSingleObject(handle, 0);
      if (waited === WAIT_TIMEOUT) return { kind: "running" };
      if (waited !== WAIT_OBJECT_0) {
        return { kind: "failed", failed: { call: "WaitForSingleObject", error: k.GetLastError() } };
      }
      const out = new Uint32Array(1);
      if (k.GetExitCodeProcess(handle, out) === 0) {
        return { kind: "failed", failed: { call: "GetExitCodeProcess", error: k.GetLastError() } };
      }
      const whole = out[0] as number;
      // The same unsigned 32-bit value, whether Bun gives it signed or not, or its low byte.
      const agrees = code >>> 0 === whole || code === (whole & 0xff);
      return agrees ? { kind: "whole", code: whole } : { kind: "disagrees", whole };
    } finally {
      k.CloseHandle(handle);
    }
  } finally {
    lib.close();
  }
}

function openForRead() {
  return dlopen(KERNEL32, {
    GetLastError: { args: [], returns: FFIType.u32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
    WaitForSingleObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.u32 },
    GetExitCodeProcess: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  });
}

/** What a failed `dlopen` threw, as text, whatever it threw. */
function textOf(error: unknown): string {
  try {
    return String(error);
  } catch {
    return Object.prototype.toString.call(error);
  }
}
