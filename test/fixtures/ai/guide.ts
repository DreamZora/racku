/**
 * The code of the guide to AI formats, docs/guides/ai.md, for the tests that run it as written.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#documentation
 */
import { join } from "node:path";
import { ROOT, tempApp } from "../app.ts";
import { typecheck } from "../typecheck.ts";

/** The text of the guide. */
export const GUIDE = await Bun.file(join(ROOT, "docs", "guides", "ai.md")).text();

/** The one code block of the guide that holds a text: its imports, and the code below them. */
export function block(text: string): { imports: string; code: string } {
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

/**
 * Type-checks a module that holds blocks of the guide, and loads it. A test that calls this needs
 * more than the 5 s that a test has by default.
 *
 * @param source The module, which imports `racku/ai` as an app does.
 * @returns What the module exports.
 * @throws Error with what `tsc` printed, when the module doesn't type-check.
 */
export async function load<Exports>(source: string): Promise<Exports> {
  const errors = await typecheck(new Map([["guide.ts", source]]));
  if (errors !== "") throw new Error(errors);
  const app = await tempApp();
  try {
    await app.write("guide.ts", source);
    return (await import(join(app.dir, "guide.ts"))) as Exports;
  } finally {
    await app.remove();
  }
}
