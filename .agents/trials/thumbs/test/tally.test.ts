import { expect, test } from "bun:test";
import { bench } from "racku/bench";

test("counts each bad and each waiting image once, and keeps the counts across a swap", async () => {
  await using tally = await bench(new URL("../devices/tally.ts", import.meta.url));
  const call = (member: string, input?: string) => tally.call("tally", member, input);
  await call("made");
  await call("bad", "a");
  await call("bad", "a");
  await call("enter", "b");
  await call("enter", "b");
  await call("enter", "c");
  expect(await call("stats")).toEqual({ made: 1, failed: 1, waiting: 2 });
  await tally.swap();
  expect(await call("isBad", "a")).toBe(true);
  expect(await call("isBad", "b")).toBe(false);
  await call("leave", "b");
  expect(await call("stats")).toEqual({ made: 1, failed: 1, waiting: 2 });
  await call("leave", "b");
  await call("leave", "c");
  expect(await call("stats")).toEqual({ made: 1, failed: 1, waiting: 0 });
});
