// The calls of the library. It can crash or never return, so this device runs `chassis`: see rack.ts.
import { cc, ptr } from "bun:ffi";
import { fileURLToPath } from "node:url";
import { device, RackError } from "racku";
import { Thumbnail } from "../connectors.ts";

export default device({
  model: "library",
  provides: { thumbnail: Thumbnail },
  // An instance that is stuck in the library when its file changes can't take part in a hot swap,
  // which would fail. A cold swap ends it after hookTimeout, and starts the new file all the same.
  swap: "cold",
  powerOn() {
    const { symbols } = cc({
      source: fileURLToPath(new URL("../native/thumb.c", import.meta.url)),
      symbols: { thumb: { args: ["ptr", "int", "int", "ptr", "int"], returns: "int" } },
    });
    return {
      thumbnail: {
        make({ image, size }) {
          const out = new Uint8Array(size * size * 3 + 32);
          const length =
            image.length === 0 ? -1 : symbols.thumb(ptr(image), image.length, size, ptr(out), out.length);
          if (length < 0) throw new RackError("NOT_PPM", "the body is no binary PPM image");
          return out.slice(0, length);
        },
      },
    };
  },
});
