import { readFileSync } from "node:fs";
import { join } from "node:path";
import { device } from "racku";
import { Sql } from "racku/std";
import * as v from "valibot";
import { Order, Orders } from "../connectors.ts";

export default device({
  model: "orders",
  needs: { db: Sql },
  provides: { orders: Orders },

  async powerOn(ctx) {
    await ctx.ports.db.run({
      sql: "CREATE TABLE IF NOT EXISTS orders (number TEXT PRIMARY KEY, item TEXT NOT NULL, price REAL NOT NULL, status TEXT NOT NULL)",
    });
    // orders.json seeds the table; what has happened to an order since then stays in the table.
    const seed = v.parse(v.array(Order), JSON.parse(readFileSync(join(ctx.baseDir, "orders.json"), "utf8")));
    await ctx.ports.db.batch(
      seed.map((order) => ({
        sql: "INSERT OR IGNORE INTO orders (number, item, price, status) VALUES (?, ?, ?, ?)",
        params: [order.number, order.item, order.price, order.status],
      })),
    );
    const get = async (number: string) => {
      const [row] = await ctx.ports.db.query({
        sql: "SELECT number, item, price, status FROM orders WHERE number = ?",
        params: [number],
      });
      return row === undefined ? null : v.parse(Order, row);
    };
    return {
      orders: {
        get,
        async refund(number) {
          // One statement decides, so two refunds at once refund once.
          const { changes } = await ctx.ports.db.run({
            sql: "UPDATE orders SET status = 'refunded' WHERE number = ? AND status <> 'refunded'",
            params: [number],
          });
          if (Number(changes) > 0) ctx.log.info("order refunded", { number });
          return { refunded: Number(changes) > 0, order: await get(number) };
        },
      },
    };
  },
});
