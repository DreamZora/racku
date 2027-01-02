/**
 * What racku's own devices that listen with `ctx.serve` share: certificates that they load from
 * files and follow as the files change, and warnings that a client can cause any number of.
 *
 * This is device code, which runs only in a device's Worker; each device's firmware has a copy.
 *
 * @decision .agents/decisions/261118_071513-http-panel-device.md#certificates-that-change
 * @decision .agents/decisions/261226_183908-connected-racks.md#where-it-lives
 */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import type { DeviceContext, DeviceLog, Listener, ListenerTls } from "racku";

/** The PEM files of a certificate pair, by absolute paths or ones relative to the base directory. */
export interface CertificateFiles {
  cert: string;
  key: string;
  /** The server name that the pair serves; each pair in a list for SNI names one. */
  serverName?: string | undefined;
}

/** A certificate pair as it was last loaded from its files. */
interface Pair {
  files: CertificateFiles;
  cert: string;
  key: string;
  /** Contents that didn't load, and how many checks in a row found them. */
  bad: { cert: string; key: string; seen: number } | undefined;
}

/** Whether a certificate and a key belong together and load. */
function pairLoads(cert: string, key: string): boolean {
  try {
    return new X509Certificate(cert).checkPrivateKey(createPrivateKey(key));
  } catch {
    // A file written halfway, or not PEM at all: the pair doesn't load.
    return false;
  }
}

/** The certificate pairs of a listener, loaded from files that a renewal replaces while it runs. */
export class Certificates {
  readonly #baseDir: string;
  readonly #log: DeviceLog;
  #pairs: readonly Pair[];

  private constructor(baseDir: string, log: DeviceLog, pairs: readonly Pair[]) {
    this.#baseDir = baseDir;
    this.#log = log;
    this.#pairs = pairs;
  }

  /**
   * Reads the files of each pair, in a device's `powerOn`. Whether a pair loads shows as the
   * listener starts with {@link Certificates.tls}.
   *
   * @throws The error of a file that can't be read.
   */
  static async load(
    ctx: Pick<DeviceContext, "baseDir" | "log">,
    files: readonly CertificateFiles[],
  ): Promise<Certificates> {
    const pairs = await Promise.all(
      files.map(async (pair) => ({
        files: pair,
        ...(await readPair(ctx.baseDir, pair)),
        bad: undefined,
      })),
    );
    return new Certificates(ctx.baseDir, ctx.log, pairs);
  }

  /** The pairs as `ctx.serve()` and a listener's `setTls()` take them. */
  get tls(): ListenerTls | ListenerTls[] {
    return tlsOf(this.#pairs);
  }

  /**
   * Reads the files again, and gives the listener the pairs that changed and load, with the old
   * versions of the others. Checks must not overlap.
   *
   * @returns Whether the listener has new certificates. It hasn't when no pair changed, or none
   *   that did loads, and when its `setTls()` failed; the next check tries again.
   */
  async check(listener: Pick<Listener, "url" | "setTls">): Promise<boolean> {
    let changed = false;
    const next: Pair[] = [];
    for (const pair of this.#pairs) {
      let cert: string;
      let key: string;
      try {
        ({ cert, key } = await readPair(this.#baseDir, pair.files));
      } catch (error) {
        this.#log.warn("certificate files can't be read", {
          cert: pair.files.cert,
          error: error instanceof Error ? error.message : String(error),
        });
        next.push(pair);
        continue;
      }
      if (cert === pair.cert && key === pair.key) {
        next.push({ ...pair, bad: undefined });
        continue;
      }
      if (pairLoads(cert, key)) {
        next.push({ ...pair, cert, key, bad: undefined });
        changed = true;
        continue;
      }
      // A renewal that writes the certificate and the key one after the other gets one more check.
      const seen = pair.bad?.cert === cert && pair.bad.key === key ? pair.bad.seen + 1 : 1;
      if (seen === 2) {
        this.#log.error("certificates rejected", {
          url: listener.url.href,
          cert: pair.files.cert,
          error: "the certificate and the key don't load together",
        });
      }
      next.push({ ...pair, bad: { cert, key, seen } });
    }
    if (changed) {
      try {
        await listener.setTls(tlsOf(next));
      } catch {
        // setTls() logged the rejection; the old pairs stay, and the next check tries again.
        return false;
      }
    }
    this.#pairs = next;
    return changed;
  }
}

async function readPair(
  baseDir: string,
  files: CertificateFiles,
): Promise<{ cert: string; key: string }> {
  const read = (path: string) => Bun.file(resolve(baseDir, path)).text();
  return { cert: await read(files.cert), key: await read(files.key) };
}

function tlsOf(pairs: readonly Pair[]): ListenerTls | ListenerTls[] {
  const list = pairs.map(({ files, cert, key }) => ({
    cert,
    key,
    ...(files.serverName === undefined ? {} : { serverName: files.serverName }),
  }));
  return list.length === 1 && list[0]?.serverName === undefined ? (list[0] as ListenerTls) : list;
}

/**
 * Warnings that a client can cause any number of: one of each kind goes to the log in a while,
 * with how many came since the last one that did.
 */
export class SampledWarnings {
  readonly #every: number;
  /** When each kind last went to the log, by `performance.now()`, and how many came since. */
  readonly #last = new Map<string, { at: number; since: number }>();

  /** @param every How long after a warning the next ones of its kind are only counted, in ms. */
  constructor(every: number) {
    this.#every = every;
  }

  /**
   * Logs a warning, or only counts it. An entry after some that were only counted has their number
   * in its data, as `since`.
   *
   * @param kind Which warnings count together. Each kind stays in memory, so a device has a few of
   *   them, and none that a client makes up.
   */
  warn(log: DeviceLog, kind: string, message: string, data: Record<string, unknown>): void {
    const now = performance.now();
    const last = this.#last.get(kind);
    if (last !== undefined && now - last.at < this.#every) {
      last.since++;
      return;
    }
    this.#last.set(kind, { at: now, since: 0 });
    log.warn(
      message,
      last === undefined || last.since === 0 ? data : { ...data, since: last.since },
    );
  }
}
