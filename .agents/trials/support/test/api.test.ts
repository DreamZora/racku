import { expect, test } from "bun:test";
import { AiAgent } from "racku/ai";
import { bench, stub } from "racku/bench";
import { RackError } from "racku";
import { file, sql } from "./_stubs.ts";

test("api opens chats, refuses what it must, and relays a run as server-sent events", async () => {
  let state: any;
  let finish = (_result: any) => {};
  const assistant = stub(AiAgent, {
    get: () => {
      if (state) return state;
      throw new RackError("AI_AGENT", "no such run", { reason: "unknown_run" });
    },
    start: ({ id }) => {
      state = { version: 1, id, status: "running", messages: [], steps: 0, toolCalls: 0, continues: 0, usage: {} };
      return { id: id as string, status: "running", steps: 0 };
    },
    wait: () => new Promise((resolve) => (finish = resolve)),
  });
  await using api = await bench(file("api"), { needs: { assistant, db: sql() } });
  const request = async (method: string, path: string, body?: unknown) => {
    const answer = await api.call<any>("http", "handle", {
      method,
      url: `http://localhost${path}`,
      headers: [["content-type", "application/json"]],
      params: {},
      body: body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)),
    });
    return { status: answer.status, response: new Response(answer.body) };
  };

  const opened = await request("POST", "/chats");
  expect(opened.status).toBe(201);
  const { id } = (await opened.response.json()) as { id: string };
  expect(await (await request("GET", `/chats/${id}`)).response.json()).toEqual([]);
  expect((await request("GET", "/chats/nope")).status).toBe(404);
  expect((await request("POST", `/chats/${id}/messages`, { text: 1 })).status).toBe(400);
  expect((await request("POST", `/chats/${id}/approvals/a`, {})).status).toBe(400);
  expect((await request("POST", `/chats/${id}/approvals/a`, { approve: true })).status).toBe(409);

  const answering = await request("POST", `/chats/${id}/messages`, { text: "hi" });
  expect(answering.status).toBe(200);
  expect((await request("POST", `/chats/${id}/messages`, { text: "again" })).status).toBe(409);

  const emit = (event: any) => assistant.emit.event({ id, seq: 1, event: event });
  await emit({ type: "model", step: 1, event: { type: "part", index: 0, part: { type: "text", text: "" } } });
  await emit({ type: "model", step: 1, event: { type: "delta", index: 0, field: "text", text: "Hello" } });
  await emit({ type: "tool_start", step: 1, call: { id: "c", name: "lookup_order", input: "{}" } });
  await emit({ type: "end", status: "done" });
  state = { ...state, status: "done" };
  finish({ status: "done", state, usage: {} });
  expect(await answering.response.text()).toBe(
    'data: {"type":"text","text":"Hello"}\n\ndata: {"type":"tool","name":"lookup_order"}\n\ndata: {"type":"done"}\n\n',
  );
});
