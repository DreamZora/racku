import { device } from "racku";
import * as v from "valibot";
import { Tally } from "../connectors.ts";

let made = 0;
const bad = new Set<string>();
/** The images with the library or waiting for it, each with how many requests sent it. */
const waiting = new Map<string, number>();

const State = v.object({
  made: v.number(),
  bad: v.array(v.string()),
  waiting: v.array(v.tuple([v.string(), v.number()])),
});

export default device({
  model: "tally",
  provides: { tally: Tally },
  powerOn: () => ({
    tally: {
      enter(hash) {
        waiting.set(hash, (waiting.get(hash) ?? 0) + 1);
        return undefined;
      },
      leave(hash) {
        const left = (waiting.get(hash) ?? 0) - 1;
        if (left > 0) waiting.set(hash, left);
        else waiting.delete(hash);
        return undefined;
      },
      made() {
        made++;
        return undefined;
      },
      bad(hash) {
        bad.add(hash);
        return undefined;
      },
      isBad: (hash) => bad.has(hash),
      stats: () => ({ made, failed: bad.size, waiting: waiting.size }),
    },
  }),
  snapshot: () => ({ made, bad: [...bad], waiting: [...waiting] }),
  restore(_ctx, state) {
    const old = v.parse(State, state);
    made = old.made;
    for (const hash of old.bad) bad.add(hash);
    for (const [hash, count] of old.waiting) waiting.set(hash, count);
  },
});
