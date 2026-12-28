/**
 * Runs the app of the AI guide, docs/guides/ai.md, file by file, as the guide shows it: the AI
 * device, which sends requests to a vendor of Anthropic's Messages API, here a fake one; a gateway
 * that answers OpenAI's Chat Completions; an assistant whose agent uses the clock's commands as
 * tools; and a device that asks it for those who come over HTTP. The gateway and the assistant hold
 * the vendor's setting, and pass it with each call. The guide's code on streams, on a store of an
 * agent's runs, and on conversations runs as written too, inside of what each piece needs around it.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#documentation
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#impact
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#cold-swaps
 * @decision .agents/decisions/261203_231022-ai-vendors.md#tests
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { slot } from "racku";
import type { AgentState } from "racku/ai";
import { memkv } from "racku/std";
import { errorOf, ROOT, type TempApp, tempApp, useRacks, waitFor } from "./fixtures/app.ts";
import { typecheck } from "./fixtures/typecheck.ts";

const GUIDE = await Bun.file(join(ROOT, "docs", "guides", "ai.md")).text();

/** The guide's files of the app under gateway/, by path. */
function files(): Map<string, string> {
  const result = new Map<string, string>();
  for (const [, code = ""] of GUIDE.matchAll(/```ts\n([\s\S]*?)```/g)) {
    const path = /^\/\/ (gateway\/[\w./-]+\.ts)\n/.exec(code)?.[1];
    if (path === undefined) continue;
    if (result.has(path)) throw new Error(`${path} appears twice in the guide`);
    result.set(path, code);
  }
  return result;
}

/** The one code block of the guide that holds a text: its imports, and the code below them. */
function block(text: string): { imports: string; code: string } {
  const found = [...GUIDE.matchAll(/```ts\n([\s\S]*?)```/g)]
    .map(([, code = ""]) => code)
    .filter((code) => code.includes(text));
  if (found.length !== 1) throw new Error(`${found.length} blocks of the guide hold "${text}"`);
  const lines = (found[0] as string).split("\n");
  return {
    imports: lines.filter((line) => line.startsWith("import ")).join("\n"),
    code: lines.filter((line) => !line.startsWith("import ")).join("\n"),
  };
}

/** The bytes of a small image, of which a store must keep each one. */
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 255]);

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

let upstream: ReturnType<typeof Bun.serve>;
const reply = (content: unknown[], stop: string) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 12, output_tokens: 6 },
});
const SSE = { headers: { "content-type": "text/event-stream" } };
const sseOf = (events: ({ type: string } & Record<string, unknown>)[]) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const begins = [
  { type: "message_start", message: { ...reply([], ""), stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "A greeting, I guess." },
  },
];
/** An answer with reasoning before its text. */
const THINKS = sseOf([
  ...begins,
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  ...["Good ", "morning."].map((text) => ({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text },
  })),
  { type: "content_block_stop", index: 1 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 9 },
  },
  { type: "message_stop" },
]);
/** An answer that a vendor's error ends. */
const FAILS = sseOf([
  ...begins,
  { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
]);
beforeAll(() => {
  // A fake of Anthropic's Messages API: a tool call when the assistant has tools, and an answer.
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      // The setting's URL is the vendor's, to which the version prefix and the path go.
      // @decision .agents/decisions/261203_194801-ai-endpoints.md#endpoints
      if (new URL(request.url).pathname !== "/v1/messages") {
        return Response.json(
          { type: "error", error: { type: "not_found_error", message: "Not found" } },
          { status: 404 },
        );
      }
      const body = (await request.json()) as {
        tools?: { name: string }[];
        messages: { content: string | { type: string; content?: string | { text: string }[] }[] }[];
        stream?: boolean;
      };
      const last = body.messages.at(-1)?.content;
      const result = Array.isArray(last)
        ? last.find((part) => part.type === "tool_result")
        : undefined;
      const asked = JSON.stringify(last);
      if (result === undefined && asked.includes("Slowly")) await Bun.sleep(500);
      let message: unknown;
      if (result !== undefined) {
        // Anthropic's writer sends a result of one plain text part as a string.
        const time =
          typeof result.content === "string" ? result.content : (result.content?.[0]?.text ?? "");
        message = reply([{ type: "text", text: `It is ${time}.` }], "end_turn");
      } else if (body.tools?.some((tool) => tool.name === "clock_now")) {
        message = reply(
          [{ type: "tool_use", id: "toolu_1", name: "clock_now", input: {} }],
          "tool_use",
        );
      } else {
        message = reply([{ type: "text", text: "Hello! How can I help?" }], "end_turn");
      }
      if (body.stream !== true) return Response.json(message);
      if (asked.includes("Think")) return new Response(THINKS, SSE);
      if (asked.includes("Fail")) return new Response(FAILS, SSE);
      const events = [
        {
          type: "message_start",
          message: { ...(message as object), content: [], stop_reason: null },
        },
        ...(message as { content: Record<string, unknown>[] }).content.flatMap((block, index) => [
          {
            type: "content_block_start",
            index,
            content_block:
              block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} },
          },
          block.type === "text"
            ? {
                type: "content_block_delta",
                index,
                delta: { type: "text_delta", text: block.text },
              }
            : {
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: "{}" },
              },
          { type: "content_block_stop", index },
        ]),
        {
          type: "message_delta",
          delta: {
            stop_reason: (message as { stop_reason: string }).stop_reason,
            stop_sequence: null,
          },
          usage: { output_tokens: 6 },
        },
        { type: "message_stop" },
      ];
      return new Response(sseOf(events), SSE);
    },
  });
});
afterAll(() => upstream.stop(true));

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = server;
  await server.stop();
  return port as number;
}

// @doc docs/guides/ai.md#a-gateway-device
// @doc docs/guides/ai.md#an-agent-device
// @doc docs/guides/ai.md#the-chat-connector
test("the gateway and the assistant of the AI guide run as written", async () => {
  const sources = files();
  expect([...sources.keys()].sort()).toEqual([
    "gateway/devices/ask.ts",
    "gateway/devices/assistant.ts",
    "gateway/devices/clock.ts",
    "gateway/devices/gateway.ts",
    "gateway/rack.ts",
  ]);
  expect(await typecheck(sources)).toBe("");
  const app = await tempApp();
  apps.push(app);
  const port = String(await freePort());
  for (const [path, code] of sources) {
    await app.write(
      path,
      code.replaceAll("https://api.anthropic.com", upstream.url.origin).replaceAll("3000", port),
    );
  }
  await app.write(
    "main.ts",
    `import { start } from "racku";
import manifest from "./gateway/rack.ts";

const running = await start(manifest, { baseDir: import.meta.dir + "/gateway" });
try {
  const chat = await fetch("http://127.0.0.1:${port}/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
  });
  console.log(JSON.stringify(await chat.json()));
  const agent = await fetch("http://127.0.0.1:${port}/v1/agent", {
    method: "POST",
    body: JSON.stringify({ input: "What time is it?" }),
  });
  console.log(JSON.stringify(await agent.json()));
  // While the assistant is replaced in the middle of an answer, others ask it too.
  const ask = async (input: string) => {
    const response = await fetch("http://127.0.0.1:${port}/v1/agent", {
      method: "POST",
      body: JSON.stringify({ input }),
    });
    const answer = await response.text();
    return [response.status, /is stopped|"status":"done"/.exec(answer)?.[0]];
  };
  const waiting = ask("Slowly, what time is it?");
  await Bun.sleep(200);
  const swapped = running.swap("assistant");
  await Bun.sleep(50);
  const others = await Promise.all([ask("What time is it?"), ask("What time is it?")]);
  await swapped;
  const runs = await running.call("assistant.agent", "list", undefined) as { id: string }[];
  const ends = runs.map(({ id }) => running.call("assistant.agent", "wait", { id }));
  const statuses = ((await Promise.all(ends)) as { status: string }[]).map(({ status }) => status);
  const mode = running.history("assistant").at(-1)?.mode;
  console.log(JSON.stringify({ mode, waiting: await waiting, others, runs: statuses }));
} finally {
  await running.stop();
}
`,
  );
  const run = Bun.spawn([process.execPath, "main.ts"], {
    cwd: app.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  const [chat, agent, swap] = stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  expect(chat).toMatchObject({
    object: "chat.completion",
    choices: [
      { message: { role: "assistant", content: "Hello! How can I help?" }, finish_reason: "stop" },
    ],
  });
  expect(agent.status).toBe("done");
  expect(agent.text).toMatch(/^It is \d{4}-\d{2}-\d{2}T/);
  // The calls that came meanwhile waited for the next instance, and so did the request whose run
  // the old one held.
  expect(swap).toEqual({
    mode: "cold",
    waiting: [200, '"status":"done"'],
    others: [
      [200, '"status":"done"'],
      [200, '"status":"done"'],
    ],
    runs: ["done", "done", "done", "done"],
  });
}, 60_000);

/** Runs a file of an app, and gives what it writes to its standard output, line by line. */
async function linesOf(app: TempApp, file: string): Promise<string[]> {
  const run = Bun.spawn([process.execPath, file], {
    cwd: app.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
  return stdout.trimEnd().split("\n");
}

// @doc docs/guides/ai.md#streams
test("the guide's reader of a stream prints the text without the reasoning, and its collector answers a client that doesn't stream", async () => {
  const main = `import {
  type AiVendor, type ChatRequest, collectChat, streamChat, writeChatResponse, writeError,
} from "racku/ai";

const vendor: AiVendor = { api: "anthropic.messages", url: "${upstream.url.origin}", key: "k" };
const ask = (text: string): ChatRequest => ({
  model: "claude-opus-5-5",
  maxOutputTokens: 64,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});
async function print(request: ChatRequest): Promise<void> {
${block("const texts = new Set").code}}
async function answer(request: ChatRequest): Promise<Response> {
${block("collectChat();").code}}
await print(ask("Think, and greet me"));
console.log();
for (const text of ["Think, and greet me", "Fail"]) {
  const response = await answer(ask(text));
  console.log(JSON.stringify([response.status, await response.json()]));
}
`;
  expect(await typecheck(new Map([["main.ts", main]]))).toBe("");
  const app = await tempApp();
  apps.push(app);
  await app.write("main.ts", main);
  const [printed, whole, failed] = await linesOf(app, "main.ts");
  expect(printed).toBe("Good morning.");
  expect(JSON.parse(whole ?? "")).toMatchObject([
    200,
    { choices: [{ message: { content: "Good morning." }, finish_reason: "stop" }] },
  ]);
  expect(JSON.parse(failed ?? "")).toMatchObject([503, { error: { message: "Overloaded" } }]);
}, 60_000);

/** A device that hosts an agent, whose model repeats all that the user said, with the guide's store. */
const assistantOf = ({
  imports,
  code,
}: ReturnType<typeof block>) => `import { device } from "racku";
import { type AgentHost, AiAgent, agent, agentHost, type ChatModel } from "racku/ai";
import { Kv } from "racku/std";
${imports}

const model: ChatModel = {
  complete: async ({ messages }) => {
    const said = messages.flatMap((message) =>
      "role" in message && message.role === "user"
        ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        : [],
    );
    return { choices: [{ content: [{ type: "text", text: said.join(" ") }], stopReason: "end" }] };
  },
};
let host: AgentHost | undefined;
export default device({
  model: "assistant",
  swap: "cold",
  needs: { kv: Kv },
  provides: { agent: AiAgent },
  powerOn: (ctx) => {
${code}
    host = agentHost(agent({ model }), { store, maxEnded: 2, log: ctx.log.warn });
    return { agent: host.port };
  },
  activate: () => host?.start(),
  deactivate: () => host?.stop(),
});
`;

describe("what the guide's agent keeps", () => {
  const startRack = useRacks();

  /** Starts a rack of the files of an app's devices, from the bottom up, above a store. */
  const startApp = async (files: Record<string, string>) => {
    expect(await typecheck(new Map(Object.entries(files)))).toBe("");
    const app = await tempApp();
    apps.push(app);
    for (const [path, code] of Object.entries(files)) await app.write(path, code);
    const devices = Object.keys(files).map((path, at) => [at + 2, slot(`./${path}`)]);
    const slots = { 1: memkv(), ...Object.fromEntries(devices) };
    return (await startRack({ slots }, { baseDir: app.dir })).running;
  };

  // @doc docs/guides/ai.md#an-agent-device
  test("the guide's store keeps the runs of an agent across a restart of its device, the bytes of an image too, and lets an ended run go that gives way", async () => {
    const running = await startApp({
      "devices/assistant.ts": assistantOf(block("const store: AgentStore")),
    });
    const call = (member: string, input: unknown) =>
      running.call("assistant.agent", member, input) as Promise<AgentState>;
    const image = { type: "image", source: { type: "data", data: PNG, mediaType: "image/png" } };
    const input = [image, { type: "text", text: "What is this?" }];
    await call("start", { id: "look", input });
    await call("wait", { id: "look" });
    const before = await call("get", { id: "look" });
    await running.restart("assistant");
    const after = await call("get", { id: "look" });
    expect(after).toEqual(before);
    expect(after.messages).toEqual([
      { role: "user", content: input },
      { role: "assistant", content: [{ type: "text", text: "What is this?" }] },
    ] as AgentState["messages"]);
    for (const id of ["second", "third"]) {
      await call("start", { id, input: id });
      await call("wait", { id });
    }
    const kept = await waitFor(async () => {
      const keys = (await running.call("memkv.kv", "keys", "run/")) as string[];
      return keys.length === 2 ? keys.sort() : undefined;
    });
    expect(kept).toEqual(["run/second", "run/third"]);
  }, 30_000);

  // @doc docs/guides/ai.md#conversations
  test("a conversation goes on in the runs that the guide's app starts with its messages, and in the one run that it resumes", async () => {
    const turn = block("async function turn(");
    const resumed = block("await assistant.resume({ id, input:");
    const running = await startApp({
      "devices/assistant.ts": assistantOf(block("const store: AgentStore")),
      "devices/app.ts": `import { connector, device, rpc } from "racku";
import { AiAgent } from "racku/ai";
import * as v from "valibot";
${turn.imports}

const App = connector("demo.app/v1", {
  turns: rpc(v.array(v.string()), v.any()),
  resumed: rpc(v.undefined(), v.any()),
});
export default device({
  model: "app",
  needs: { assistant: AiAgent },
  provides: { app: App },
  powerOn: (ctx) => {
    const { assistant } = ctx.ports;
${turn.code}
    return {
      app: {
        turns: async (texts) => {
          let said: ChatMessage[] = [];
          const answers: unknown[] = [];
          for (const text of texts) {
            const result = await turn(said, text);
            said = result.said;
            answers.push(result.answer);
          }
          return { answers, roles: said.map(({ role }) => role) };
        },
        resumed: async () => {
${resumed.code}
          return { id, text };
        },
      },
    };
  },
});
`,
    });
    const said = ["My name is Ada.", "What is my name?", "And yours?"];
    expect(await running.call("app.app", "turns", said)).toEqual({
      answers: [said[0], said.slice(0, 2).join(" "), said.join(" ")],
      roles: ["user", "assistant", "user", "assistant", "user", "assistant"],
    });
    const { id, text } = (await running.call("app.app", "resumed", undefined)) as {
      id: string;
      text: string;
    };
    expect(text).toBe("My name is Ada. What is my name?");
    // Its conversation gives way to those whose last turn ended later, as the guide says.
    for (const next of ["one", "two"]) {
      const input = { id: next, input: next };
      await running.call("assistant.agent", "start", input);
      await running.call("assistant.agent", "wait", { id: next });
    }
    const gone = await waitFor(async () => {
      const error = await errorOf(running.call("assistant.agent", "resume", { id, input: "?" }));
      return error.code === "AI_AGENT" ? error : undefined;
    });
    expect((gone.data as { reason: string }).reason).toBe("unknown_run");
  }, 30_000);
});
