// Stand-ins of Anthropic's Messages API and of OpenAI's Chat Completions, without racku. Like a
// model, they know of the shop's tools only what each request says. What they do follows from the
// words of the customer's last message.

type Json = Record<string, any>;

export interface Received {
  api: "anthropic" | "openai";
  model: string;
  key: string;
  body: Json;
  /** The customer's and the assistant's texts, oldest first. */
  said: string[];
}

interface Tool {
  name: string;
  description: string;
  parameters: Json;
}

type Plan =
  | { kind: "text"; pieces: string[]; wait: number }
  | { kind: "calls"; calls: { name: string; input: Json }[] }
  | { kind: "error" }
  | { kind: "silent"; piece?: string };

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part.type === "text" ? part.text : "")).join("")
      : "";

function plan(api: Received["api"], body: Json): Plan {
  const messages: Json[] = body.messages;
  const last = messages.at(-1) as Json;
  const results =
    api === "openai"
      ? last.role === "tool"
        ? messages.slice(messages.findLastIndex((m) => m.role !== "tool") + 1).map((m) => textOf(m.content))
        : []
      : Array.isArray(last.content)
        ? last.content.filter((p: Json) => p.type === "tool_result").map((p: Json) => textOf(p.content))
        : [];
  const system = api === "openai" ? textOf(messages.find((m) => m.role === "system")?.content) : textOf(body.system);
  const greeting = /Greet the customer with: (\S+)/.exec(system)?.[1] ?? "";
  if (results.length > 0) return { kind: "text", pieces: ["Result: ", results.join(" and ")], wait: 20 };

  const text = textOf(last.content);
  if (text.includes("please fail")) return { kind: "error" };
  if (text.includes("go silent")) return { kind: "silent", piece: "Let me" };
  if (text.includes("never answer")) return { kind: "silent" };

  const tools: Tool[] = (body.tools ?? []).map((tool: Json) =>
    api === "openai"
      ? {
          name: tool.function.name,
          description: tool.function.description ?? "",
          parameters: tool.function.parameters ?? {},
        }
      : { name: tool.name, description: tool.description ?? "", parameters: tool.input_schema ?? {} },
  );
  const numbers = text.match(/\d{4}/g) ?? [];
  const wanted = text.startsWith("refund") ? /^refunds/i : text.startsWith("where is") ? /^looks up/i : undefined;
  const tool = wanted && tools.find((t) => wanted.test(t.description));
  if (tool && numbers.length > 0) {
    const [parameter] = Object.keys(tool.parameters.properties ?? {});
    return { kind: "calls", calls: numbers.map((n) => ({ name: tool.name, input: { [parameter as string]: n } })) };
  }
  // A long answer: 40 pieces over 20 s.
  if (text.includes("long story")) {
    return { kind: "text", pieces: Array.from({ length: 40 }, (_, i) => `word${i} `), wait: 500 };
  }
  return { kind: "text", pieces: [`${greeting} ${api} heard `, `"${text}"`], wait: 100 };
}

let ids = 0;
const sse = (data: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

/** The events of a streamed answer, each with the pause before it. */
function* events(api: Received["api"], model: string, answer: Extract<Plan, { kind: "text" | "calls" }>) {
  const stop = answer.kind === "calls";
  if (api === "anthropic") {
    const event = (data: Json, wait = 0) => [sse(data, data.type), wait] as const;
    yield event({
      type: "message_start",
      message: {
        id: `msg_${++ids}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    if (answer.kind === "text") {
      yield event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      for (const [i, text] of answer.pieces.entries()) {
        yield event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, i ? answer.wait : 0);
      }
      yield event({ type: "content_block_stop", index: 0 });
    } else {
      for (const [index, call] of answer.calls.entries()) {
        const block = { type: "tool_use", id: `toolu_${++ids}`, name: call.name, input: {} };
        yield event({ type: "content_block_start", index, content_block: block });
        const delta = { type: "input_json_delta", partial_json: JSON.stringify(call.input) };
        yield event({ type: "content_block_delta", index, delta });
        yield event({ type: "content_block_stop", index });
      }
    }
    yield event({
      type: "message_delta",
      delta: { stop_reason: stop ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    yield event({ type: "message_stop" });
    return;
  }
  const id = `chatcmpl-${++ids}`;
  const chunk = (delta: Json, finish: string | null = null, wait = 0) =>
    [
      sse({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] }),
      wait,
    ] as const;
  yield chunk({ role: "assistant", content: "" });
  if (answer.kind === "text") {
    for (const [i, content] of answer.pieces.entries()) yield chunk({ content }, null, i ? answer.wait : 0);
  } else {
    for (const [index, call] of answer.calls.entries()) {
      const fn = { name: call.name, arguments: JSON.stringify(call.input) };
      yield chunk({ tool_calls: [{ index, id: `call_${++ids}`, type: "function", function: fn }] });
    }
  }
  yield chunk({}, stop ? "tool_calls" : "stop");
  yield ["data: [DONE]\n\n", 0] as const;
}

function whole(api: Received["api"], model: string, answer: Extract<Plan, { kind: "text" | "calls" }>): Json {
  const text = answer.kind === "text" ? answer.pieces.join("") : "";
  if (api === "anthropic") {
    return {
      id: `msg_${++ids}`,
      type: "message",
      role: "assistant",
      model,
      content:
        answer.kind === "text"
          ? [{ type: "text", text }]
          : answer.calls.map((c) => ({ type: "tool_use", id: `toolu_${++ids}`, name: c.name, input: c.input })),
      stop_reason: answer.kind === "text" ? "end_turn" : "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  const message =
    answer.kind === "text"
      ? { role: "assistant", content: text }
      : {
          role: "assistant",
          content: null,
          tool_calls: answer.calls.map((c) => ({
            id: `call_${++ids}`,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.input) },
          })),
        };
  return {
    id: `chatcmpl-${++ids}`,
    object: "chat.completion",
    created: 1,
    model,
    choices: [{ index: 0, message, finish_reason: answer.kind === "text" ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

export function standIn(api: Received["api"]) {
  const received: Received[] = [];
  const path = api === "anthropic" ? "/v1/messages" : "/v1/chat/completions";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      if (new URL(request.url).pathname !== path) return new Response("not found", { status: 404 });
      const body = (await request.json()) as Json;
      const key = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
      const said = (body.messages as Json[])
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => textOf(m.content))
        .filter((t) => t !== "");
      received.push({ api, model: body.model, key, body, said });
      const answer = plan(api, body);
      if (answer.kind === "error") {
        const message = `the key ${key} has no credit left`;
        return Response.json(
          api === "anthropic"
            ? { type: "error", error: { type: "api_error", message } }
            : { error: { message, type: "server_error", param: null, code: null } },
          { status: 500 },
        );
      }
      if (answer.kind === "silent" && (answer.piece === undefined || !body.stream)) {
        await Bun.sleep(60_000);
        return new Response(null, { status: 500 });
      }
      const headers = { "content-type": "text/event-stream" };
      if (answer.kind === "silent") {
        const some = [...events(api, body.model, { kind: "text", pieces: [answer.piece as string], wait: 0 })];
        return new Response(
          new ReadableStream({
            start(controller) {
              // The start, the block, and one piece; then nothing.
              for (const [chunk] of some.slice(0, api === "anthropic" ? 3 : 2)) {
                controller.enqueue(new TextEncoder().encode(chunk));
              }
            },
          }),
          { headers },
        );
      }
      if (!body.stream) return Response.json(whole(api, body.model, answer));
      const rest = events(api, body.model, answer);
      return new Response(
        new ReadableStream({
          async pull(controller) {
            const next = rest.next();
            if (next.done) return controller.close();
            const [chunk, wait] = next.value;
            if (wait) await Bun.sleep(wait);
            controller.enqueue(new TextEncoder().encode(chunk));
          },
        }),
        { headers },
      );
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}`, received };
}
