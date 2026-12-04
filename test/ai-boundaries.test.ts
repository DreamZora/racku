/**
 * Tests that racku/ai stays apart from the rack runtime: no file of the runtime imports src/ai/,
 * and src/ai/ imports from the rest of src/ only what the decision allows.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#what-rackuai-is
 */
import { expect, test } from "bun:test";
import { dirname, join, relative, resolve } from "node:path";
import { ROOT } from "./fixtures/app.ts";

const SRC = join(ROOT, "src");
const AI = join(SRC, "ai");
// manifest.ts gives aiDevice() its slot().
// @decision .agents/decisions/261203_231022-ai-vendors.md#what-changes-in-earlier-decisions
const ALLOWED = new Set(["errors.ts", "connector.ts", "schema.ts", "manifest.ts"]);

/** The relative imports of each source file, resolved to paths under `src/`. */
async function imports(): Promise<{ file: string; target: string }[]> {
  const found: { file: string; target: string }[] = [];
  for (const path of new Bun.Glob("**/*.ts").scanSync(SRC)) {
    const file = join(SRC, path);
    const text = await Bun.file(file).text();
    for (const match of text.matchAll(/(?:import|export)\s[^;]*?from\s+"(\.{1,2}\/[^"]+)"/g)) {
      found.push({ file, target: resolve(dirname(file), match[1] ?? "") });
    }
  }
  return found;
}

test("no file of the rack runtime imports racku/ai", async () => {
  const offenders = (await imports())
    .filter(({ file, target }) => !file.startsWith(AI) && target.startsWith(AI))
    .map(({ file }) => relative(ROOT, file));
  expect(offenders).toEqual([]);
});

test("racku/ai imports from the rest of src/ only errors, connectors, schema helpers, and slot()", async () => {
  const outside = (await imports())
    .filter(({ file, target }) => file.startsWith(AI) && !target.startsWith(AI))
    .map(({ target }) => relative(SRC, target));
  expect([...new Set(outside)].filter((path) => !ALLOWED.has(path))).toEqual([]);
});
