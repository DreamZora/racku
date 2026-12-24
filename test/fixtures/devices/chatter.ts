/**
 * A device that logs as much as its test asks, for the tests of the bound on how much an instance
 * logs.
 *
 * - `say({ level, count, length, data })` logs `count` entries at a level in one go: messages that
 *   start with their number, from 0 on, and hold `length` characters, with data that JSON writes
 *   in `data` characters. It answers `null`.
 * - `nested(level)` logs an entry whose data logs another one at the same level as it is written.
 * - `loop(ms)` logs at `info` for so long without giving its thread back, and answers how many.
 * - `fails(count)` has so many tasks of `scope.after()` fail, each of which its Worker host logs.
 */
import { connector, device, rpc } from "racku";
import * as v from "valibot";

const Level = v.picklist(["debug", "info", "warn", "error"]);

export const Chatter = connector("test.chatter/v1", {
  say: rpc(
    v.object({
      level: Level,
      count: v.number(),
      length: v.optional(v.number(), 0),
      data: v.optional(v.number()),
    }),
    v.null(),
  ),
  nested: rpc(Level, v.null()),
  loop: rpc(v.number(), v.number()),
  fails: rpc(v.number(), v.null()),
});

let after: (task: () => void) => void = () => {};

export default device({
  model: "chatter",
  provides: { chatter: Chatter },
  powerOn: (ctx) => ({
    chatter: {
      say({ level, count, length, data }) {
        for (let i = 0; i < count; i++) {
          ctx.log[level](`${i} `.padEnd(length, "x"), data && "x".repeat(data - 2));
        }
        return null;
      },
      nested(level) {
        const toJSON = () => {
          ctx.log[level]("inner");
          return "written";
        };
        ctx.log[level]("outer", { toJSON });
        return null;
      },
      loop(ms) {
        const end = performance.now() + ms;
        let i = 0;
        while (performance.now() < end) ctx.log.info(`${i++}`);
        return i;
      },
      fails(count) {
        for (let i = 0; i < count; i++) {
          after(() => {
            throw new Error("on purpose");
          });
        }
        return null;
      },
    },
  }),
  activate(_, scope) {
    after = (task) => scope.after(0, task);
  },
});
