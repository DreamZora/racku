/**
 * A file that `bun test` runs in the tests of a pass of `scripts/test-chassis.ts`, in
 * `test/test-chassis.test.ts`: its one test writes the pass that `RACKU_TEST_FORM` gives its run,
 * or `unset`, a line of its own, to the file that `RACKU_TEST_JOURNAL` names.
 *
 * It isn't named `*.test.ts`, so that a run of the suites doesn't take it, and doesn't load
 * `app.ts`, so that it removes no firmware under the run that started it. No test file imports
 * it, since a file that does registers its test.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#tests
 */
import { test } from "bun:test";
import { appendFileSync } from "node:fs";

test("a run of a pass writes its pass", () => {
  const journal = process.env.RACKU_TEST_JOURNAL;
  if (journal !== undefined) appendFileSync(journal, `${process.env.RACKU_TEST_FORM ?? "unset"}\n`);
});
