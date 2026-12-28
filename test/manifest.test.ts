/**
 * Tests for rack manifests and slot descriptions.
 *
 * @decision .agents/decisions/261112_043034-device-api.md#rack-manifest
 * @decision .agents/decisions/261115_222025-p0-api-details.md#names
 */
import { describe, expect, test } from "bun:test";
import { join, parse, resolve } from "node:path";
import { RackError, type RackSpec, rack, slot } from "racku";
import { isRackManifest, parseAddress } from "../src/manifest.ts";
import { fileKey, keyOfSource, type Packaged, sourceOfKey } from "../src/packaged.ts";
import { formsOf } from "../src/rack.ts";

function rejectionCode(define: () => unknown): string | undefined {
  try {
    define();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return undefined;
}

describe("slot", () => {
  test("accepts a path or a file: URL", () => {
    expect(slot("./devices/a.ts").source).toBe("./devices/a.ts");
    const url = new URL("file:///srv/app/devices/a.ts");
    expect(slot(url, { name: "a", config: { x: 1 } })).toMatchObject({
      source: url,
      name: "a",
      config: { x: 1 },
    });
  });

  test.each([
    ["an empty path", () => slot("")],
    ["a URL that is not file:", () => slot(new URL("https://example.com/a.ts"))],
    ["a name with a dot", () => slot("./a.ts", { name: "a.b" })],
    ["a name starting with a dash", () => slot("./a.ts", { name: "-a" })],
  ])("rejects %s with RACK_MANIFEST", (_label, define) => {
    expect(rejectionCode(define)).toBe("RACK_MANIFEST");
  });
});

describe("rack", () => {
  // @doc docs/concepts.md#the-rack
  test("defaults to 42U and orders slots from the bottom up", () => {
    const manifest = rack("shop", { slots: { 5: slot("./b.ts"), 1: slot("./a.ts") } });
    expect(manifest.size).toBe(42);
    expect(manifest.slots.map((s) => s.u)).toEqual([1, 5]);
    expect(manifest.patch).toEqual([]);
    expect(isRackManifest(manifest)).toBe(true);
    expect(isRackManifest({ name: "shop" })).toBe(false);
  });

  // @doc docs/guides/running.md#a-layout-that-follows-data
  test("size gives a rack more slots than 42", () => {
    expect(rack("greeters", { size: 100, slots: { 99: slot("./a.ts") } }).size).toBe(100);
    expect(rejectionCode(() => rack("greeters", { slots: { 43: slot("./a.ts") } }))).toBe(
      "RACK_MANIFEST",
    );
  });

  test.each([
    ["an empty name", () => rack("", { slots: {} })],
    ["a non-integer size", () => rack("r", { size: 1.5, slots: {} })],
    ["slot 0", () => rack("r", { slots: { 0: slot("./a.ts") } })],
    ["a slot above the size", () => rack("r", { size: 4, slots: { 5: slot("./a.ts") } })],
    [
      "a slot that is not a slot()",
      () => rack("r", { slots: { 1: { source: "./a.ts" } as never } }),
    ],
    ["a malformed patch", () => rack("r", { slots: {}, patch: [["a", "b.c"]] })],
  ])("rejects %s with RACK_MANIFEST", (_label, define) => {
    expect(rejectionCode(define)).toBe("RACK_MANIFEST");
  });

  // @decision .agents/decisions/261118_071513-http-panel-device.md#manifests
  test("rejects a panel section with RACK_MANIFEST, pointing to httpPanel()", () => {
    // Manifests written for 0.3 still have it; the types no longer do.
    const old = { slots: {}, panel: { http: { port: 3000, routes: {} } } } as never;
    expect(() => rack("r", old)).toThrow(
      new RackError(
        "RACK_MANIFEST",
        "rack r: the panel section is gone; mount httpPanel() from racku/std in a slot, or list it in a scanned rack's devices and roots",
      ),
    );
    expect(rejectionCode(() => rack("r", old))).toBe("RACK_MANIFEST");
  });
});

// The values that each option takes have their tests in test/options.test.ts.
// @doc docs/reference/api.md#manifests
// @doc docs/guides/racks.md#options-that-tune-the-rack
// @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#the-field
describe.each([
  ["placed", { slots: {} }],
  ["scanned", { devices: ["./devices"] }],
])("the options of a %s rack", (_kind, spec) => {
  /** Every option, each with a value other than its default. */
  const all = {
    callTimeout: 45_000,
    hookTimeout: 60_000,
    drainTimeout: 5_000,
    probation: 0,
    historyLimit: 32,
    watchdog: 30_000,
    queueLimit: 500,
    logLimit: 2_000,
  };
  const define = (fields: object) => () => rack("library", { ...spec, ...fields } as RackSpec);
  const refused = (fields: object) => {
    try {
      define(fields)();
    } catch (error) {
      if (error instanceof RackError) return `${error.code}: ${error.message}`;
      throw error;
    }
    return undefined;
  };

  test("the manifest keeps each that has a value, frozen, and one that is undefined or null counts as left out, as do options themselves", () => {
    const { options } = define({ options: all })();
    expect(options).toStrictEqual(all);
    expect(Object.isFrozen(options)).toBe(true);
    for (const fields of [
      {},
      { options: undefined },
      { options: null },
      { options: { watchdog: undefined, probation: null, watchdgo: undefined, plan: null } },
      // Beside `options`, too, a name without a value does nothing.
      { watchdog: undefined, probation: null },
    ]) {
      expect(define(fields)().options).toStrictEqual({});
    }
  });

  test.each(["watchdgo", "Watchdog", "toString", "baseDir", "plan", "control", "faultInjection"])(
    "a name that isn't one of them, such as %s, fails with RACK_MANIFEST, which lists them",
    (name) => {
      expect(refused({ options: { watchdog: 30_000, [name]: true } })).toBe(
        `RACK_MANIFEST: rack library: options.${name} is not one of the options that a manifest gives: ${Object.keys(all).join(", ")}`,
      );
    },
  );

  test("one of them beside options fails with RACK_MANIFEST, which shows where it goes, and any other field that rack() doesn't know does nothing", () => {
    for (const [name, value] of Object.entries(all)) {
      expect(refused({ [name]: value })).toBe(
        `RACK_MANIFEST: rack library: ${name} goes into options, as options: { ${name}: ... }`,
      );
    }
    expect(define({ option: { watchdog: 5 }, plan: false, notes: "x" })().options).toEqual({});
  });

  test.each([
    ["a number", 30_000],
    ["a string", "watchdog"],
    ["false", false],
    ["an array", [30_000]],
    ["a function", () => all],
  ])("options that are %s fail with RACK_MANIFEST", (_label, options) => {
    expect(refused({ options })).toBe("RACK_MANIFEST: rack library: options must be an object");
  });
});

// @doc docs/reference/api.md#manifests
// @doc docs/guides/racks.md#placing-devices-by-hand
// @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
// @decision .agents/decisions/261211_025602-chassis-details.md#placed-racks
describe("the form of a device", () => {
  test("slot() keeps the form that its options give, sled or chassis, and none when they give none", () => {
    expect(slot("./a.ts", { form: "chassis" }).form).toBe("chassis");
    expect(slot("./a.ts", { form: "sled" }).form).toBe("sled");
    expect(slot("./a.ts").form).toBeUndefined();
    const manifest = rack("r", { slots: { 1: slot("./a.ts", { form: "chassis" }) } });
    expect(manifest.slots[0]?.spec.form).toBe("chassis");
  });

  test.each([
    ["a string other than sled and chassis", "process"],
    ["the wrong case", "Chassis"],
    ["a boolean", true],
    ["null", null],
  ])("slot() rejects %s as a form with RACK_MANIFEST", (_label, form) => {
    expect(() => slot("./a.ts", { form: form as never })).toThrow(
      new RackError(
        "RACK_MANIFEST",
        `form must be "sled" or "chassis", not ${typeof form === "string" ? JSON.stringify(form) : `a ${typeof form}`}`,
      ),
    );
  });

  // Any object can carry the brand of a spec, which is Symbol.for("racku.slot").
  test("rack() checks the form of each slot's spec again, as a spec that carries the brand can be forged", () => {
    const forged = {
      [Symbol.for("racku.slot")]: true,
      source: "./a.ts",
      name: undefined,
      config: undefined,
      form: "process",
    } as never;
    expect(() => rack("r", { slots: { 3: forged } })).toThrow(
      new RackError(
        "RACK_MANIFEST",
        'rack r: slot 3: form must be "sled" or "chassis", not "process"',
      ),
    );
  });

  test("a placed rack with chassis paths fails with RACK_MANIFEST, which says that a slot's spec takes the form", () => {
    const placed = { slots: { 1: slot("./a.ts") }, chassis: ["devices"] } as never;
    expect(() => rack("r", placed)).toThrow(
      new RackError(
        "RACK_MANIFEST",
        'rack r: chassis paths are for a scanned rack; in a placed rack, a slot\'s spec takes the form of its device, as slot(source, { form: "chassis" })',
      ),
    );
  });
});

describe("scanned manifests", () => {
  // @decision .agents/decisions/261116_233919-automatic-assembly.md#scanned-manifests
  test("keeps devices, roots, use, and config, and has no slots or patches", () => {
    const manifest = rack("app", {
      devices: ["./devices", slot("./vendor/kv.ts", { name: "cache" })],
      roots: ["web"],
      use: { "kv/v1": "cache", "web.store": "cache" },
      config: { web: { port: 1 } },
    });
    expect(manifest.slots).toEqual([]);
    expect(manifest.patch).toEqual([]);
    expect(manifest.scan?.roots).toEqual(["web"]);
    expect(manifest.scan?.use).toEqual({ "kv/v1": "cache", "web.store": "cache" });
  });

  test.each([
    ["slots and devices together", () => rack("r", { slots: {}, devices: ["./d"] } as never)],
    ["a rack name that cannot name a plan file", () => rack("my rack", { devices: ["./d"] })],
    ["no devices", () => rack("r", { devices: [] })],
    [
      "a device entry that is neither a path nor a slot()",
      () => rack("r", { devices: [42 as never] }),
    ],
    ["a root that is not a model name", () => rack("r", { devices: ["./d"], roots: ["a.b"] })],
    [
      "a use key that is neither a connector id nor <model>.<need>",
      () => rack("r", { devices: ["./d"], use: { kv: "x" } }),
    ],
    [
      "a use value that is not a model name",
      () => rack("r", { devices: ["./d"], use: { "kv/v1": "a b" } }),
    ],
  ])("rejects %s with RACK_MANIFEST", (_label, define) => {
    expect(rejectionCode(define)).toBe("RACK_MANIFEST");
  });
});

// @doc docs/reference/api.md#manifests
// @doc docs/guides/racks.md#scanned-racks
// @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
// @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
describe("chassis paths in a scanned manifest", () => {
  test("keeps them as relative paths with / separators, once each, . included, and none by default", () => {
    const manifest = rack("r", {
      devices: ["./devices"],
      chassis: ["./devices/", "plugins\\native.ts", "devices", ".", "./a/../b"],
    });
    expect(manifest.scan?.chassis).toEqual(["devices", "plugins/native.ts", ".", "b"]);
    expect(rack("r", { devices: ["./devices"] }).scan?.chassis).toEqual([]);
  });

  test.each([
    ["chassis that isn't an array", "rack r: chassis must be an array of paths", "devices"],
    ["an entry that isn't a string", "rack r: each entry of chassis is a path", [3]],
    ["an empty entry", "rack r: each entry of chassis is a path", [""]],
    [
      "a path outside the base directory",
      "rack r: chassis path ../shared must be a relative path inside the base directory",
      ["../shared"],
    ],
    [
      "an absolute path",
      "rack r: chassis path /srv/app/devices must be a relative path inside the base directory",
      ["/srv/app/devices"],
    ],
    ["the root", "rack r: chassis path / must be a relative path inside the base directory", ["/"]],
    [
      "the root of the current drive on Windows",
      "rack r: chassis path \\ must be a relative path inside the base directory",
      ["\\"],
    ],
    [
      "the root by another name",
      "rack r: chassis path /. must be a relative path inside the base directory",
      ["/."],
    ],
    [
      "a path with a drive letter",
      "rack r: chassis path C:/app/devices must be a relative path inside the base directory",
      ["C:/app/devices"],
    ],
  ])("rejects %s with RACK_MANIFEST", (_label, message, chassis) => {
    expect(() => rack("r", { devices: ["./devices"], chassis: chassis as never })).toThrow(
      new RackError("RACK_MANIFEST", message),
    );
  });

  // Any object can carry the brand of a spec, which is Symbol.for("racku.slot").
  test("checks the form of each spec in devices again, as a spec that carries the brand can be forged", () => {
    const forged = {
      [Symbol.for("racku.slot")]: true,
      source: "./a.ts",
      name: undefined,
      config: undefined,
      form: "process",
    } as never;
    expect(() => rack("r", { devices: ["./devices", forged] })).toThrow(
      new RackError(
        "RACK_MANIFEST",
        'rack r: devices[1]: form must be "sled" or "chassis", not "process"',
      ),
    );
  });
});

// @doc docs/guides/racks.md#scanned-racks
// @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
// @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
describe("the forms of a scanned rack's files", () => {
  const base = resolve("/", "srv", "app");
  /**
   * A file of the app, by its path from the base directory with `/`, as a native path, with the
   * key that the rack gives it under `bun`, where the path is its real path.
   */
  const file = (path: string, form?: "sled" | "chassis") => {
    const native = join(base, ...path.split("/"));
    return { source: native, key: fileKey(native, base), form };
  };
  const forms = (chassis: string[], ...files: ReturnType<typeof file>[]) => formsOf(files, chassis);

  test("a chassis path covers the file that it names, and those under it, by whole names", () => {
    expect(
      forms(
        ["devices"],
        file("devices/a.ts"),
        file("devices/deep/b.ts"),
        file("devices-old/c.ts"),
        file("devicesx.ts"),
        file("dev/d.ts"),
      ),
    ).toEqual(["chassis", "chassis", "sled", "sled", "sled"]);
    expect(
      forms(
        ["devices/a.ts", "dev"],
        file("devices/a.ts"),
        file("devices/a.tsx"),
        file("devices/b.ts"),
      ),
    ).toEqual(["chassis", "sled", "sled"]);
    expect(forms(["devices/a"], file("devices/a.ts"), file("devices/a/b.ts"))).toEqual([
      "sled",
      "chassis",
    ]);
    expect(forms([], file("devices/a.ts"))).toEqual(["sled"]);
  });

  test(". covers every file of the app, and no file in node_modules or outside the base directory", () => {
    const outside = (path: string) => {
      const native = resolve(base, ...path.split("/"));
      return { source: native, key: fileKey(native, base), form: undefined };
    };
    expect(
      forms(
        ["."],
        file("a.ts"),
        file("devices/deep/b.ts"),
        file("node_modules/racku/src/std/memkv.ts"),
        file("devices/node_modules/pkg/c.ts"),
        outside("../shared/d.ts"),
        outside("../app2/e.ts"),
        outside("../ap/f.ts"),
      ),
    ).toEqual(["chassis", "chassis", "sled", "sled", "sled", "sled", "sled"]);
  });

  test("a spec's form makes its file's form, for every item of the file, and specs of one file must agree", () => {
    expect(
      forms(
        [],
        file("devices/a.ts"),
        file("devices/a.ts", "chassis"),
        file("devices/a.ts"),
        file("devices/b.ts", "sled"),
      ),
    ).toEqual(["chassis", "chassis", "chassis", "sled"]);
    const source = join(base, "devices", "a.ts");
    for (const chassis of [[], ["devices"]]) {
      expect(() =>
        forms(
          chassis,
          file("devices/a.ts", "chassis"),
          file("devices/a.ts"),
          file("devices/a.ts", "sled"),
        ),
      ).toThrow(
        new RackError(
          "RACK_MANIFEST",
          `${source}: its specs in devices give it both forms, sled and chassis, and every model of a file runs in the file's form`,
        ),
      );
    }
    expect(() => forms(["devices"], file("devices/a.ts"), file("devices/a.ts", "sled"))).toThrow(
      new RackError(
        "RACK_MANIFEST",
        `${source}: a spec in devices gives it form "sled", but the chassis path devices covers it`,
      ),
    );
  });

  test("a file is the one that its key names, whatever path reached it", () => {
    const real = join(base, "devices", "a.ts");
    const link = {
      source: join(base, "links", "a.ts"),
      key: fileKey(real, base),
      form: "chassis" as const,
    };
    expect(forms([], file("devices/a.ts"), link)).toEqual(["chassis", "chassis"]);
    expect(() => forms([], file("devices/a.ts", "sled"), link)).toThrow(
      "its specs in devices give it both forms",
    );
    expect(forms(["links"], { ...link, form: undefined })).toEqual(["sled"]);
  });

  // An executable finds a file's firmware by the key that rack compile packaged it under, and the
  // chassis paths cover that key: its root, under which the files keyed with ~/ lie, can lie inside
  // its base directory, as when the executable is at / in a container.
  test("in an executable, a file's key is the one that it was packaged under, also when the executable's root lies inside its base directory", () => {
    const root = process.platform === "win32" ? "B:\\~BUN\\root" : "/$bunfs/root";
    const keys = [
      "a.ts",
      "devices/deep/b.ts",
      "~/node_modules/racku/src/std/memkv.ts",
      "~/devices/node_modules/pkg/c.ts",
      "~/_up_/shared/d.ts",
    ];
    for (const baseDir of [parse(root).root, base]) {
      // keyOfSource() and sourceOfKey() read only these two of the executable's packaged rack.
      const exe = { root, baseDir } as Packaged;
      const files = keys.map((key) => {
        const source = sourceOfKey(key, exe);
        return { source, key: keyOfSource(source, exe), form: undefined };
      });
      expect([baseDir, files.map((file) => file.key)]).toEqual([baseDir, keys]);
      expect([baseDir, formsOf(files, ["."])]).toEqual([
        baseDir,
        ["chassis", "chassis", "sled", "sled", "sled"],
      ]);
    }
  });
});

describe("parseAddress", () => {
  test("splits <device>.<port>", () => {
    expect(parseAddress("orders.http")).toEqual({ device: "orders", port: "http" });
  });

  test.each(["orders", ".http", "orders.", "a.b.c", "or ders.http"])("rejects %s", (address) => {
    expect(rejectionCode(() => parseAddress(address))).toBe("RACK_MANIFEST");
  });
});
