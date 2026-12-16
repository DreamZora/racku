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
 * @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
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
    }),
    {},
  ),
  powerOn: () => ({ echo: { echo: (input) => input } }),
  activate(ctx, scope) {
    const { listeners, throwOnce, rejectOnce } = ctx.config;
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
    if (listeners !== false) {
      process.on("uncaughtException", (error) => {
        ctx.log.info(`took an uncaught exception: ${error.message}`);
        next();
      });
      process.on("unhandledRejection", (reason) => {
        ctx.log.info(`took an unhandled rejection: ${(reason as Error).message}`);
        next();
      });
    }
    scope.after(500, next);
  },
});
