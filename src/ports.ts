/**
 * Who else can use a listener's port, by its host name and the system: whether two instances of a
 * device can share the port without a program of another user joining them, where such a program is
 * found that has joined a listener which doesn't share, and which host name no listener can have,
 * since nothing would tell of such a program.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#which-listeners-share-their-port
 * @decision .agents/decisions/261226_221627-listener-handover.md#the-check-before-the-old-instance-stops
 */
import { isIP } from "node:net";
import type { Neighbor } from "./protocol.ts";

/** The addresses that stand for all of the machine's, as {@link normalHost} gives them. */
const EVERY_ADDRESS: ReadonlySet<string> = new Set(["0.0.0.0", "::", "::ffff:0:0"]);

/**
 * A listener's host name as Bun normalizes it in the listener's URL, without brackets: `127.1`
 * gives `127.0.0.1`, and `0:0:0:0:0:0:0:1` gives `::1`. A name that no URL takes stays as it is,
 * in lower case.
 */
export function normalHost(hostname: string): string {
  const bracketed =
    hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  try {
    const host = new URL(`http://${bracketed}/`).hostname;
    return host.startsWith("[") ? host.slice(1, -1) : host;
  } catch {
    // Not a host name that a URL takes; Bun's bind reports it.
    return hostname.toLowerCase();
  }
}

/** The port of a listener's URL, which leaves out its protocol's own, 80 or 443. */
export function portOf(url: string): number {
  const { port, protocol } = new URL(url);
  return port === "" ? (protocol === "https:" ? 443 : 80) : Number(port);
}

/**
 * Why no listener can have this host name, or `undefined` for one that a listener can have. On macOS,
 * a program of any user can join a listener at `::ffff:0.0.0.0`, whether it shares its port or not.
 * It would get every connection from the next hot swap on, and no bind of the rack's tells of it.
 * `0.0.0.0` takes the same connections.
 *
 * @param platform The system, as `process.platform` names it.
 */
export function refusalOf(hostname: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "darwin" || normalHost(hostname) !== "::ffff:0:0") return undefined;
  return "on macOS, a program of any user can share a port at ::ffff:0.0.0.0; listen at 0.0.0.0 instead";
}

/**
 * Whether a listener at this host name binds with `reusePort`, so that the next instance's can bind
 * before it stops. It does where no program of another user can join a port that is shared, since
 * such a program would get the listener's connections, at once or from the next swap on. Elsewhere
 * it binds alone.
 *
 * - Linux lets only programs of the same user join.
 * - macOS does too at a single address, but lets any user join at `0.0.0.0` and `::`. A host name
 *   that isn't an address counts as one of those, since the system decides which address it gives,
 *   but for `localhost`.
 * - Windows lets any user join, unless the rack guards the port; see {@link guardable}.
 *
 * @param platform The system, as `process.platform` names it.
 * @param guarded Whether the rack guards the port.
 */
export function sharesPort(hostname: string, platform: NodeJS.Platform, guarded: boolean): boolean {
  if (platform === "linux") return true;
  if (platform === "win32") return guarded && guardable(hostname, platform);
  if (platform !== "darwin") return false;
  const host = normalHost(hostname);
  return host === "localhost" || (isIP(host) !== 0 && !EVERY_ADDRESS.has(host));
}

/**
 * Whether the rack can guard the port of a listener at this host name. It does so on Windows, with
 * a socket at `::` for both families, beside which a listener can bind at any address but that one.
 *
 * @param platform The system, as `process.platform` names it.
 */
export function guardable(hostname: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && normalHost(hostname) !== "::";
}

/**
 * Where a program listens that has joined the port of a listener which binds alone, and that would
 * keep it from binding again; `undefined` where none can join, or where no bind would tell, as for
 * a program at `::ffff:0.0.0.0` that has joined a listener at `::` on macOS.
 *
 * @param platform The system, as `process.platform` names it.
 */
export function neighborOf(hostname: string, platform: NodeJS.Platform): Neighbor | undefined {
  const host = normalHost(hostname);
  if (platform === "darwin") return host === "0.0.0.0" ? "::" : undefined;
  if (platform !== "win32" || host === "::") return undefined;
  return EVERY_ADDRESS.has(host) ? "::" : "127.0.0.0/8";
}

/** The system by whose rules listeners bind, when a test set another one. */
let otherPlatform: NodeJS.Platform | undefined;

/** The system by whose rules listeners bind: this one, unless a test set another. */
export function listenerPlatform(): NodeJS.Platform {
  return otherPlatform ?? process.platform;
}

/**
 * A seam for tests, on the rack's main thread: from now on, listeners bind by the rules of another
 * system, until a call without one. No entry point exports it, and device code can't reach it, as
 * the seams of the chassis form.
 */
export function setListenerPlatform(platform?: NodeJS.Platform): void {
  otherPlatform = platform;
}
