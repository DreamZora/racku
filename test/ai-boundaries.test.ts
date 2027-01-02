/**
 * Tests that racku/ai and racku/racks stay apart from the rack runtime: no file of the runtime
 * imports src/ai/ or src/racks/, src/ai/ imports from the rest of src/ only what the decision
 * allows, and src/racks/ imports from src/ai/ only the codec.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#what-rackuai-is
 * @decision .agents/decisions/261226_183908-connected-racks.md#where-this-decision-changes-others
 */
import { expect, test } from "bun:test";
import { dirname, join, relative, resolve } from "node:path";
import { ROOT } from "./fixtures/app.ts";

const SRC = join(ROOT, "src");
const AI = join(SRC, "ai");
const RACKS = join(SRC, "racks");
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

test("no file of the rack runtime imports racku/ai or racku/racks", async () => {
  const apart = (path: string) => path.startsWith(AI) || path.startsWith(RACKS);
  const offenders = (await imports())
    .filter(({ file, target }) => !apart(file) && apart(target))
    .map(({ file }) => relative(ROOT, file));
  expect(offenders).toEqual([]);
});

test("racku/racks imports the codec of racku/ai, and nothing else of it", async () => {
  const taken = (await imports())
    .filter(({ file, target }) => file.startsWith(RACKS) && target.startsWith(AI))
    .map(({ target }) => relative(SRC, target).replaceAll("\\", "/"));
  expect([...new Set(taken)]).toEqual(["ai/msgpack.ts"]);
});

test("racku/ai imports from the rest of src/ only errors, connectors, schema helpers, and slot()", async () => {
  const outside = (await imports())
    .filter(({ file, target }) => file.startsWith(AI) && !target.startsWith(AI))
    .map(({ target }) => relative(SRC, target));
  expect([...new Set(outside)].filter((path) => !ALLOWED.has(path))).toEqual([]);
});
