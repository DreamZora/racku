/**
 * A file that `bun test` runs in the test of the patterns of `scripts/test-chassis.ts`, in
 * `test/test-chassis.test.ts`, with titles of its own, with the characters that a regular
 * expression gives a meaning among them, and a `describe`. Each test that runs writes its full
 * name, a line of its own, to the file that `RACKU_TEST_JOURNAL` names.
 *
 * It isn't named `*.test.ts`, so that a run of the suites doesn't take it, and doesn't load
 * `app.ts`, so that it removes no firmware under the run that started it. No test file imports
 * it, since a file that does registers its tests.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#tests
 */
import { describe, test } from "bun:test";
import { appendFileSync } from "node:fs";

/** The titles of the tests, outside the `describe` and in it, as the patterns' test names them. */
const TITLES = {
  listed: "status() lists the listeners of a device (twice)",
  special: "a call [of] {two} parts costs $5 + tax? or 1.5 * 2 | 3 ^ 4 \\ 5",
  plain: "a title without special characters",
  near: "status lists the listeners of a device twice",
  inside: "a test (kept) of the group",
} as const;

/** The label of the `describe`. */
const LABEL = "a group (of tests)";

function ran(name: string): void {
  const journal = process.env.RACKU_TEST_JOURNAL;
  if (journal !== undefined) appendFileSync(journal, `${name}\n`);
}

for (const title of [TITLES.listed, TITLES.special, TITLES.plain, TITLES.near]) {
  test(title, () => ran(title));
}

describe(LABEL, () => {
  for (const title of [TITLES.listed, TITLES.special, TITLES.inside]) {
    test(title, () => ran(`${LABEL} ${title}`));
  }
});
