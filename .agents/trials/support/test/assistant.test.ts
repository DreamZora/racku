import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { bench, stub } from "racku/bench";
import { Orders } from "../connectors.ts";
import { ai, baseDir, file, sql, text, toolCall } from "./_stubs.ts";

const order = { number: "1001", item: "Teapot", price: 34.5, status: "delivered" };

test("assistant waits for the shop before a refund, and keeps its chats across a swap and a restart", async () => {
  using base = baseDir();
  const db = new Database(":memory:");
  let refunds = 0;
  await using assistant = await bench(file("assistant"), {
    baseDir: base.dir,
    needs: {
      ai: ai(({ request }) => {
        const last = request.messages.at(-1);
        if (last.content[0].type === "tool_result") return text("Refunded.");
        return last.content[0].text.startsWith("refund") ? toolCall("refund_order", { order: "1001" }) : text("Hi");
      }),
      orders: stub(Orders, {
        get: () => order,
        refund: () => {
          refunds++;
          return { refunded: true, order: { ...order, status: "refunded" } };
        },
      }),
      db: sql(db),
    },
  });
  const wait = () => assistant.call<any>("agent", "wait", { id: "chat" });

  await assistant.call("agent", "start", { id: "chat", input: "refund 1001" });
  const paused = await wait();
  expect(paused.status).toBe("paused");
  expect(paused.pending[0]).toMatchObject({ name: "refund_order", status: "approval" });
  expect(refunds).toBe(0);

  await assistant.swap();
  await assistant.restart();
  await assistant.call("agent", "resume", { id: "chat", answers: { [paused.pending[0].id]: "allow" } });
  expect(await wait()).toMatchObject({ status: "done", text: "Refunded." });
  expect(refunds).toBe(1);
  expect(assistant.needs.ai.calls.at(-1)?.input).toMatchObject({ vendor: { api: "openai.chat", model: "test" } });

  // A run that a kill cut off ends at the next start, so that its chat takes the next message.
  db.run("UPDATE runs SET state = json_set(state, '$.status', 'running')");
  await assistant.restart();
  expect(await assistant.call<any>("agent", "get", { id: "chat" })).toMatchObject({ status: "cancelled" });
  await assistant.call("agent", "resume", { id: "chat", input: "hello" });
  expect(await wait()).toMatchObject({ status: "done", text: "Hi" });
});
