/**
 * Tests of what racku's own devices that listen share, without a rack. The tests of the HTTP panel
 * cover the same through a listener.
 *
 * @decision .agents/decisions/261118_071513-http-panel-device.md#certificates-that-change
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceLog, ListenerTls } from "../src/index.ts";
import { Certificates, SampledWarnings } from "../src/std/listening.ts";

const CERTS = join(import.meta.dir, "fixtures", "certs");

type Entry = { level: string; message: string; data: unknown };

/** A device's log that keeps its entries. */
function log(): { entries: Entry[]; log: DeviceLog } {
  const entries: Entry[] = [];
  const at = (level: string) => (message: string, data?: unknown) => {
    entries.push({ level, message, data });
  };
  return {
    entries,
    log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
  };
}

const temporary: string[] = [];
afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A base directory with the test certificate `one` as `site`, which {@link put} replaces. */
async function site() {
  const baseDir = await mkdtemp(join(tmpdir(), "racku-test-listening-"));
  temporary.push(baseDir);
  const put = (from: string, to: string) => copyFile(join(CERTS, from), join(baseDir, to));
  await put("one.crt", "site.crt");
  await put("one.key", "site.key");
  const { entries, log: kept } = log();
  const pairs = await Certificates.load({ baseDir, log: kept }, [
    { cert: "site.crt", key: "site.key" },
  ]);
  const taken: unknown[] = [];
  const listener = {
    url: new URL("https://127.0.0.1:7443/"),
    /** Fails the next `setTls()`. */
    fails: false,
    async setTls(tls: ListenerTls | ListenerTls[]) {
      if (this.fails) throw new Error("another program has the port");
      taken.push(tls);
    },
  };
  const text = (name: string) => Bun.file(join(CERTS, name)).text();
  const pair = async (name: string) => ({
    cert: await text(`${name}.crt`),
    key: await text(`${name}.key`),
  });
  return { baseDir, put, pairs, listener, taken, entries, pair };
}

describe("certificates", () => {
  test("a check says whether the listener has new certificates", async () => {
    const { put, pairs, listener, taken, entries, pair } = await site();
    expect(pairs.tls).toEqual(await pair("one"));
    expect(await pairs.check(listener)).toBe(false);
    expect(taken).toEqual([]);

    await put("two.crt", "site.crt");
    expect(await pairs.check(listener)).toBe(false);
    await put("two.key", "site.key");
    expect(await pairs.check(listener)).toBe(true);
    expect(taken).toEqual([await pair("two")]);
    expect(pairs.tls).toEqual(await pair("two"));
    expect(await pairs.check(listener)).toBe(false);
    expect(entries).toEqual([]);
  });

  test("a pair that the listener didn't take is offered again at the next check", async () => {
    const { put, pairs, listener, taken, pair } = await site();
    await put("two.crt", "site.crt");
    await put("two.key", "site.key");
    listener.fails = true;
    expect(await pairs.check(listener)).toBe(false);
    expect(pairs.tls).toEqual(await pair("one"));
    listener.fails = false;
    expect(await pairs.check(listener)).toBe(true);
    expect(taken).toEqual([await pair("two")]);
  });

  test("files that don't load are an error at the second check, once until they change", async () => {
    const { put, pairs, listener, taken, entries, pair } = await site();
    const rejected = {
      level: "error",
      message: "certificates rejected",
      data: {
        url: "https://127.0.0.1:7443/",
        cert: "site.crt",
        error: "the certificate and the key don't load together",
      },
    };
    await put("two.key", "site.key");
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      expect(await pairs.check(listener)).toBe(false);
      counts.push(entries.length);
    }
    expect(counts).toEqual([0, 1, 1, 1]);
    expect(entries).toEqual([rejected]);
    await put("three.key", "site.key");
    await pairs.check(listener);
    expect(entries).toHaveLength(1);
    await pairs.check(listener);
    expect(entries).toEqual([rejected, rejected]);
    expect(taken).toEqual([]);
    expect(pairs.tls).toEqual(await pair("one"));
  });

  test("files that can't be read keep the old pair, with a warning, and fail a start", async () => {
    const { baseDir, put, pairs, listener, taken, entries, pair } = await site();
    await rm(join(baseDir, "site.key"));
    expect(await pairs.check(listener)).toBe(false);
    expect(entries).toEqual([
      {
        level: "warn",
        message: "certificate files can't be read",
        data: { cert: "site.crt", error: expect.stringContaining("site.key") },
      },
    ]);
    const files = [{ cert: "site.crt", key: "site.key" }];
    const loading = Certificates.load({ baseDir, log: log().log }, files);
    await expect(loading).rejects.toThrow("site.key");
    await put("one.key", "site.key");
    expect(await pairs.check(listener)).toBe(false);
    expect([taken, entries.length, pairs.tls]).toEqual([[], 1, await pair("one")]);
  });
});

describe("sampled warnings", () => {
  test("one of each kind goes to the log in a while, with how many came since", () => {
    const { entries, log: kept } = log();
    const warnings = new SampledWarnings(1000);
    const clock = spyOn(performance, "now");
    const at = (ms: number, kind: string) => {
      clock.mockReturnValue(ms);
      warnings.warn(kept, kind, kind, { ms });
    };
    try {
      at(0, "slow");
      at(1, "slow");
      at(999, "slow");
      at(999, "late");
      at(1000, "slow");
      at(1999, "late");
      at(2000, "slow");
    } finally {
      clock.mockRestore();
    }
    expect(entries.map((e) => [e.level, e.message, e.data])).toEqual([
      ["warn", "slow", { ms: 0 }],
      ["warn", "late", { ms: 999 }],
      ["warn", "slow", { ms: 1000, since: 2 }],
      ["warn", "late", { ms: 1999 }],
      ["warn", "slow", { ms: 2000 }],
    ]);
  });
});
