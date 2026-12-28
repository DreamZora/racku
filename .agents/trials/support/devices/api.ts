import { type DeviceContext, device, RackError } from "racku";
import { type AgentState, AiAgent } from "racku/ai";
import { Http, httpHandler, Sql } from "racku/std";
import * as v from "valibot";

const needs = { assistant: AiAgent, db: Sql };
const provides = { http: Http };
type Context = DeviceContext<typeof needs, typeof provides, unknown>;

type Event =
  | { type: "text"; text: string }
  | { type: "tool"; name: string }
  | { type: "done" }
  | { type: "approval"; id: string; order: string }
  | { type: "error"; error: string };

const Message = v.object({ text: v.pipe(v.string(), v.minLength(1)) });
const Answer = v.object({ approve: v.boolean() });
const Call = v.object({ order: v.string() });

const WAIT = { timeout: 600_000 };
const encoder = new TextEncoder();

/** The chats whose next run is being started, so that two requests at once can't both start one. */
const starting = new Set<string>();
/** What hears the events of each run that a response is relaying. */
const relays = new Map<string, (event: unknown) => void>();

const reason = (error: unknown) =>
  error instanceof RackError ? (error.data as { reason?: string } | undefined)?.reason : undefined;

/** Makes a call to the assistant, and makes it again when the assistant is being replaced. */
async function again<T>(call: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (reason(error) !== "stopped") throw error;
    }
  }
}

async function runState(ctx: Context, id: string): Promise<AgentState | undefined> {
  try {
    return await again(() => ctx.ports.assistant.get({ id }));
  } catch (error) {
    if (reason(error) === "unknown_run") return undefined; // no message yet
    throw error;
  }
}

/** The approval that a paused run waits for, the first of them. */
function waiting(state: AgentState | undefined): { id: string; call: string; order: string } | undefined {
  if (state?.status !== "paused" || state.held) return undefined;
  const call = state.pending?.find((pending) => pending.status === "approval");
  if (call === undefined) return undefined;
  const { order } = v.parse(Call, JSON.parse(call.runInput ?? call.input));
  // The same while the run waits, and another for every later wait, also for a reused call id.
  const id = Buffer.from(`${state.messages.length}.${call.id}`).toString("base64url");
  return { id, call: call.id, order };
}

const busy = (state: AgentState | undefined) => state?.status === "running" || state?.held === true;

function history(state: AgentState | undefined) {
  const said: { from: "customer" | "assistant"; text: string }[] = [];
  for (const message of state?.messages ?? []) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (text !== "") said.push({ from: message.role === "user" ? "customer" : "assistant", text });
  }
  return said;
}

/**
 * Listens to a run, starts it with `go`, and answers with its events as server-sent events. `go`
 * runs before the response's head, so that its failure is the request's.
 */
async function relay(ctx: Context, id: string, go: () => Promise<unknown>): Promise<Response> {
  const events: Event[] = [];
  let wake = () => {};
  let ended = () => {};
  const end = new Promise<void>((resolve) => {
    ended = resolve;
  });
  let closed = false;
  const push = (event: Event) => {
    if (closed) return;
    events.push(event);
    wake();
  };
  // The indexes of the text parts of the model's answer under way; other parts have text deltas too.
  const texts = new Set<number>();
  const listen = (raw: unknown) => {
    const event = raw as import("racku/ai").AgentEvent;
    if (event.type === "tool_start") push({ type: "tool", name: event.call.name });
    else if (event.type === "end") ended();
    else if (event.type === "model") {
      const piece = event.event;
      if (piece.type === "start") texts.clear();
      else if (piece.type === "part" && piece.part.type === "text") {
        texts.add(piece.index);
        if (piece.part.text !== "") push({ type: "text", text: piece.part.text });
      } else if (piece.type === "delta" && piece.field === "text" && texts.has(piece.index)) {
        push({ type: "text", text: piece.text });
      }
    }
  };
  relays.set(id, listen);
  const forget = () => {
    if (relays.get(id) === listen) relays.delete(id);
  };
  try {
    await go();
  } catch (error) {
    forget();
    throw error;
  }

  const finish = async () => {
    let last: Event = { type: "error", error: "the assistant could not answer" };
    try {
      const result = await again(() => ctx.ports.assistant.wait({ id }, WAIT));
      // The run's events come apart from the call's result: take what is still on its way.
      if (result.status === "done" || result.status === "paused") await Promise.race([end, Bun.sleep(1000)]);
      else await Promise.race([end, Bun.sleep(100)]);
      if (result.status === "done") last = { type: "done" };
      else if (result.status === "paused") {
        const approval = waiting(await runState(ctx, id));
        if (approval) last = { type: "approval", id: approval.id, order: approval.order };
      } else ctx.log.warn("a run ended without an answer", { chat: id, code: result.error?.code });
    } catch (error) {
      ctx.log.warn("a run was lost", { chat: id, code: error instanceof RackError ? error.code : "unknown" });
    }
    forget();
    push(last);
    closed = true;
    wake();
  };
  void finish();

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (events.length === 0 && !closed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      for (const event of events.splice(0)) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      if (closed) controller.close();
    },
    cancel() {
      // The customer left: the run goes on, and its answer is in the chat.
      closed = true;
      forget();
      wake();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

const fail = (status: number, error: string) => Response.json({ error }, { status });

async function readBody<S extends v.GenericSchema>(request: Request, schema: S): Promise<v.InferOutput<S> | undefined> {
  try {
    const parsed = v.safeParse(schema, await request.json());
    return parsed.success ? parsed.output : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the chat's state and starts its next run, one request at a time for each chat. */
async function turn(
  ctx: Context,
  id: string,
  next: (state: AgentState | undefined) => (() => Promise<unknown>) | undefined,
): Promise<Response> {
  if (starting.has(id)) return fail(409, "the chat is busy");
  starting.add(id);
  try {
    const go = next(await runState(ctx, id));
    if (go === undefined) return fail(409, "the chat can't take this now");
    return await relay(ctx, id, () => again(go));
  } finally {
    starting.delete(id);
  }
}

async function handle(ctx: Context, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  // Any web page can send requests to 127.0.0.1.
  if (request.method !== "GET" && origin !== null && origin !== url.origin) return fail(403, "forbidden");
  const [, , id, what, approvalId, rest] = url.pathname.split("/");

  if (id === undefined) {
    if (request.method !== "POST") return fail(405, "method not allowed");
    const chat = crypto.randomUUID();
    await ctx.ports.db.run({ sql: "INSERT INTO chats (id) VALUES (?)", params: [chat] });
    return Response.json({ id: chat }, { status: 201 });
  }
  const [known] = await ctx.ports.db.query({ sql: "SELECT id FROM chats WHERE id = ?", params: [id] });
  if (known === undefined || rest !== undefined) return fail(404, "not found");

  if (what === undefined && request.method === "GET") return Response.json(history(await runState(ctx, id)));
  if (what === "messages" && approvalId === undefined && request.method === "POST") {
    const message = await readBody(request, Message);
    if (!message) return fail(400, "the body needs a text");
    return turn(ctx, id, (state) => {
      if (busy(state) || waiting(state)) return undefined;
      return state
        ? () => ctx.ports.assistant.resume({ id, input: message.text })
        : () => ctx.ports.assistant.start({ id, input: message.text });
    });
  }
  if (what === "approvals" && approvalId !== undefined && request.method === "POST") {
    const answer = await readBody(request, Answer);
    if (!answer) return fail(400, "the body needs an approve");
    return turn(ctx, id, (state) => {
      const approval = waiting(state);
      if (approval?.id !== approvalId) return undefined;
      const decision = answer.approve ? ("allow" as const) : { deny: "The shop refused this refund." };
      return () => ctx.ports.assistant.resume({ id, answers: { [approval.call]: decision } });
    });
  }
  return fail(404, "not found");
}

export default device({
  model: "api",
  needs,
  provides,
  async powerOn(ctx) {
    await ctx.ports.db.run({ sql: "CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY)" });
    ctx.on.assistant.event(({ id, event }) => relays.get(id)?.(event));
    return { http: httpHandler((request) => handle(ctx, request)) };
  },
});
