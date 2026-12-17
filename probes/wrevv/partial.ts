// Scratch probe of the verification of fix/windows-review; it lives on probe/windows-review only.
// A reader reads a report as records() of test/chassis-processes.test.ts does, while three
// processes append records to it as test/fixtures/chassis/spawner.ts does, with appendFileSync
// and a trailing newline, and counts what the parse before the fix and the parse after it make of
// each read.
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [mode, file, count] = process.argv.slice(2);

if (mode === "write") {
  const n = Number(count);
  for (let i = 0; i < n; i++) {
    const started = [{ way: "spawn", pid: 10_000 + i, program: { pid: 20_000 + i } }];
    appendFileSync(
      file as string,
      `${JSON.stringify({ at: "powerOn", device: `spawner-${i}`, started, pid: process.pid, time: Date.now() })}\n`,
    );
  }
  process.exit(0);
}

const parseBefore = (text: string) =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
const parseAfter = (text: string) =>
  text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
const throws = (parse: (text: string) => unknown[], text: string) => {
  try {
    parse(text);
    return false;
  } catch {
    return true;
  }
};

const dir = mkdtempSync(join(tmpdir(), "wrevv-partial-"));
const report = join(dir, "report.jsonl");
const PER_WRITER = 400;
try {
  const writers = [1, 2, 3].map((_) =>
    Bun.spawn([process.execPath, import.meta.path, "write", report, String(PER_WRITER)], {
      stdio: ["ignore", "inherit", "inherit"],
    }),
  );
  let done = false;
  void Promise.all(writers.map((w) => w.exited)).then(() => {
    done = true;
  });
  let reads = 0;
  let partial = 0;
  let wholeLineWithoutNewline = 0;
  let throwsBefore = 0;
  let throwsAfter = 0;
  let nuls = 0;
  while (!done) {
    const text = await Bun.file(report)
      .text()
      .catch(() => "");
    reads++;
    if (text.includes("\0")) nuls++;
    if (text !== "" && !text.endsWith("\n")) {
      partial++;
      const last = text.slice(text.lastIndexOf("\n") + 1);
      if (!throws((t) => [JSON.parse(t)], last)) wholeLineWithoutNewline++;
    }
    if (throws(parseBefore, text)) throwsBefore++;
    if (throws(parseAfter, text)) throwsAfter++;
  }
  const codes = await Promise.all(writers.map((w) => w.exited));
  const final = readFileSync(report, "utf8");
  const lines = parseBefore(final);
  const perWriter = new Map<number, number>();
  for (const line of lines) perWriter.set(line.pid, (perWriter.get(line.pid) ?? 0) + 1);
  console.log(
    `PROBE-PARTIAL-V ${process.platform}: reads=${reads} partial-last-line=${partial} (of which a whole record without its newline: ${wholeLineWithoutNewline}) throws-before-fix=${throwsBefore} throws-after-fix=${throwsAfter} nuls=${nuls} writers-exit=${codes.join(",")} final-lines=${lines.length} per-writer=${[...perWriter.values()].join(",")} final-ends-with-newline=${final.endsWith("\n")}`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
