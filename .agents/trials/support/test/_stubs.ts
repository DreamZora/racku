import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stub } from "racku/bench";
import { AiChat, type ChatStreamEvent, pack } from "racku/ai";
import { Sql } from "racku/std";

export const app = join(import.meta.dir, "..");
export const file = (name: string) => new URL(`../devices/${name}.ts`, import.meta.url);

/** The database that the devices need, in memory. */
export function sql(db = new Database(":memory:")) {
  const run = ({ sql, params = [] }: { sql: string; params?: unknown[] }) => {
    const { changes, lastInsertRowid } = db.query(sql).run(...(params as SQLQueryBindings[]));
    return { changes, lastInsertRowid: Number(lastInsertRowid) };
  };
  return stub(Sql, {
    run,
    query: ({ sql, params = [] }) => db.query(sql).all(...(params as SQLQueryBindings[])) as never,
    batch: (statements) => statements.map(run) as never,
  });
}

/** A base directory inside the app, with a model.json. */
export function baseDir() {
  mkdirSync(join(app, "scratch"), { recursive: true });
  const dir = mkdtempSync(join(app, "scratch", "test-"));
  writeFileSync(
    join(dir, "model.json"),
    JSON.stringify({ api: "openai", url: "http://127.0.0.1:1", key: "sk-test", model: "test" }),
  );
  return { dir, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The AI device, whose model streams what `answer` gives for each call. */
export function ai(answer: (call: any) => ChatStreamEvent[]) {
  return stub(AiChat, {
    stream: (call) => new Blob(answer(call).map((event) => pack("chat.event", event))).stream(),
  });
}

export const text = (words: string): ChatStreamEvent[] => [
  { type: "start" },
  { type: "part", index: 0, part: { type: "text", text: "" } },
  { type: "delta", index: 0, field: "text", text: words },
  { type: "part_end", index: 0 },
  { type: "finish", stopReason: "end" },
  { type: "end" },
];

export const toolCall = (name: string, input: object): ChatStreamEvent[] => [
  { type: "start" },
  { type: "part", index: 0, part: { type: "tool_call", id: `call-${name}`, name, input: "" } },
  { type: "delta", index: 0, field: "input", text: JSON.stringify(input) },
  { type: "part_end", index: 0 },
  { type: "finish", stopReason: "tool_calls" },
  { type: "end" },
];
