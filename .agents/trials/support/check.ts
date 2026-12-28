// The app as a whole, against stand-ins of both APIs on this machine. It runs a copy of the app
// under scratch/, so that the app's own files, its model.json and its data, stay as they are.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { standIn } from "./standins.ts";

const app = import.meta.dir;
const dir = join(app, "scratch", `check-${process.pid}`);
const rack = join(app, "node_modules/.bin/rack");

const KEYS = { anthropic: "sk-ant-check-7f3a9c", openai: "sk-oai-check-b41e02" };
const apis = { anthropic: standIn("anthropic"), openai: standIn("openai") };

const answers: string[] = []; // every byte that the app answered
let printed = ""; // every byte that the app printed
let child: ReturnType<typeof Bun.spawn> | undefined;
let base = "";

function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(what);
}
const same = (a: unknown, b: unknown, what: string) =>
  check(JSON.stringify(a) === JSON.stringify(b), `${what}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);

async function useModel(api: "anthropic" | "openai", model = `model-${api}`) {
  await Bun.write(join(dir, "model.json"), JSON.stringify({ api, url: apis[api].url, key: KEYS[api], model }));
}

async function startApp() {
  const started = Promise.withResolvers<void>();
  const spawned = Bun.spawn([process.execPath, rack, "start", "--log", "json"], {
    cwd: dir,
    env: { ...process.env, PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
  });
  child = spawned;
  let port = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    let line = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      printed += text;
      const lines = (line + text).split("\n");
      line = lines.pop() as string;
      for (const each of lines) {
        const url = /"url":"(http:\/\/127\.0\.0\.1:(\d+)\/?)"/.exec(each);
        if (url && each.includes("listening")) port = url[2] as string;
        if (each.includes('rack support started"')) started.resolve();
      }
    }
  };
  void read(spawned.stdout);
  void read(spawned.stderr);
  void spawned.exited.then(() => started.reject(new Error("the app exited before it had started")));
  await Promise.race([
    started.promise,
    Bun.sleep(30_000).then(() => Promise.reject(new Error("the app didn't start within 30 s"))),
  ]);
  check(port, "the app's log names no port");
  base = `http://127.0.0.1:${port}`;
}

async function stopApp(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
  if (!child) return;
  child.kill(signal);
  const killer = setTimeout(() => child?.kill("SIGKILL"), 15_000);
  await child.exited;
  clearTimeout(killer);
  child = undefined;
}

async function request(method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  answers.push(text);
  return { status: response.status, text, json: () => JSON.parse(text) };
}

const open = async () => (await request("POST", "/chats")).json().id as string;
const historyOf = async (chat: string) => (await request("GET", `/chats/${chat}`)).json();

/** Sends a request whose answer is server-sent events, and collects them as they come. */
async function events(path: string, body: unknown, onEvent?: (event: any) => void) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (response.status !== 200) {
    const text = await response.text();
    answers.push(text);
    throw new Error(`POST ${path}: ${response.status} ${text}`);
  }
  check(response.headers.get("content-type")?.startsWith("text/event-stream"), "no server-sent events");
  const got: any[] = [];
  const times: number[] = [];
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    const text = decoder.decode(chunk, { stream: true });
    answers.push(text);
    const blocks = (rest + text).split("\n\n");
    rest = blocks.pop() as string;
    for (const block of blocks) {
      check(block.startsWith("data: "), `not a data line: ${block}`);
      const event = JSON.parse(block.slice(6));
      got.push(event);
      times.push(performance.now());
      onEvent?.(event);
    }
  }
  return {
    events: got,
    times,
    text: got.map((e) => (e.type === "text" ? e.text : "")).join(""),
    last: got.at(-1),
    tools: got.filter((e) => e.type === "tool").map((e) => e.name),
  };
}
const say = (chat: string, text: string, onEvent?: (event: any) => void) =>
  events(`/chats/${chat}/messages`, { text }, onEvent);
const approve = (chat: string, approval: string, yes: boolean) =>
  events(`/chats/${chat}/approvals/${approval}`, { approve: yes });

const refunds = () => printed.split("\n").filter((line) => line.includes('"order refunded"'));
const refundsOf = (order: string) => refunds().filter((line) => line.includes(`"${order}"`)).length;
const LONG = Array.from({ length: 40 }, (_, i) => `word${i} `).join("");

async function chats() {
  console.log("an answer arrives in pieces, and the chat shows what was said");
  const chat = await open();
  const first = await say(chat, "good morning");
  same(first.last, { type: "done" }, "the last event");
  check(first.events.length >= 3, "the answer didn't arrive in pieces");
  same(first.text, 'Hello! anthropic heard "good morning"', "the answer");
  same(
    await historyOf(chat),
    [
      { from: "customer", text: "good morning" },
      { from: "assistant", text: first.text },
    ],
    "the history",
  );
  same((await request("GET", "/chats/nope")).status, 404, "an unknown chat");
  same((await request("POST", "/chats/nope/messages", { text: "hi" })).status, 404, "a message to an unknown chat");
  same((await request("POST", `/chats/${chat}/messages`, { text: 5 })).status, 400, "a text that is a number");
  same((await request("POST", `/chats/${chat}/messages`, "{")).status, 400, "a body that isn't JSON");
  same((await request("POST", `/chats/${chat}/approvals/x`, { approve: "yes" })).status, 400, "a bad approve");
  same((await request("POST", `/chats/${chat}/approvals/x`, { approve: true })).status, 409, "no such approval");

  console.log("the assistant looks up an order");
  const looked = await say(chat, "where is 1002?");
  same(looked.tools, ["lookup_order"], "the tools");
  check(looked.text.includes("Wool blanket"), `the lookup: ${looked.text}`);
  same(looked.last, { type: "done" }, "the last event");

  console.log("a refund waits for the shop: refused, then approved, sent twice");
  const refused = await say(chat, "refund 1003");
  same([refused.last.type, refused.last.order], ["approval", "1003"], "the approval");
  same((await request("POST", `/chats/${chat}/messages`, { text: "hello?" })).status, 409, "a message while waiting");
  const no = await approve(chat, refused.last.id, false);
  same(no.last, { type: "done" }, "the answer to a refusal");
  same(refundsOf("1003"), 0, "refunds after a refusal");
  const asked = await say(chat, "refund 1003");
  check(asked.last.type === "approval" && asked.last.id !== refused.last.id, "no new approval");
  const twice = await Promise.allSettled([approve(chat, asked.last.id, true), approve(chat, asked.last.id, true)]);
  same(twice.map((r) => r.status).sort(), ["fulfilled", "rejected"], "an approval sent twice at once");
  same((await request("POST", `/chats/${chat}/approvals/${asked.last.id}`, { approve: true })).status, 409, "again");
  same(refundsOf("1003"), 1, "refunds after the approval");
  const again = await say(chat, "refund 1003");
  same(again.last, { type: "done" }, "a refund of a refunded order");
  same(refundsOf("1003"), 1, "refunds after another request");

  console.log("two refunds in one message, and the same refund in two chats at once");
  const two = await say(chat, "refund 1005 and 1007");
  same(two.last.order, "1005", "the first approval");
  const second = await approve(chat, two.last.id, true);
  same([second.last.type, second.last.order], ["approval", "1007"], "the second approval");
  same((await approve(chat, second.last.id, true)).last, { type: "done" }, "after both approvals");
  same([refundsOf("1005"), refundsOf("1007")], [1, 1], "the two refunds");
  const [a, b] = [await open(), await open()];
  const [ra, rb] = await Promise.all([say(a, "refund 1009"), say(b, "refund 1009")]);
  await Promise.all([approve(a, ra.last.id, true), approve(b, rb.last.id, true)]);
  same(refundsOf("1009"), 1, "refunds of an order approved in two chats at once");

  console.log("another model, of the other API, in the middle of a chat");
  await useModel("openai");
  const other = await say(chat, "and now?");
  same(other.text, 'Hello! openai heard "and now?"', "the other API's answer");
  const got = apis.openai.received.at(-1)!;
  same(got.model, "model-openai", "the model's name");
  check(got.said.includes("good morning") && got.said.includes(first.text), "it hasn't got what was said before");
  const back = await say(chat, "where is 1001?");
  check(back.text.includes("Teapot") && back.last.type === "done", "a lookup through the other API");
  await useModel("anthropic", "another-model");
  await say(chat, "once more");
  same(apis.anthropic.received.at(-1)!.model, "another-model", "a changed model name");
  await useModel("anthropic");
  return { chat, first };
}

async function completions() {
  for (const api of ["anthropic", "openai"] as const) {
    console.log(`/v1/chat/completions with the ${api} API behind it`);
    await useModel(api);
    const messages = [{ role: "user", content: "hi there" }];
    const post = (body: unknown) => request("POST", "/v1/chat/completions", body);

    const whole = await post({ model: "anything", messages });
    same(whole.status, 200, "a whole answer");
    same(whole.json().object, "chat.completion", "the object");
    same(whole.json().choices[0].message.content, ` ${api} heard "hi there"`, "the content");
    same(whole.json().choices[0].finish_reason, "stop", "the finish reason");
    same(apis[api].received.at(-1)!.body.tools, undefined, "the shop's tools");

    const streamed = await post({ messages, stream: true });
    same(streamed.status, 200, "a streamed answer");
    const lines = streamed.text.split("\n\n").filter(Boolean);
    same(lines.at(-1), "data: [DONE]", "the end of the stream");
    const chunks = lines.slice(0, -1).map((line) => JSON.parse(line.slice(6)));
    same(chunks.map((c) => c.choices[0]?.delta.content ?? "").join(""), ` ${api} heard "hi there"`, "the pieces");
    check(chunks.every((c) => c.object === "chat.completion.chunk"), "not chunks");

    for (const bad of ["{", {}, { messages: [] }, { messages: "hi" }, { messages: [{ role: "nobody" }] }]) {
      const answer = await post(bad);
      same(answer.status, 400, `the body ${JSON.stringify(bad)}`);
      same(answer.json().error.type, "invalid_request_error", "the error");
    }
    for (const [words, stream] of [
      ["please fail", false],
      ["please fail", true],
      ["never answer", false],
      ["never answer", true],
    ] as const) {
      const before = performance.now();
      const answer = await post({ messages: [{ role: "user", content: words }], stream });
      check(answer.status >= 400, `${words}: status ${answer.status}`);
      check(typeof answer.json().error.message === "string", `${words}: no error in OpenAI's format`);
      check(performance.now() - before < 15_000, `${words}: too late`);
    }
    const before = performance.now();
    // The answer has begun, so it ends early: the body breaks off, or lacks its end.
    const cut = await post({ messages: [{ role: "user", content: "go silent" }], stream: true }).then(
      (answer) => answer.text,
      () => "",
    );
    check(!cut.includes("[DONE]"), "a cut answer looks complete");
    check(performance.now() - before < 15_000, "a cut answer ends too late");
  }
  await useModel("anthropic");
}

async function failures() {
  for (const api of ["anthropic", "openai"] as const) {
    console.log(`a failing and a silent ${api} API end the message with an error`);
    await useModel(api);
    const chat = await open();
    for (const words of ["please fail", "go silent", "never answer"]) {
      const before = performance.now();
      const answer = await say(chat, words);
      same(answer.last.type, "error", `${words}: the last event`);
      const since = performance.now() - (answer.times.at(-2) ?? before);
      check(since < 15_000, `${words}: the error came ${Math.round(since)} ms after the last piece`);
      same((await say(chat, "still there?")).last, { type: "done" }, `the message after "${words}"`);
    }
  }
  await useModel("anthropic");
}

async function restarts(chat: string, first: { text: string }) {
  console.log("a chat goes on after a restart, also one that cut an answer off");
  const waitingChat = await open();
  const pending = await say(waitingChat, "refund 1010");
  const before = await historyOf(chat);
  await stopApp();
  await startApp();
  same(await historyOf(chat), before, "the history after a restart");
  same((await say(chat, "after the restart")).last, { type: "done" }, "a message after a restart");
  check(apis.anthropic.received.at(-1)!.said.includes(first.text), "the model hasn't got what was said before");
  same((await approve(waitingChat, pending.last.id, true)).last, { type: "done" }, "an approval after a restart");
  same(refundsOf("1010"), 1, "the refund approved after a restart");

  const cut = await open();
  const begun = Promise.withResolvers<void>();
  const answer = say(cut, "a long story", (event) => event.type === "text" && begun.resolve()).catch(() => {});
  await begun.promise;
  await stopApp("SIGKILL");
  await answer;
  await startApp();
  const start = performance.now();
  same((await say(cut, "are you back?")).last, { type: "done" }, "a message after an answer was cut off");
  check(performance.now() - start < 30_000, "the chat took too long to take a message");
  const after = await say(chat, "refund 1003");
  same(after.last, { type: "done" }, "a refunded order after restarts");
  check(after.text.includes("refunded"), `the order isn't refunded any more: ${after.text}`);
  same(refundsOf("1003"), 1, "refunds after restarts");
}

async function long() {
  console.log("an answer of 20 s arrives whole");
  const chat = await open();
  const answer = await say(chat, "a long story");
  same(answer.text, LONG, "the long answer");
  same(answer.last, { type: "done" }, "the last event");
  check(answer.times.at(-1)! - answer.times[0]! > 18_000, "it didn't arrive piece by piece");

  console.log("the assistant is changed in the middle of another such answer");
  const others = [await open(), await open(), await open()];
  const source = join(dir, "devices/assistant.ts");
  const changed = (await Bun.file(source).text()).replace("Greet the customer with: Hello!", "Greet the customer with: Ahoy!");
  const begun = Promise.withResolvers<void>();
  let pieces = 0;
  const during = say(chat, "another long story", (event) => event.type === "text" && ++pieces === 6 && begun.resolve());
  await begun.promise;
  await Bun.write(source, changed);
  const reload = Bun.spawn([process.execPath, rack, "ctl", "reload"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  await Bun.sleep(1500);
  const meanwhile = Promise.all(others.map((other, i) => say(other, `meanwhile ${i}`)));
  const [whole, rest, out, err] = await Promise.all([
    during,
    meanwhile,
    new Response(reload.stdout).text(),
    new Response(reload.stderr).text(),
  ]);
  same(await reload.exited, 0, `rack ctl reload: ${err}`);
  check(out.includes('"assistant"'), `the assistant wasn't replaced: ${out}`);
  same(whole.text, LONG, "the answer under way during the change");
  same(whole.last, { type: "done" }, "its last event");
  for (const [i, each] of rest.entries()) {
    same(each.last, { type: "done" }, `message ${i} sent meanwhile`);
    same(each.text, `Ahoy! anthropic heard "meanwhile ${i}"`, `the answer to message ${i}`);
  }
  same((await historyOf(chat)).filter((m: any) => m.text === LONG).length, 2, "each long answer once");
}

function keys() {
  console.log("the keys are in no answer and in no line of the log");
  for (const key of Object.values(KEYS)) {
    check(!answers.join("").includes(key), "a key is in an answer");
    check(!printed.includes(key), "a key is in the log");
  }
}

let failed = false;
try {
  mkdirSync(dir, { recursive: true });
  for (const name of ["devices", "connectors.ts", "rack.ts", "orders.json", "package.json"]) {
    cpSync(join(app, name), join(dir, name), { recursive: true });
  }
  await useModel("anthropic");
  await startApp();
  const { chat, first } = await chats();
  await completions();
  await failures();
  await restarts(chat, first);
  await long();
  keys();
  console.log("all checks passed");
} catch (error) {
  failed = true;
  console.error("FAILED:", error instanceof Error ? error.message : error);
  console.error(printed.split("\n").filter((l) => /"level":"(warn|error)"/.test(l)).slice(-15).join("\n"));
} finally {
  await stopApp();
  apis.anthropic.server.stop(true);
  apis.openai.server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
