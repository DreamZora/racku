/**
 * The connectors of the racks that the tests put under load: orders, none of which may run twice,
 * and a clerk above an uplink, who hears of each.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#calls
 * @decision .agents/decisions/261226_183908-connected-racks.md#events
 */
import { connector, event, rpc } from "racku";
import * as v from "valibot";

const Order = v.object({
  /** Another one for each order, so that one that ran twice shows. */
  id: v.string(),
  /** How long it takes, in ms, once it has been placed; no time by default. */
  ms: v.optional(v.number()),
  /** The characters that its answer has beside its number. */
  size: v.optional(v.number()),
  /** Whether it takes until nobody waits for its answer any more. */
  endless: v.optional(v.boolean()),
});

/** The orders that the warehouse takes. */
export const Orders = connector("test.orders/v1", {
  /** Places an order. Answers with its number, which is one more than that of the order before. */
  place: rpc(Order, v.object({ n: v.number(), text: v.string() })),
  /** All orders by their numbers, first number 1, each with when it was placed, in ms since 1970. */
  all: rpc(v.undefined(), v.array(v.object({ id: v.string(), at: v.number() }))),
  /** An order has been placed. Comes before anything else that it does. */
  placed: event(v.object({ n: v.number(), id: v.string() })),
});

/** The clerk of the shop, who uses the orders of the other rack as those of a device of this one. */
export const Clerk = connector("test.clerk/v1", {
  /**
   * Places an order. Answers with its number, and whether the clerk had heard of it before the
   * answer came.
   */
  place: rpc(Order, v.object({ n: v.number(), heard: v.boolean() })),
  /** The numbers of the orders that the clerk has heard of, in the order in which that was. */
  heard: rpc(v.undefined(), v.array(v.number())),
});
