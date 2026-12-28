import { connector, rpc } from "racku";
import * as v from "valibot";

export const Order = v.object({
  number: v.string(),
  item: v.string(),
  price: v.number(),
  status: v.string(),
});

export const Orders = connector("shop.orders/v1", {
  get: rpc(v.string(), v.nullable(Order)),
  /** Refunds an order once: `refunded` says whether this call did it. */
  refund: rpc(v.string(), v.object({ refunded: v.boolean(), order: v.nullable(Order) })),
});
