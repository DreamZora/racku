/**
 * The connectors of the racks that the tests connect, which all of them share.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#two-devices
 */
import { connector, event, rpc } from "racku";
import * as v from "valibot";

/** What the warehouse offers beside the byte streams of `Streams`. */
export const Stock = connector("test.stock/v1", {
  /** Answers with its input. */
  echo: rpc(v.any(), v.any()),
  /** Answers with its input, to which the schema has added 1. */
  next: rpc(
    v.pipe(
      v.number(),
      v.transform((n) => n + 1),
    ),
    v.number(),
  ),
  /** Answers with a text of so many characters. */
  text: rpc(v.number(), v.string()),
  /** Answers with the call's deadline, in ms since 1970. */
  deadline: rpc(v.undefined(), v.number()),
  /** Throws a `RackError` with a code, a message, and data, or an `Error` without a code. */
  fail: rpc(
    v.object({
      code: v.optional(v.string()),
      message: v.string(),
      data: v.optional(v.any()),
      /** Has the data hold a regular expression, which can't cross to another rack. */
      odd: v.optional(v.boolean()),
    }),
    v.undefined(),
  ),
  /** Answers with a regular expression, and beside it, if asked, a stream whose cancel it notes. */
  odd: rpc(v.object({ stream: v.boolean() }), v.any()),
  /** Answers once `release` names the same key. */
  hold: rpc(v.string(), v.string()),
  release: rpc(v.string(), v.undefined()),
  /** Answers with a stream of one byte, which goes on without another. */
  follow: rpc(v.string(), v.any()),
  /**
   * What has become of the calls of `hold`, by their keys, and of the streams of `odd`, as `stream`:
   * `held`, `released`, or the code with which it was given up. For a call of `follow`, it is `held`,
   * and then what its `signal` and the `cancel` of its stream have heard, in their order.
   */
  ends: rpc(v.undefined(), v.record(v.string(), v.string())),
  /**
   * Emits `count` events with `size` characters each, or one with a regular expression. Answers with
   * the number of the last one.
   */
  move: rpc(
    v.object({
      count: v.number(),
      size: v.optional(v.number()),
      odd: v.optional(v.boolean()),
    }),
    v.number(),
  ),
  moved: event(v.object({ n: v.number(), what: v.any() })),
});

/** What the front of a shop, or of a stall, says of the racks below it. */
export const Front = connector("test.front/v1", {
  /** Calls `move` of its stock. Answers how many events it has heard until the call returned. */
  move: rpc(v.object({ count: v.number(), size: v.optional(v.number()) }), v.number()),
  /** The numbers of the events of its stock, in the order in which it heard them. */
  heard: rpc(v.undefined(), v.array(v.number())),
  /** What `changed` of the `uplink/v1` port that it uses has told it, in order. */
  states: rpc(v.undefined(), v.array(v.any())),
});
