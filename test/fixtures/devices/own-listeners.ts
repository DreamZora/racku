/**
 * A device whose own code takes its errors with `process.on("uncaughtException")` and
 * `process.on("unhandledRejection")`, as an app or a library may, and logs each error that they
 * take, as `took an uncaught exception: <message>` or `took an unhandled rejection: <message>`;
 * with `listeners: false`, it registers neither.
 *
 * With `throwOnce` or `rejectOnce` in its configuration, the path of a file, it throws an error
 * from a task, or leaves a rejection that nothing handles, once across its instances, as the
 * `frameOnce` of the chassis fixtures writes a frame: 500 ms after it activates, and again as its
 * listeners take each error, it makes the first of the two whose file doesn't exist, after it
 * makes the file. So where its listeners run, one instance takes both; where they don't, the first
 * instance crashes on the error, and the next on the rejection. The delay lets the rack around it
 * start first, so that a crash fails no start.
 *
 * The other settings are for injected crashes, which no code of the device takes. Those that
 * replace a built-in of `process` or of `MessagePort` stand for what the code of a device can do
 * in the realm that it shares with its Worker host:
 * - `capture`: a capture callback in place of the listeners;
 * - `setterThrows`: `process.setUncaughtExceptionCaptureCallback` throws, as it does once
 *   `node:domain` has loaded;
 * - `removalThrows`: `process.removeAllListeners` throws;
 * - `keep`: `process.removeAllListeners` leaves the listeners of `uncaughtException`, which stands
 *   for a way to take the injected crash that racku doesn't undo;
 * - `mute`: once a listener or the callback has taken an error, posting to the rack throws;
 * - `exitFile`: the path of a file to which a listener of `exit` writes the exit code.
 *
 * @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
 * @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#tests
 */
import { existsSync, writeFileSync } from "node:fs";
import { device } from "racku";
import * as v from "valibot";
import { OwnListeners } from "../connectors.ts";

export default device({
  model: "own-listeners",
  provides: { echo: OwnListeners },
  config: v.optional(
    v.object({
      listeners: v.optional(v.boolean()),
      throwOnce: v.optional(v.string()),
      rejectOnce: v.optional(v.string()),
      capture: v.optional(v.boolean()),
      setterThrows: v.optional(v.boolean()),
      removalThrows: v.optional(v.boolean()),
      keep: v.optional(v.boolean()),
      mute: v.optional(v.boolean()),
      exitFile: v.optional(v.string()),
    }),
    {},
  ),
  powerOn: () => ({
    echo: { echo: (input) => input, wait: () => new Promise<undefined>(() => {}) },
  }),
  activate(ctx, scope) {
    const { config } = ctx;
    const { throwOnce, rejectOnce, exitFile } = config;
    /** Makes the first fault whose file doesn't exist yet, outside the task that calls it. */
    const next = () => {
      if (throwOnce !== undefined && !existsSync(throwOnce)) {
        writeFileSync(throwOnce, "thrown");
        setTimeout(() => {
          throw new Error("thrown on purpose");
        }, 0);
      } else if (rejectOnce !== undefined && !existsSync(rejectOnce)) {
        writeFileSync(rejectOnce, "rejected");
        void Promise.reject(new Error("rejected on purpose"));
      }
    };
    const take = (reason: unknown) => {
      ctx.log.info(`took an uncaught exception: ${(reason as Error).message}`);
      if (config.mute === true) {
        MessagePort.prototype.postMessage = () => {
          throw new Error("this device's code replaced postMessage");
        };
      }
      next();
    };
    if (config.capture === true) {
      process.setUncaughtExceptionCaptureCallback(take);
    } else if (config.listeners !== false) {
      process.on("uncaughtException", take);
      process.on("unhandledRejection", (reason) => {
        ctx.log.info(`took an unhandled rejection: ${(reason as Error).message}`);
        next();
      });
    }
    if (config.setterThrows === true) {
      process.setUncaughtExceptionCaptureCallback = () => {
        throw new Error("this device's code replaced setUncaughtExceptionCaptureCallback");
      };
    }
    if (config.removalThrows === true) {
      process.removeAllListeners = () => {
        throw new Error("this device's code replaced removeAllListeners");
      };
    } else if (config.keep === true) {
      process.removeAllListeners = () => process;
    }
    if (exitFile !== undefined) {
      process.on("exit", (code) => writeFileSync(exitFile, String(code)));
    }
    scope.after(500, next);
  },
});
