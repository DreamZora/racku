import { expect, test } from "bun:test";
import { RackError } from "racku";
import { bench, stub } from "racku/bench";
import { Tally, Thumbnail } from "../connectors.ts";

/** The api device, with a library that does what the first byte of an image says. */
async function api() {
  const given: string[] = [];
  const bad = new Set<string>();
  let made = 0;
  let down = 2;
  const bench_ = await bench(new URL("../devices/api.ts", import.meta.url), {
    config: { libraryTimeout: 200 },
    needs: {
      library: stub(Thumbnail, {
        make({ image }) {
          const text = new TextDecoder().decode(image);
          if (text === "starting" && down-- > 0) throw new RackError("RACK_LINK_DOWN", "resetting");
          given.push(text);
          if (text === "crash") throw new RackError("RACK_DEVICE_FAULT", "crashed");
          if (text === "hang") return new Promise<Uint8Array>(() => {});
          if (text === "text") throw new RackError("NOT_PPM", "no image");
          return new Uint8Array([1, 2, 3]);
        },
      }),
      tally: stub(Tally, {
        enter: () => undefined,
        leave: () => undefined,
        made: () => {
          made++;
          return undefined;
        },
        bad: (hash) => {
          bad.add(hash);
          return undefined;
        },
        isBad: (hash) => bad.has(hash),
        stats: () => ({ made, failed: bad.size, waiting: 0 }),
      }),
    },
  });
  async function send(body: string, query = "", method = "POST", path = "/thumbnails") {
    const answer = await bench_.call<{ status: number; body: Uint8Array | null }>("http", "handle", {
      method,
      url: `http://localhost${path}${query}`,
      headers: [],
      params: {},
      body: method === "POST" ? new TextEncoder().encode(body) : null,
    });
    return answer;
  }
  return { bench: bench_, given, send };
}

test("answers a thumbnail, 400, and /stats", async () => {
  const { bench, given, send } = await api();
  await using _ = bench;
  expect(await send("good")).toMatchObject({ status: 200, body: new Uint8Array([1, 2, 3]) });
  expect((await send("text")).status).toBe(400);
  expect((await send("")).status).toBe(400);
  for (const size of ["0", "513", "1.5", "x", ""]) expect((await send("good", `?size=${size}`)).status).toBe(400);
  expect(given).toEqual(["good", "text"]);
  const stats = await send("", "", "GET", "/stats");
  expect(JSON.parse(new TextDecoder().decode(stats.body!))).toEqual({ made: 1, failed: 0, waiting: 0 });
});

test("gives a bad image to the library once, however often it comes", async () => {
  const { bench, given, send } = await api();
  await using _ = bench;
  for (const image of ["crash", "hang"]) {
    const answers = await Promise.all([send(image), send(image), send(image), send("good")]);
    expect(answers.map((answer) => answer.status)).toEqual([422, 422, 422, 200]);
    expect((await send(image)).status).toBe(422);
    expect(given.filter((text) => text === image)).toHaveLength(1);
  }
});

test("waits for a library that starts again", async () => {
  const { bench, send } = await api();
  await using _ = bench;
  expect((await send("starting")).status).toBe(200);
});
