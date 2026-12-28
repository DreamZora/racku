// The HTTP API. It gives the library one image at a time, so that a crash or a hang of the library
// tells which image is bad, and no other call fails with it.
import { device, RackError } from "racku";
import { Http, httpHandler } from "racku/std";
import * as v from "valibot";
import { Tally, Thumbnail } from "../connectors.ts";

const needs = { library: Thumbnail, tally: Tally };

/** The last turn at the library. */
let turn: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const result = turn.then(task);
  turn = result.catch(() => {});
  return result;
}

const codeOf = (error: unknown) => (error instanceof RackError ? error.code : undefined);

const badImage = () => new Response("the library fails on this image", { status: 422 });

export default device({
  model: "api",
  needs,
  provides: { http: Http },
  config: v.optional(v.object({
    // How long the library has for one image. Above what the watchdog and hookTimeout of main.ts
    // take to end a library that is stuck, so that it only ends a call that neither of them does.
    libraryTimeout: v.optional(v.number(), 8_000),
    // How long to wait for a library that is down, such as while it starts again after a crash.
    downTimeout: v.optional(v.number(), 10_000),
  }), {}),
  powerOn(ctx) {
    async function make(image: Uint8Array, size: number, hash: string): Promise<Response> {
      // An image that waited behind a copy of itself is not given to the library again.
      if (await ctx.ports.tally.isBad(hash)) return badImage();
      const downUntil = Date.now() + ctx.config.downTimeout;
      for (;;) {
        try {
          const thumbnail = await ctx.ports.library.make({ image, size }, { timeout: ctx.config.libraryTimeout });
          await ctx.ports.tally.made(undefined);
          return new Response(thumbnail, { headers: { "content-type": "image/x-portable-pixmap" } });
        } catch (error) {
          const code = codeOf(error);
          if (code === "NOT_PPM") return new Response("not a binary PPM image", { status: 400 });
          // The library crashed, or hung until the watchdog or the timeout ended the call.
          if (code === "RACK_DEVICE_FAULT" || code === "RACK_TIMEOUT") {
            ctx.log.warn("a bad image", { hash, code });
            await ctx.ports.tally.bad(hash);
            return badImage();
          }
          // The call never reached the library, which is starting again.
          if (code !== "RACK_LINK_DOWN" || Date.now() > downUntil) throw error;
          await Bun.sleep(20);
        }
      }
    }

    async function thumbnail(request: Request, url: URL): Promise<Response> {
      const wanted = url.searchParams.get("size") ?? "128";
      const size = Number(wanted);
      if (!/^\d+$/.test(wanted) || size < 1 || size > 512) {
        return new Response("size is 1 to 512", { status: 400 });
      }
      const image = new Uint8Array(await request.arrayBuffer());
      if (image.length === 0) return new Response("the body is empty", { status: 400 });
      const hash = new Bun.CryptoHasher("sha256").update(image).digest("base64");
      if (await ctx.ports.tally.isBad(hash)) return badImage();
      await ctx.ports.tally.enter(hash);
      try {
        return await oneAtATime(() => make(image, size, hash));
      } finally {
        await ctx.ports.tally.leave(hash);
      }
    }

    return {
      http: httpHandler(async (request) => {
        const url = new URL(request.url);
        const method = url.pathname === "/stats" ? "GET" : "POST";
        if (request.method !== method) return new Response(null, { status: 405, headers: { allow: method } });
        if (method === "GET") return Response.json(await ctx.ports.tally.stats(undefined));
        // A web page of another origin can reach 127.0.0.1, and this request changes the counts.
        const origin = request.headers.get("origin");
        if (origin !== null && origin !== url.origin) return new Response("forbidden", { status: 403 });
        return thumbnail(request, url);
      }),
    };
  },
});
