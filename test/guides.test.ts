/**
 * Runs the app that the guides under docs/guides/ build, file by file, exactly as they show it, so
 * the guides and this test change together.
 *
 * @decision .agents/decisions/261112_043034-device-api.md
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type LogEntry, rack, slot, start } from "racku";
import { httpPanel } from "racku/std";
import { ROOT, type TempApp, tempApp, waitFor } from "./fixtures/app.ts";
import { dripResponse } from "./fixtures/net.ts";
import { typecheck } from "./fixtures/typecheck.ts";

/** The guides, in the order of their file names. */
const GUIDES = await Promise.all(
  [...new Bun.Glob("*.md").scanSync(join(ROOT, "docs", "guides"))].sort().map(async (name) => ({
    name,
    text: await Bun.file(join(ROOT, "docs", "guides", name)).text(),
  })),
);

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** The `ts` code blocks of the guides, keyed by the path in their `// <path>` first line. */
function files(): Map<string, string> {
  const result = new Map<string, string>();
  for (const { name, text } of GUIDES) {
    for (const [, code = ""] of text.matchAll(/```ts\n([\s\S]*?)```/g)) {
      const path = /^\/\/ ([\w./-]+\.ts)\n/.exec(code)?.[1];
      // The hot-plug guide stands on its own, with an app of its own under tools/, which
      // test/hotplug.test.ts runs and type-checks.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#tests
      if (path === undefined || path.startsWith("tools/")) continue;
      // The AI guide's app, under gateway/, calls a vendor, which test/ai-guide.test.ts fakes.
      // @decision .agents/decisions/261128_012949-ai-api-formats.md#documentation
      if (path.startsWith("gateway/")) continue;
      // The guide to connected racks has two racks, under retail/, which test/racks-guide.test.ts runs.
      // @decision .agents/decisions/261226_183908-connected-racks.md#tests
      if (path.startsWith("retail/")) continue;
      if (result.has(path))
        throw new Error(`${path} appears twice in the guides, again in ${name}`);
      result.set(path, code);
    }
  }
  return result;
}

/** The program of "Running a rack from code": the block that imports the manifest and starts it. */
function program(): string {
  for (const { text } of GUIDES) {
    for (const [, code = ""] of text.matchAll(/```ts\n([\s\S]*?)```/g)) {
      if (code.includes('import manifest from "./rack.ts"')) return code;
    }
  }
  throw new Error("no guide has a program that starts the rack");
}

/** The program of "A layout that follows data", which reloads the rack with new manifests. */
function layoutProgram(): string {
  for (const { text } of GUIDES) {
    for (const [, code = ""] of text.matchAll(/```ts\n([\s\S]*?)```/g)) {
      if (code.includes("function layout(")) return code;
    }
  }
  throw new Error("no guide has a program with a layout");
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = server;
  await server.stop();
  return port as number;
}

// @doc docs/guides/connectors.md#defining-a-connector
// @doc docs/guides/devices.md#a-device-file
// @doc docs/guides/racks.md#placing-devices-by-hand
// @doc docs/guides/http.md#mounting-the-panel
// @doc docs/guides/running.md#running-a-rack-from-code
test("the greeter app of the guides runs as written", async () => {
  const app = await tempApp();
  apps.push(app);
  const port = String(await freePort());
  const sources = files();
  expect([...sources.keys()].sort()).toEqual([
    "connectors.ts",
    "devices/clock.ts",
    "devices/files.ts",
    "devices/greeter.ts",
    "devices/room.ts",
    "devices/web.ts",
    "rack.ts",
    "test/greeter-swap.test.ts",
    "test/greeter.test.ts",
    "test/room.test.ts",
  ]);
  for (const [path, code] of sources) await app.write(path, code.replaceAll("3000", port));

  // Each `await <expr>; // <expected>` line prints its value, to compare with the comment.
  const expected: string[] = [];
  const main = program()
    .replaceAll("3000", port)
    .split("\n")
    .map((line) => {
      const match = /^await (.+); \/\/ (".*")$/.exec(line);
      if (match === null) return line;
      expected.push(match[2] as string);
      return `console.log(JSON.stringify(await ${match[1]}));`;
    })
    .join("\n");
  expect(expected).toEqual(['"Hello, Ada"', '"Hello, Grace"']);
  await app.write("main.ts", main);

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
  expect({ code, stderr: stderr.includes("error") ? stderr : "" }).toEqual({ code: 0, stderr: "" });
  const printed = stdout.split("\n").filter((line) => line.startsWith('"'));
  expect(printed).toEqual(expected);
});

// @decision .agents/decisions/261118_173457-device-test-bench.md#tests
// @doc docs/guides/testing.md#the-bench
test("the bench example of the guides tests the greeter as written", async () => {
  const app = await tempApp();
  apps.push(app);
  for (const [path, code] of files()) await app.write(path, code);
  const run = Bun.spawn([process.execPath, "test", "./test/greeter.test.ts"], {
    cwd: app.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect({ code, output: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, output: "" });
  expect(stderr).toContain("1 pass");
  expect(existsSync(join(app.dir, ".rack", "bench"))).toBe(false);
});

// @doc docs/guides/testing.md#swaps
test("the swap example of the testing guide runs as written", async () => {
  const app = await tempApp();
  apps.push(app);
  for (const [path, code] of files()) await app.write(path, code);
  const run = Bun.spawn([process.execPath, "test", "./test/greeter-swap.test.ts"], {
    cwd: app.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect({ code, output: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, output: "" });
  expect(stderr).toContain("1 pass");
  expect(existsSync(join(app.dir, "devices", "greeter-next.ts"))).toBe(false);
});

// @doc docs/guides/testing.md#devices-behind-a-panel
test("the panel example of the testing guide tests the chat room as written", async () => {
  const app = await tempApp();
  apps.push(app);
  for (const [path, code] of files()) await app.write(path, code);
  const run = Bun.spawn([process.execPath, "test", "./test/room.test.ts"], {
    cwd: app.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect({ code, output: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, output: "" });
  expect(stderr).toContain("1 pass");
});

// @doc docs/guides/http.md#requests
test("the file store of the HTTP panel guide streams uploads to disk, and sends files with their length", async () => {
  const app = await tempApp();
  apps.push(app);
  for (const [path, code] of files()) await app.write(path, code);
  const port = await freePort();
  const routes = { "/files/:name": "files.http" };
  const running = await start(
    rack("files", { slots: { 1: slot("./devices/files.ts"), 2: httpPanel({ port, routes }) } }),
    { baseDir: app.dir, logger: () => {} },
  );
  const stored = join(app.dir, "data", "files");
  const url = (name: string) => `http://127.0.0.1:${port}/files/${name}`;
  try {
    // 768 KiB passes the panel's streamThreshold, so the upload streams to the device.
    const bytes = new Uint8Array(768 * 1024).map((_, i) => i % 251);
    expect((await fetch(url("a.bin"), { method: "PUT", body: bytes })).status).toBe(204);
    const got = await fetch(url("a.bin"));
    expect([got.status, got.headers.get("content-length")]).toEqual([200, String(bytes.length)]);
    expect(Bun.hash(await got.arrayBuffer())).toBe(Bun.hash(bytes));
    expect((await fetch(url("missing.bin"))).status).toBe(404);
    expect((await fetch(url(".hidden"))).status).toBe(400);
    expect((await fetch(url("a.bin"), { method: "DELETE" })).status).toBe(405);

    // A chunked body that streams, and then crosses maxBodySize, 1 MiB, leaves nothing behind.
    const piece = "x".repeat(256 * 1024);
    const pieces = [...Array(6).fill(`${piece.length.toString(16)}\r\n${piece}\r\n`), "0\r\n\r\n"];
    const head = [
      "PUT /files/big.bin HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Transfer-Encoding: chunked",
      "Connection: close",
    ];
    expect(await dripResponse(port, head, pieces, 100)).toStartWith("HTTP/1.1 413");
    await waitFor(() => readdirSync(stored).length === 1);
    expect(readdirSync(stored)).toEqual(["a.bin"]);
  } finally {
    await running.stop();
  }
}, 30_000);

// @doc docs/guides/http.md#server-sent-events
// @decision .agents/decisions/270102_051400-answers-that-stream-as-in-buns-server.md#decision
test("the clock of the HTTP panel guide ticks for each client until that leaves, and across a swap for one that comes again", async () => {
  const app = await tempApp();
  apps.push(app);
  for (const [path, code] of files()) await app.write(path, code);
  const port = await freePort();
  const routes = { "/clock": "clock.http" };
  const logs: LogEntry[] = [];
  const running = await start(
    rack("clock", { slots: { 1: slot("./devices/clock.ts"), 2: httpPanel({ port, routes }) } }),
    { baseDir: app.dir, logger: (entry) => logs.push(entry), drainTimeout: 500 },
  );
  /** A client that reads the clock's events, and leaves as `left` aborts. */
  const client = async () => {
    const left = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/clock`, { signal: left.signal });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toMatch(/^data: \d{4}-\d\d-\d\dT[\d:.]+Z\n\n$/);
    return { left, next };
  };
  const streams = async () => {
    const clock = (await running.metrics()).devices.find(({ device }) => device === "clock");
    const handle = clock?.provides.http?.handle;
    return handle?.kind === "rpc" ? handle.streams : undefined;
  };
  try {
    // More clients than the crashes that a device may have in a minute.
    const clients = await Promise.all([client(), client(), client(), client(), client()]);
    for (const { next } of clients) expect(await next()).toStartWith("data: ");
    expect(await streams()).toMatchObject({ opened: 5, open: 5 });
    for (const { left } of clients) left.abort();
    // Past the next tick, at which a timer that went on would send on a closed stream.
    await Bun.sleep(1_200);
    expect(await streams()).toMatchObject({ opened: 5, open: 0, errors: { RACK_CANCELLED: 5 } });

    const staying = await client();
    await running.swap("clock");
    const ended = Promise.withResolvers<unknown>();
    (async () => {
      while ((await staying.next()) !== "") {}
    })().then(ended.resolve, ended.resolve);
    await ended.promise;
    const again = await client();
    again.left.abort();
    expect(running.status().map(({ name, state }) => [name, state])).toEqual([
      ["clock", "online"],
      ["http-panel", "online"],
    ]);
    expect(logs.filter(({ message }) => message.includes("crashed"))).toEqual([]);
  } finally {
    await running.stop();
  }
}, 30_000);

// @doc docs/guides/running.md#running-a-rack-from-code
test("the rack's log goes to the console, unless the program's logger takes it", async () => {
  const app = await tempApp();
  apps.push(app);
  const port = String(await freePort());
  for (const [path, code] of files()) await app.write(path, code.replaceAll("3000", port));
  /** Runs a program that starts the greeter app with more `options`, swaps it, and stops it. */
  const run = async (options: string): Promise<string[]> => {
    await app.write(
      "main.ts",
      [
        'import { type LogEntry, start } from "racku";',
        'import manifest from "./rack.ts";',
        "const entries: LogEntry[] = [];",
        `const running = await start(manifest, { baseDir: import.meta.dir${options} });`,
        'await running.swap("greeter");',
        "await running.stop();",
        "console.log(JSON.stringify(entries.map((entry) => entry.message)));",
      ].join("\n"),
    );
    const child = Bun.spawn([process.execPath, "main.ts"], {
      cwd: app.dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
    return `${stdout}${stderr}`.trim().split("\n");
  };

  // Without a logger, each entry is a line on the console, and the program gets none.
  const printed = await run("");
  expect(printed.filter((line) => /^\[rack\] info greeter swapped\b/.test(line))).toHaveLength(1);
  expect(printed.at(-1)).toBe("[]");
  // With one, the console stays quiet, and the program has every entry.
  const quiet = await run(", logger: (entry) => entries.push(entry)");
  expect(quiet).toHaveLength(1);
  const messages = JSON.parse(quiet[0] ?? "[]") as string[];
  expect(messages).toContain("greeter swapped");
  expect(messages.length).toBeGreaterThan(3);
}, 60_000);

// @doc docs/guides/running.md#running-a-rack-from-code
// @doc docs/guides/running.md#a-layout-that-follows-data
test("the greeter app of the guides type-checks", async () => {
  const sources = files();
  sources.set("main.ts", program());
  sources.set("layout.ts", layoutProgram());
  expect(await typecheck(sources)).toBe("");
}, 60_000);

// @doc docs/guides/running.md#a-layout-that-follows-data
test("the layout program of the running guide plugs and unplugs greeters as written", async () => {
  const app = await tempApp();
  apps.push(app);
  for (const [path, code] of files()) await app.write(path, code);
  // Each `<expression>; // <JSON>` line prints the expression's value, to compare with the JSON.
  const expected: unknown[] = [];
  const main = layoutProgram()
    .split("\n")
    .map((line) => {
      const match = /^(\S.*); \/\/ ([["].*)$/.exec(line);
      if (match === null) return line;
      expected.push(JSON.parse(match[2] as string));
      return `console.log(JSON.stringify(${match[1]}));`;
    })
    .join("\n");
  expect(expected).toHaveLength(4);
  await app.write("layout.ts", main);

  const run = Bun.spawn([process.execPath, "layout.ts"], {
    cwd: app.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  expect({ code, stderr: stderr.includes("error") ? stderr : "" }).toEqual({ code: 0, stderr: "" });
  const printed = stdout
    .split("\n")
    .filter((line) => /^[["]/.test(line) && !line.startsWith("[rack]"))
    .map((line) => JSON.parse(line) as unknown);
  expect(printed).toEqual(expected);
  // greeter-fr moved from U3 to U2 without a restart: it powered on once.
  expect(stdout.match(/greeter-fr powered on/g)).toHaveLength(1);
}, 60_000);

/** The greeter of "The context", whose helper takes a `DeviceContext`, as a whole device file. */
function typedGreeter(): string {
  const guide = GUIDES.find(({ name }) => name === "devices.md")?.text ?? "";
  const code = /```ts\n\/\/ In devices\/greeter\.ts:\n([\s\S]*?)```/.exec(guide)?.[1];
  if (code === undefined) throw new Error("the devices guide has no greeter with a typed helper");
  return [
    'import { type DeviceContext, device } from "racku";',
    'import { Kv } from "racku/std";',
    'import * as v from "valibot";',
    'import { Greeter } from "../connectors.ts";',
    "",
    code,
  ].join("\n");
}

// @doc docs/guides/devices.md#the-context
test("the greeter whose helper takes a DeviceContext type-checks", async () => {
  const sources = files();
  sources.set("devices/greeter.ts", typedGreeter());
  expect(await typecheck(sources)).toBe("");
}, 60_000);

/** The chat room of the HTTP panel guide, its file of the guides' app. */
function chatRoom(): string {
  const code = files().get("devices/room.ts");
  if (code === undefined) throw new Error("the HTTP panel guide has no chat room");
  return code;
}

/** A WebSocket client, once it is open, with the messages it got and the code it closed with. */
async function member(url: string) {
  const ws = new WebSocket(url);
  const messages: string[] = [];
  ws.addEventListener("message", (event) => messages.push(String(event.data)));
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => resolve(event.code)),
  );
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  /** Sends a message, and waits for it to come back, as every member of a room gets it. */
  const say = async (text: string) => {
    ws.send(text);
    await waitFor(() => messages.includes(text));
  };
  return { ws, messages, closed, say };
}

// @doc docs/guides/http.md#websocket
test("the chat room of the HTTP panel guide sends each message to the sender's room", async () => {
  expect(await typecheck(new Map([["devices/room.ts", chatRoom()]]))).toBe("");
  const app = await tempApp();
  apps.push(app);
  await app.write("devices/room.ts", chatRoom());
  const port = await freePort();
  const routes = { "/chat": "room.http" };
  const running = await start(
    rack("rooms", { slots: { 1: slot("./devices/room.ts"), 2: httpPanel({ port, routes }) } }),
    { baseDir: app.dir, logger: () => {} },
  );
  try {
    // Each member's own message comes back once the device knows the member.
    const ann = await member(`ws://127.0.0.1:${port}/chat?room=a`);
    await ann.say("ann is here");
    const bob = await member(`ws://127.0.0.1:${port}/chat?room=a`);
    await bob.say("bob is here");
    const cat = await member(`ws://127.0.0.1:${port}/chat`);
    await cat.say("cat is in the lobby");
    await ann.say("hello, room a");
    await waitFor(() => bob.messages.includes("hello, room a"));
    expect(ann.messages).toEqual(["ann is here", "bob is here", "hello, room a"]);
    expect(bob.messages).toEqual(["bob is here", "hello, room a"]);
    expect(cat.messages).toEqual(["cat is in the lobby"]);

    bob.ws.send(new Uint8Array([1, 2, 3]));
    expect(await bob.closed).toBe(1003);
    for (const { ws } of [ann, cat]) ws.close();
  } finally {
    await running.stop();
  }
}, 30_000);
