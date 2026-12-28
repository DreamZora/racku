import { expect, test } from "bun:test";
import { bench } from "racku/bench";
import { app, file, sql } from "./_stubs.ts";

test("orders finds an order and refunds it once, also when asked twice at once", async () => {
  await using orders = await bench(file("orders"), { baseDir: app, needs: { db: sql() } });
  expect(await orders.call("orders", "get", "1001")).toMatchObject({ item: "Teapot", status: "delivered" });
  expect(await orders.call("orders", "get", "9999")).toBeNull();
  const both = await Promise.all([
    orders.call<{ refunded: boolean }>("orders", "refund", "1001"),
    orders.call<{ refunded: boolean }>("orders", "refund", "1001"),
  ]);
  expect(both.map((answer) => answer.refunded).sort()).toEqual([false, true]);
  await orders.restart(); // the seed doesn't bring the order back
  expect(await orders.call("orders", "get", "1001")).toMatchObject({ status: "refunded" });
  expect(await orders.call("orders", "refund", "9999")).toEqual({ refunded: false, order: null });
});
