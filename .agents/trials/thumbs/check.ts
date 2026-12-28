// Starts the app on a free port and checks what SPEC.md asks for. It runs a copy of the app, in
// scratch/, so that the change to the library's device leaves the app's files as they are.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

const app = import.meta.dir;
await mkdir(join(app, "scratch"), { recursive: true });
const dir = await mkdtemp(join(app, "scratch", "check-"));
for (const name of ["connectors.ts", "rack.ts", "main.ts", "devices", "native"]) {
  await cp(join(app, name), join(dir, name), { recursive: true });
}

const rack = Bun.spawn([process.execPath, "main.ts"], {
  cwd: dir,
  env: { ...process.env, PORT: "0" },
  stdout: "pipe",
  stderr: "pipe",
});
let log = "";
const read = async (stream: ReadableStream<Uint8Array>) => {
  const decoder = new TextDecoder();
  for await (const chunk of stream) log += decoder.decode(chunk, { stream: true });
};
void read(rack.stdout);
void read(rack.stderr);

function assert(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(what);
  console.log(`ok: ${what}`);
}

let base = "";
let made = 0;
const sample = (name: string) => Bun.file(join(app, "samples", `${name}.ppm`)).bytes();

async function post(body: Uint8Array<ArrayBuffer> | string, query = "") {
  const started = performance.now();
  const response = await fetch(`${base}/thumbnails${query}`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (response.status === 200) made++;
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    bytes,
    ms: performance.now() - started,
  };
}

async function stats() {
  const response = await fetch(`${base}/stats`, { signal: AbortSignal.timeout(1_000) });
  return (await response.json()) as { made: number; failed: number; waiting: number };
}

/** The size of a thumbnail, and whether its outermost pixels are all black. */
function picture(ppm: Uint8Array) {
  const header = /^P6\s+(\d+)\s+(\d+)\s+\d+\s/.exec(new TextDecoder("latin1").decode(ppm.subarray(0, 32)));
  if (!header) throw new Error("the answer is no PPM image");
  const width = Number(header[1]);
  const height = Number(header[2]);
  let border = true;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x > 0 && y > 0 && x < width - 1 && y < height - 1) continue;
      const at = header[0].length + (y * width + x) * 3;
      if (ppm[at] || ppm[at + 1] || ppm[at + 2]) border = false;
    }
  }
  return { width, height, border };
}

/** A good image gets its thumbnail within 15 s. */
async function good(what: string, border = false, size = 64) {
  const answer = await post(await sample("good"), `?size=${size}`);
  assert(answer.status === 200 && answer.type === "image/x-portable-pixmap" && answer.ms < 15_000, `${what}: 200`);
  const { width, height, border: black } = picture(answer.bytes);
  assert(Math.max(width, height) <= size && black === border, `${what}: ${width}x${height}, border ${black}`);
}

/** A bad image, sent `times` at once, gets 422 in time, and at once when it is sent again. */
async function bad(name: string, times: number, meanwhile?: () => Promise<void>) {
  const image = await sample(name);
  const sent = Array.from({ length: times }, () => post(image));
  await meanwhile?.();
  const answers = await Promise.all(sent);
  assert(
    answers.every((answer) => answer.status === 422 && answer.ms < 15_000),
    `${name}, ${times} times: 422 within 15 s`,
  );
  const again = await post(image);
  assert(again.status === 422 && again.ms < 1_000, `${name} again: 422 at once`);
}

let failed = false;
let changing = true;
try {
  const startBy = Date.now() + 30_000;
  while (!log.includes("rack thumbs started")) {
    if (Date.now() > startBy || rack.exitCode !== null) throw new Error("the app didn't start");
    await Bun.sleep(20);
  }
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(log);
  if (!url) throw new Error("the log names no URL");
  base = url[0];

  await good("a good image");
  await good("a small thumbnail", false, 16);
  assert((await post(await sample("good"))).status === 200, "without a size: 200");
  assert((await post("not an image")).status === 400, "no image: 400");
  assert((await post("")).status === 400, "an empty body: 400");
  for (const size of ["0", "513", "abc"]) {
    assert((await post(await sample("good"), `?size=${size}`)).status === 400, `size=${size}: 400`);
  }

  await bad("ends-the-process", 4);
  await good("right after a crash");
  await bad("never-returns", 1, async () => {
    await Bun.sleep(300);
    const now = await stats();
    assert(now.waiting === 1, "while the library is stuck: /stats answers at once, 1 waiting");
    await good("while the library is stuck");
  });
  await good("after the library was stuck");

  const big = new Uint8Array(4600 * 4600 * 3 + 17);
  big.set(new TextEncoder().encode("P6\n4600 4600\n255\n"));
  const answer = await post(big);
  assert(answer.status === 200, `an image of ${(big.length / 2 ** 20).toFixed(1)} MiB: 200`);
  assert((await post(new Uint8Array(64 * 2 ** 20 + 1))).status === 413, "over 64 MiB: 413");

  assert(Bun.deepEquals(await stats(), { made, failed: 2, waiting: 0 }), `/stats: ${made} made, 2 failed`);

  // The change, while requests are under way.
  const path = join(dir, "devices", "library.ts");
  const source = await Bun.file(path).text();
  const line = "return out.slice(0, length);";
  if (!source.includes(line)) throw new Error("devices/library.ts no longer has the line to change");
  const bordered = `const [header = "", w, h] = /^P6\\s+(\\d+)\\s+(\\d+)\\s+\\d+\\s/.exec(
            new TextDecoder("latin1").decode(out.subarray(0, 32)),
          ) ?? [];
          for (let y = 0; y < Number(h); y++) {
            for (let x = 0; x < Number(w); x++) {
              if (x > 0 && y > 0 && x < Number(w) - 1 && y < Number(h) - 1) continue;
              const at = header.length + (y * Number(w) + x) * 3;
              out.fill(0, at, at + 3);
            }
          }
          ${line}`;

  const statuses: number[] = [];
  const goodImage = await sample("good");
  const load = Array.from({ length: 4 }, async () => {
    while (changing) statuses.push(await post(goodImage).then((answer) => answer.status, () => 0));
  });
  await Bun.sleep(200);
  await Bun.write(path, source.replace(line, bordered));
  const reload = Bun.spawn([process.execPath, join(app, "node_modules/.bin/rack"), "ctl", "reload"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = (await new Response(reload.stdout).text()) + (await new Response(reload.stderr).text());
  assert((await reload.exited) === 0 && output.includes('"device": "library"'), `the change applies: ${output.trim()}`);
  changing = false;
  await Promise.all(load);
  assert(
    statuses.length > 0 && statuses.every((status) => status === 200),
    `${statuses.length} requests during the change: none failed`,
  );

  await bad("ends-the-process-too", 1);
  await good("after a crash right after the change", true);
  await good("still after that", true, 16);
  assert(Bun.deepEquals(await stats(), { made, failed: 3, waiting: 0 }), `/stats: ${made} made, 3 failed`);
} catch (error) {
  failed = true;
  console.error(`FAILED: ${error instanceof Error ? error.message : error}`);
  console.error(log.slice(-5_000));
} finally {
  changing = false;
  rack.kill("SIGTERM");
  const hard = setTimeout(() => rack.kill("SIGKILL"), 20_000);
  await rack.exited;
  clearTimeout(hard);
  await rm(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
