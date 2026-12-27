/**
 * A program that runs an instance of `devices/taker.ts` without a rack, with a host whose `onData`
 * throws on the first message of the data channel, as a defect of racku's main thread would, while
 * the device posts three messages there back to back: two results that it makes, then its host's
 * result of the call that made it post them.
 *
 * With the argument `await`, its entry module awaits until the instance has ended, as a test
 * file's does; with `none`, its entry module ends at once, as `rack start` runs a rack. Once both
 * messages after the first have reached `onData`, or 2 s have passed, it prints one line of JSON
 * with the ids of those that did, and ends the instance.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 */
import { join } from "node:path";
import { buildFirmware } from "../../src/firmware.ts";
import { Instance, type InstanceHost } from "../../src/instance.ts";

async function run(): Promise<void> {
  const firmware = await buildFirmware(
    join(import.meta.dir, "devices", "taker.ts"),
    import.meta.dir,
  );
  const after: unknown[] = [];
  let thrown = false;
  const host: InstanceHost = {
    onData(_instance, message) {
      if (!thrown) {
        thrown = true;
        throw new Error("the host threw on purpose");
      }
      after.push(message.t === "result" ? message.id : message.t);
    },
    onLog: () => {},
    onExit: () => {},
    onBite: () => {},
    onAsk: () => Promise.resolve({ guarded: false }),
  };
  const instance = new Instance(firmware, "taker", host);
  try {
    await instance.boot({
      name: "taker",
      u: 1,
      config: undefined,
      baseDir: import.meta.dir,
      callTimeout: 5_000,
      watchdog: 0,
      queueLimit: 100,
      logLimit: 1_000,
      timeout: 10_000,
    });
    await instance.hook("powerOn", 10_000, { listeners: [] });
    const result = (id: number) => ({ t: "result", id, ok: true, value: null });
    instance.post({
      t: "call",
      id: 1,
      port: "taker",
      member: "post",
      input: { on: "data", messages: [result(100), result(101)] },
      deadline: Date.now() + 5_000,
      idle: 5_000,
      caller: "rack",
    });
    const until = Date.now() + 300;
    while (Date.now() < until) {
      // Busy on purpose: the device posts the three messages meanwhile, so that the relay hands
      // all of them on in one run, where a throw could keep it from handing on the rest.
    }
    const waited = Date.now() + 2_000;
    while (after.length < 2 && Date.now() < waited) await Bun.sleep(10);
    console.log(JSON.stringify({ after }));
  } finally {
    await instance.end(5_000);
  }
}

if (process.argv[2] === "await") await run();
else void run();
