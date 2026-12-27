/**
 * The guards of the ports on which a rack's devices listen on Windows. There, any program can bind
 * a port that a listener shares, or that nobody listens on. A guard is a socket of the rack's own,
 * bound to the port at every address of the machine, IPv6 and IPv4, without an option and without
 * listening: Windows then refuses the port to every program of another user, while listeners of the
 * rack's user can bind it at any address but `::`. It takes no connection.
 *
 * Bun has no such socket, since each that it binds listens, so this calls `ws2_32.dll` through
 * `bun:ffi`, on the rack's main thread and on Windows only.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#guards-on-windows
 */
import { dlopen, FFIType } from "bun:ffi";
import type { FailedCall } from "./chassis/windows.ts";
import { guardable, listenerPlatform } from "./ports.ts";

/** A guard of one port, until it is closed. */
export interface PortGuard {
  close(): void;
}

const WINSOCK = "ws2_32.dll";
const WINSOCK_VERSION = 0x0202;
/** More than the size of `WSADATA` on 64-bit Windows, 408 bytes. */
const WSADATA_SIZE = 512;
const AF_INET6 = 23;
const SOCK_STREAM = 1;
const IPPROTO_TCP = 6;
const IPPROTO_IPV6 = 41;
const IPV6_V6ONLY = 27;
/** `WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT`: no process that the rack starts gets it. */
const SOCKET_FLAGS = 0x81;
const INVALID_SOCKET = 0xffff_ffff_ffff_ffffn;
/** The size of `sockaddr_in6`, whose address, `::`, is zeros. */
const SOCKADDR_IN6_SIZE = 28;

let winsock: ReturnType<typeof openWinsock> | undefined;

/** Loads the library, for as long as the process runs. */
function openWinsock() {
  const { symbols } = dlopen(WINSOCK, {
    WSAStartup: { args: [FFIType.u16, FFIType.ptr], returns: FFIType.i32 },
    WSAGetLastError: { args: [], returns: FFIType.i32 },
    WSASocketW: {
      args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.u32],
      returns: FFIType.u64,
    },
    setsockopt: {
      args: [FFIType.u64, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    bind: { args: [FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    closesocket: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const failed = symbols.WSAStartup(WINSOCK_VERSION, new Uint8Array(WSADATA_SIZE));
  if (failed !== 0) throw new Error(`WSAStartup failed with error ${failed}`);
  // The first call of a function through bun:ffi can reset the thread's last error, so this one
  // comes before any whose error counts.
  symbols.WSAGetLastError();
  return symbols;
}

/**
 * Guards a port, which must not be 0.
 *
 * @returns The guard, or the call that failed, such as `bind` with 10048 or 10013 when a program
 *   has the port at an address at which it is in the way.
 */
export function guardPort(port: number): PortGuard | FailedCall {
  let w: ReturnType<typeof openWinsock>;
  try {
    winsock ??= openWinsock();
    w = winsock;
  } catch (error) {
    return { call: "dlopen", error: String(error) };
  }
  const socket = w.WSASocketW(AF_INET6, SOCK_STREAM, IPPROTO_TCP, null, 0, SOCKET_FLAGS);
  if (socket === INVALID_SOCKET) return { call: "WSASocketW", error: w.WSAGetLastError() };
  const fail = (call: string): FailedCall => {
    const error = w.WSAGetLastError();
    w.closesocket(socket);
    return { call, error };
  };
  // Windows gives an IPv6 socket no IPv4 unless told to.
  const both = new Int32Array([0]);
  if (w.setsockopt(socket, IPPROTO_IPV6, IPV6_V6ONLY, both, both.byteLength) !== 0) {
    return fail("setsockopt");
  }
  const address = new Uint8Array(SOCKADDR_IN6_SIZE);
  const fields = new DataView(address.buffer);
  fields.setUint16(0, AF_INET6, true);
  fields.setUint16(2, port, false);
  if (w.bind(socket, address, address.byteLength) !== 0) return fail("bind");
  return { close: () => void w.closesocket(socket) };
}

/** How the rack guards a port, when a test set another way. */
let otherGuard: typeof guardPort | undefined;

/**
 * A seam for tests, on the rack's main thread: from now on, the rack guards ports with another
 * function, until a call without one. No entry point exports it, and device code can't reach it, as
 * the seams of the chassis form.
 */
export function setPortGuard(guard?: typeof guardPort): void {
  otherGuard = guard;
}

/**
 * The guards of a rack, by port. A guard stays while a device of the rack has the port, from one
 * instance to the next and from one device to another, also while no instance runs.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#guards-on-windows
 */
export class PortGuards {
  readonly #guards = new Map<number, PortGuard>();
  readonly #failed: (device: string, port: number, failed: FailedCall) => void;

  /** @param failed Called for a port that couldn't be guarded, with the call that failed. */
  constructor(failed: (device: string, port: number, failed: FailedCall) => void) {
    this.#failed = failed;
  }

  has(port: number): boolean {
    return this.#guards.has(port);
  }

  /**
   * Guards the port of a device's listener that is about to bind while nothing of the rack listens
   * on it. One beside which no guard can be gets the port without: a guard that is there goes.
   *
   * @returns Whether the port is guarded.
   */
  guard(device: string, hostname: string, port: number): boolean {
    if (!guardable(hostname, listenerPlatform())) {
      this.#release(port);
      return false;
    }
    if (this.#guards.has(port)) return true;
    const guard = (otherGuard ?? guardPort)(port);
    if ("call" in guard) {
      this.#failed(device, port, guard);
      return false;
    }
    this.#guards.set(port, guard);
    return true;
  }

  /** Lets go of every guard but those of `ports`. */
  keep(ports: ReadonlySet<number>): void {
    for (const port of [...this.#guards.keys()]) if (!ports.has(port)) this.#release(port);
  }

  /** Lets go of every guard. */
  clear(): void {
    this.keep(new Set());
  }

  #release(port: number): void {
    this.#guards.get(port)?.close();
    this.#guards.delete(port);
  }
}
