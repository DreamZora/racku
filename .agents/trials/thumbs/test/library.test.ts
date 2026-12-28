import { expect, test } from "bun:test";
import { RackError } from "racku";
import { bench } from "racku/bench";

const library = new URL("../devices/library.ts", import.meta.url);
const sample = (name: string) => Bun.file(new URL(`../samples/${name}.ppm`, import.meta.url)).bytes();

/** The width and the height of a PPM image. */
function sides(ppm: Uint8Array): number[] {
  const [, width, height] = new TextDecoder().decode(ppm.subarray(0, 32)).split(/\s+/);
  return [Number(width), Number(height)];
}

test("makes a thumbnail, and refuses what is no PPM image", async () => {
  await using device = await bench(library, { form: "chassis" });
  const image = await sample("good");
  const thumbnail = await device.call<Uint8Array>("thumbnail", "make", { image, size: 32 });
  expect(Math.max(...sides(thumbnail))).toBeLessThanOrEqual(32);
  const text = new TextEncoder().encode("not an image");
  await expect(device.call("thumbnail", "make", { image: text, size: 32 })).rejects.toMatchObject({ code: "NOT_PPM" });
});

// api.ts takes these two codes for a bad image.
test.each([
  ["ends-the-process", "RACK_DEVICE_FAULT"],
  ["ends-the-process-too", "RACK_DEVICE_FAULT"],
  ["never-returns", "RACK_DEVICE_FAULT"],
])(
  "%s fails its call, and the library comes back",
  async (name, code) => {
    await using device = await bench(library, { form: "chassis", watchdog: 1_000 });
    const make = async (sampleName: string) =>
      device.call<Uint8Array>("thumbnail", "make", { image: await sample(sampleName), size: 16 });
    await expect(make(name)).rejects.toMatchObject({ code });
    for (;;) {
      try {
        expect(Math.max(...sides(await make("good")))).toBeLessThanOrEqual(16);
        break;
      } catch (error) {
        if (!(error instanceof RackError && error.code === "RACK_LINK_DOWN")) throw error;
        await Bun.sleep(20);
      }
    }
  },
  15_000,
);

test("can be changed while it is stuck, as with the hookTimeout of main.ts", async () => {
  await using device = await bench(library, { form: "chassis", hookTimeout: 2_000 });
  const image = await sample("never-returns");
  const stuck = expect(device.call("thumbnail", "make", { image, size: 16 })).rejects.toMatchObject({
    code: "RACK_DEVICE_FAULT",
  });
  await Bun.sleep(200);
  await device.swap();
  await stuck;
  await device.call("thumbnail", "make", { image: await sample("good"), size: 16 });
}, 15_000);
