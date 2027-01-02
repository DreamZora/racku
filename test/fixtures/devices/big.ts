import { device } from "racku";
import { Http, httpHandler } from "racku/std";
import * as v from "valibot";

/**
 * Answers with a body in memory of the size that `?size=` names. Bodies up to 128 MiB go back to
 * the panel whole, so that a test can send one larger than a system's socket buffers can take, and
 * with a `streamThreshold` of 0, each goes as a stream.
 */
export default device({
  model: "big",
  config: v.optional(v.object({ streamThreshold: v.number() }), {
    streamThreshold: 128 * 1024 * 1024,
  }),
  provides: { http: Http },
  powerOn: ({ config }) => ({
    http: httpHandler({
      fetch: (request) => {
        const size = Number(new URL(request.url).searchParams.get("size") ?? 0);
        return new Response(new Uint8Array(size).fill(7));
      },
      streamThreshold: config.streamThreshold,
    }),
  }),
});
