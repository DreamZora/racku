import { device } from "racku";
import {
  type AgentHost,
  type AgentState,
  type AgentStore,
  AgentStateSchema,
  AiAgent,
  AiChat,
  agent,
  agentHost,
  type ChatModel,
} from "racku/ai";
import { Sql } from "racku/std";
import * as v from "valibot";
import { Orders } from "../connectors.ts";
import { modelClient } from "./_model.ts";

/** How the assistant greets and behaves. */
const SYSTEM = [
  "You are the assistant of a shop, and answer its customers.",
  "Look an order up by the number that the customer names before you say anything about it.",
  "Refund an order only when the customer asks for it. The shop approves each refund.",
  "Greet the customer with: Hello!",
].join(" ");

const Input = v.object({ order: v.string() });
const PARAMETERS = {
  type: "object",
  properties: { order: { type: "string", description: "The order's number" } },
  required: ["order"],
};

let host: AgentHost | undefined;

export default device({
  model: "assistant",
  // A run is never in two instances at once, and calls wait while the runs stop.
  swap: "cold",
  needs: { ai: AiChat, orders: Orders, db: Sql },
  provides: { agent: AiAgent },

  async powerOn(ctx) {
    const { db, orders } = ctx.ports;
    await db.run({ sql: "CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, state TEXT NOT NULL)" });
    // A run that is still `running` in the store was cut off by a crash or a kill: nobody hears its
    // answer any more, so it ends here, and its chat takes the next message.
    await db.run({
      sql: "UPDATE runs SET state = json_set(state, '$.status', 'cancelled') WHERE json_extract(state, '$.status') = 'running'",
    });
    const store: AgentStore = {
      async get(id) {
        const [row] = await db.query({ sql: "SELECT state FROM runs WHERE id = ?", params: [id] });
        if (row === undefined) return undefined;
        return v.parse(AgentStateSchema, JSON.parse(String(row.state))) as AgentState;
      },
      async set(id, state) {
        await db.run({
          sql: "INSERT INTO runs (id, state) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state",
          params: [id, JSON.stringify(state)],
        });
      },
      async delete(id) {
        await db.run({ sql: "DELETE FROM runs WHERE id = ?", params: [id] });
      },
      async list() {
        return (await db.query({ sql: "SELECT id FROM runs" })).map((row) => String(row.id));
      },
    };
    // model.json is read at each model call, so a change takes effect with the next one.
    const model: ChatModel = {
      complete: (request, options) => modelClient(ctx.ports.ai, ctx.baseDir).complete(request, options),
      stream: (request, options) => modelClient(ctx.ports.ai, ctx.baseDir).stream(request, options),
    };
    host = agentHost(
      agent({
        model,
        system: SYSTEM,
        request: { maxOutputTokens: 4096 },
        // A failed model call ends the message at once: the customer hears of it in time.
        limits: { retries: [] },
        tools: [
          {
            name: "lookup_order",
            description: "Looks up an order of the shop by its number",
            input: Input,
            parameters: PARAMETERS,
            run: async (input) => (await orders.get((input as v.InferOutput<typeof Input>).order)) ?? "no such order",
          },
          {
            name: "refund_order",
            description: "Refunds an order of the shop by its number, once the shop approves",
            input: Input,
            parameters: PARAMETERS,
            // Only a refund that can happen waits for the shop.
            approval: async (input) => {
              const order = await orders.get((input as v.InferOutput<typeof Input>).order);
              return order !== null && order.status !== "refunded";
            },
            run: async (input) => {
              const { refunded, order } = await orders.refund((input as v.InferOutput<typeof Input>).order);
              if (order === null) return "no such order";
              return refunded ? { refunded: true, order } : { refunded: false, reason: "refunded already" };
            },
          },
        ],
      }),
      {
        store,
        // Every chat is a run, which waits or has ended between messages: none may give way.
        maxRuns: Number.MAX_SAFE_INTEGER,
        maxEnded: Number.MAX_SAFE_INTEGER,
        // The text of the answers travels in the model's events.
        events: "all",
        // Longer than the longest answer, 20 s, so that a swap lets it end.
        stopTimeout: 24_000,
        emit: (event) => ctx.emit.agent.event(event),
        log: ctx.log.warn,
      },
    );
    return { agent: host.port };
  },
  activate: () => host?.start(),
  deactivate: () => host?.stop(),
  snapshot: () => host?.snapshot(),
  restore: (_ctx, state) => host?.restore(state),
});
