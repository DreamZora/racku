/**
 * `rack compile`: packages a rack into one executable with the `compile` option of `Bun.build`.
 * The executable holds the manifest, the rack runtime and its Worker host, the firmware of every
 * device that the manifest mounts, and the packages that the app declares and the firmware
 * imports, for firmware built from outside files.
 *
 * The firmware is built as an executable builds outside files: racku comes from the Worker
 * host, and `import.meta` paths are the executable's, which the same plugin gives the manifest
 * and the modules of racku in the executable; see `packaged.ts`.
 *
 * The executable also packages the chassis bridge and host, and starts itself as each `chassis`
 * child: its main entry runs the host packaged inside it when its first argument is exactly the
 * host's, before it reads its command line or loads its manifest, and names the build that
 * `rack compile` wrote into it.
 *
 * @decision .agents/decisions/261120_011627-single-executables.md#compiling-a-rack
 * @decision .agents/decisions/261210_082430-chassis-form.md#executables-and-the-bench
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
import { realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compiledBuild, HOST_ARGUMENT } from "./chassis/wire.ts";
import { RackError } from "./errors.ts";
import {
  buildFirmware,
  declaredDependencies,
  describeBuildError,
  NO_MACROS,
  packagedImportMeta,
  privateRackDir,
  tsconfigFor,
} from "./firmware.ts";
import type { RackManifest } from "./manifest.ts";
import { fileKey, type PackagedTable } from "./packaged.ts";
import { deviceFiles } from "./rack.ts";

/** racku's own directory, whose `src/` the executable's entries import. */
const PACKAGE_DIR = realpathSync(join(import.meta.dir, ".."));

/** Options of {@link compileRack}. */
export interface CompileOptions {
  /**
   * The executable's path; by default the rack's name, next to the manifest, with `.exe` for
   * Windows.
   */
  outfile?: string;
  /** One of Bun's targets, such as `bun-windows-x64`; by default the system that compiles. */
  target?: string;
}

/** What {@link compileRack} wrote. */
export interface CompileResult {
  outfile: string;
  /** The executable's size in bytes. */
  size: number;
  /** Each packaged device file, by its path from the manifest's directory, with its hash. */
  devices: { file: string; hash: string }[];
}

/**
 * Packages a rack into one executable.
 *
 * @param manifestPath The manifest's absolute path.
 * @param manifest The manifest, loaded from that path.
 * @returns What it wrote.
 * @throws Error with the build's messages when a device file, or the executable, fails to build;
 *   no executable is written then.
 * @throws RackError `RACK_MANIFEST` for a manifest with hot-plug directories.
 */
export async function compileRack(
  manifestPath: string,
  manifest: RackManifest,
  options: CompileOptions = {},
): Promise<CompileResult> {
  // Executables run no hot-plug devices: their outside files replace packaged ones, and add none.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#executables-and-security
  if ((manifest.scan?.hotplug.length ?? 0) > 0) {
    throw new RackError(
      "RACK_MANIFEST",
      `${basename(manifestPath)} has hot-plug directories, which an executable doesn't run; run the rack with rack start`,
    );
  }
  const appDir = realpathSync(dirname(manifestPath));
  // Inside the app, so that the packages the entries import resolve from its node_modules.
  const work = join(appDir, ".rack", "compile");
  await privateRackDir(appDir);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  try {
    const sources = new Map<string, string>();
    const add = (path: string): string => {
      const real = realpathSync(path);
      const key = fileKey(real, appDir);
      sources.set(key, real);
      return key;
    };
    const scans: PackagedTable["scans"] = {};
    if (manifest.scan === undefined) {
      for (const { spec } of manifest.slots) add(sourcePath(spec.source, appDir));
    } else {
      for (const entry of manifest.scan.devices) {
        if (typeof entry === "string") {
          const dir = resolve(appDir, entry);
          scans[fileKey(realpathSync(dir), appDir)] = (await deviceFiles(dir)).map(add);
        } else {
          add(sourcePath(entry.source, appDir));
        }
      }
    }

    const declared = new Set(await declaredDependencies(appDir));
    declared.delete("racku");
    const found = new Set<string>();
    const devices: PackagedTable["devices"] = {};
    const listed: CompileResult["devices"] = [];
    const firmwareFiles: string[] = [];
    for (const [key, source] of sources) {
      const firmware = await buildFirmware(source, appDir, {
        appDir,
        outdir: join(work, "firmware"),
        record: { declared, found },
      });
      firmwareFiles.push(firmware.path);
      devices[key] = { file: slashes(relative(work, firmware.path)), hash: firmware.hash };
      listed.push({ file: slashes(relative(appDir, source)), hash: firmware.hash });
    }

    const carried: PackagedTable["carried"] = {};
    const carriedFiles: string[] = [];
    for (const [index, specifier] of [...found].sort().entries()) {
      const file = join(work, "carried", `${index}.ts`);
      const name = JSON.stringify(specifier);
      await Bun.write(
        file,
        `export * from ${name};\nimport * as all from ${name};\nexport default (all as { default?: unknown }).default;\n`,
      );
      carriedFiles.push(file);
      carried[specifier] = `carried/${index}.js`;
    }

    const plans: PackagedTable["plans"] = {};
    if (manifest.scan !== undefined) {
      const name = `${manifest.name}.plan`;
      const file = Bun.file(join(appDir, name));
      if (await file.exists()) plans[name] = await file.text();
    }

    const table: PackagedTable = {
      rack: manifest.name,
      worker: "worker.js",
      bridge: "bridge.js",
      // Each compile gives its executable a build of its own, which its chassis children name: a
      // file that replaces the executable while its rack runs starts children of another build.
      // @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
      build: compiledBuild(crypto.randomUUID()),
      devices,
      carried,
      scans,
      plans,
    };
    const src = (file: string) => JSON.stringify(slashes(join(PACKAGE_DIR, "src", file)));
    // The prelude runs first in every entry: packaged modules call what it installs for their
    // import.meta paths as they load.
    await Bun.write(
      join(work, "prelude.ts"),
      [
        'import { fileURLToPath } from "node:url";',
        `import { installImportMeta } from ${src("packaged.ts")};`,
        'installImportMeta(fileURLToPath(new URL(".", import.meta.url)));',
        "",
      ].join("\n"),
    );
    // The executable runs the chassis host when its first argument is exactly the host's, before
    // it reads its command line or loads its manifest, and takes nothing else from its command
    // line. Both branches import their modules when they run, so a child loads neither the
    // command line's, the rack's, nor the dashboard's.
    // @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
    await Bun.write(
      join(work, "main.ts"),
      [
        'import "./prelude.ts";',
        `import { entryUrl } from ${src("packaged.ts")};`,
        `const table = ${JSON.stringify(table)};`,
        `if (process.argv[2] === ${JSON.stringify(HOST_ARGUMENT)}) {`,
        `  const { runChassisHost } = await import(${src("chassis/host.ts")});`,
        "  runChassisHost({ workerUrl: entryUrl(table.worker), build: table.build });",
        "} else {",
        `  const { runExecutable } = await import(${src("executable.ts")});`,
        `  await runExecutable(table, () => import(${JSON.stringify(slashes(manifestPath))}));`,
        "}",
        "",
      ].join("\n"),
    );
    // The chassis bridge, which the Worker of a chassis instance runs in place of the Worker host.
    await Bun.write(
      join(work, "bridge.ts"),
      ['import "./prelude.ts";', `import ${src("chassis/bridge.ts")};`, ""].join("\n"),
    );
    await Bun.write(
      join(work, "worker.ts"),
      [
        'import "./prelude.ts";',
        `import * as racku from ${src("index.ts")};`,
        `import { HOST_MODULES } from ${src("packaged.ts")};`,
        `import * as std from ${src("std/index.ts")};`,
        `import ${src("worker.ts")};`,
        "// Firmware takes racku from here, so it shares the host's copy.",
        '(globalThis as Record<symbol, unknown>)[HOST_MODULES] = { racku, "racku/std": std };',
        "",
      ].join("\n"),
    );

    const target = options.target;
    const windows =
      target === undefined ? process.platform === "win32" : target.includes("windows");
    let outfile = resolve(options.outfile ?? join(dirname(manifestPath), manifest.name));
    if (windows && !outfile.toLowerCase().endsWith(".exe")) outfile += ".exe";
    const generated = `${work}${sep}`;
    let output: Bun.BuildOutput;
    try {
      output = await Bun.build({
        // The first entry point is the executable's main module.
        entrypoints: [
          join(work, "main.ts"),
          join(work, "worker.ts"),
          join(work, "bridge.ts"),
          ...firmwareFiles,
          ...carriedFiles,
        ],
        // The table names each entry by its path from here. Bun 1.4.4 and 1.5.0 find the common
        // directory of eight entries at most, and name those of a larger rack from the directory
        // where they run, so that the executable would find neither its Worker host nor its devices.
        root: work,
        target: "bun",
        compile: {
          outfile,
          ...(target === undefined ? {} : { target: target as Bun.Build.CompileTarget }),
          // The executable reads neither bunfig.toml where it starts, whose preload would run
          // code from that directory in the rack, nor .env, which could set its control token:
          // its environment comes from the program that starts it.
          // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
          autoloadBunfig: false,
          autoloadDotenv: false,
        },
        plugins: [packagedImportMeta(appDir, (path) => path.startsWith(generated))],
        tsconfig: await tsconfigFor(work, appDir, appDir),
        ...NO_MACROS,
      });
    } catch (error) {
      throw new Error(`the executable failed to build: ${describeBuildError(error)}`);
    }
    if (!output.success) {
      throw new Error(`the executable failed to build: ${describeBuildError(output.logs)}`);
    }
    return { outfile, size: Bun.file(outfile).size, devices: listed };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** The path of a device file that the manifest names, relative to the manifest's directory. */
function sourcePath(source: string | URL, appDir: string): string {
  return source instanceof URL ? fileURLToPath(source) : resolve(appDir, source);
}

/** A path with `/` between its parts. */
function slashes(path: string): string {
  return path.split(sep).join("/");
}
