import { connector, rpc } from "racku";
import * as v from "valibot";

/** The call of the library: a thumbnail of a binary PPM image, at most `size` pixels wide and high. */
export const Thumbnail = connector("thumbnail/v1", {
  make: rpc(v.object({ image: v.instance(Uint8Array), size: v.number() }), v.instance(Uint8Array)),
});

const Hash = v.string();

/** The counts, and which images turned out to be bad. */
export const Tally = connector("tally/v1", {
  /** An image goes to the library, or waits for it. */
  enter: rpc(Hash, v.undefined()),
  leave: rpc(Hash, v.undefined()),
  made: rpc(v.undefined(), v.undefined()),
  bad: rpc(Hash, v.undefined()),
  isBad: rpc(Hash, v.boolean()),
  stats: rpc(v.undefined(), v.object({ made: v.number(), failed: v.number(), waiting: v.number() })),
});
