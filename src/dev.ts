/**
 * Watching a base directory, and reloading the rack after changes: `rack dev`'s, and an
 * executable's with `--watch`.
 *
 * Reloading goes through the swap process, which replaces the devices whose firmware hash changed,
 * and others only in a group with them; `bun --hot` is not involved. Under `rack dev`, an edited manifest is imported again
 * and handed to the running rack, which moves to its new layout.
 *
 * @decision .agents/decisions/261112_035943-hot-swap.md#firmware
 * @decision .agents/decisions/261115_222025-p0-api-details.md#command-line
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
 * @decision .agents/decisions/261120_221450-watching-outside-files.md
 * @decision .agents/decisions/261121_034144-watching-the-parent-directory.md
 * @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md
 * @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
 */
import { type FSWatcher, statSync, watch } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, dirname, extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { cutMessage } from "./errors.ts";
import { buildFirmware } from "./firmware.ts";
import type { LogEntry } from "./log.ts";
import { isRackManifest, type RackManifest } from "./manifest.ts";
import type { RackHandle, RackLog } from "./rack.ts";

/** Milliseconds of quiet after the last change before a reload starts. */
export const DEBOUNCE_MS = 100;

/**
 * The most milliseconds a reload waits after the first change it applies, so that changes that
 * never pause don't hold it off.
 *
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#when-the-reload-starts
 */
export const MAX_WAIT_MS = 1_000;

/**
 * The kinds of file whose changes reload an executable with `--watch`: those that device files
 * are written in, and JSON, which they often import.
 *
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#what-counts-as-a-change
 */
const DEVICE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
]);

/**
 * What the rack itself writes in its base directory at each build, relative to it: `.rack`, whose
 * mode a build sets again, the firmware directory, and the directories where a build writes first.
 * A reload that counted a change there would bring the next.
 *
 * @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#the-racks-own-builds
 */
const OWN_BUILDS = /^\.rack(?:$|[\\/]firmware(?:-[^\\/]*)?(?:$|[\\/]))/;

/**
 * Whether a file is of a kind that device files are written in, or JSON: what counts as a change
 * for an executable with `--watch`.
 *
 * @param path The file's path, relative to the watched directory.
 */
export function isDeviceFileOrJson(path: string): boolean {
  return DEVICE_FILE_EXTENSIONS.has(extname(path));
}

/** Options of {@link watchAndReload}. */
export interface WatchOptions {
  /** Directory to watch recursively. */
  baseDir: string;
  /**
   * Absolute path of `rack dev`'s manifest; an edit to it is imported again and applied. An
   * executable, whose manifest is packaged, has none.
   */
  manifestPath?: string;
  /**
   * Whether a change to a file counts, by its path relative to `baseDir`: by default, every
   * file. Files in `node_modules`, and files and directories whose names start with a dot, never
   * count, but for the part of a path above the directory that `scope` finds for it. What the rack
   * itself writes in `.rack` as it builds never counts.
   */
  counts?: (path: string) => boolean;
  /**
   * For a watch that looks for some directories of `baseDir` wherever they lie: from a changed
   * file's path relative to `baseDir`, and the watch's event, `rename` or `change`, its path below
   * the directory that holds it, or `undefined` for one whose change doesn't count. `node_modules`
   * and the names that start with a dot then keep a change from counting only in the path that it
   * returns, so that a directory that lies in `node_modules`, or under a name that starts with a
   * dot, is watched too. An empty string, for such a directory itself or a path on the way to it
   * that comes, goes, or moves, counts as a change whatever `counts` says, as an event without a
   * file name does, since all that it holds may have come or gone with it.
   */
  scope?: (path: string, event: string) => string | undefined;
  /** What the log says is watched, as `watching <what> for changes`; the base directory by default. */
  what?: string;
  /**
   * For a watch that begins before the rack reads its files, as a command's does, so that it sees
   * those that change while the rack starts: resolves once the rack runs. The log says then that it
   * watches, and one reload applies what changed before.
   */
  started?: Promise<unknown>;
  /** Writes the watcher's own log entries. */
  log: (entry: LogEntry) => void;
  /**
   * The rack's log, or `undefined` before the rack runs. What says that the watch or a reload
   * failed goes through it, so that the rack's feed of recent events shows it; `log` gets the rest,
   * and all of it without a rack's log.
   */
  rackLog?: () => RackLog | undefined;
}

/**
 * Watches `baseDir` and calls `running.reload()` after changes: {@link DEBOUNCE_MS} after the
 * last change, and at most {@link MAX_WAIT_MS} after the first. One reload runs at a time, and
 * changes during one start one more after it.
 *
 * It also watches the parent of `baseDir`, without recursion, for the base directory's own
 * removal, which Bun 1.4.4 on macOS reports only there.
 *
 * Watching never throws, and never ends the rack. A watch that can't start logs
 * `cannot watch <dir>`; a base directory that is removed, or a watch that fails, stops watching
 * and logs `stopped watching <dir>`; a parent that can't be watched logs a warning, and watching
 * goes on; a reload that fails logs `reload failed: <message>`, with at most 16,384 characters of
 * the message, and watching goes on. These go through the rack's log once the rack runs, but for a
 * reload that fails with the message of its last failure, when none has gone well since: that one
 * goes to `log`, so that the rack's feed of recent events has each failure once until it changes.
 *
 * An edited manifest counts until a reload takes it in full: one that can't be read, that the rack
 * refuses, or that a device's failure keeps from applying whole is brought again at each change.
 *
 * @param running The rack to reload.
 * @param options Directory, manifest path, which changes count, and logger.
 * @returns A function that stops watching.
 */
export function watchAndReload(
  running: Pick<RackHandle, "reload">,
  options: WatchOptions,
): () => void {
  const { baseDir } = options;
  const where = `${baseDir}${sep}`;
  const manifestPath =
    options.manifestPath === undefined ? undefined : resolve(options.manifestPath);
  const counts = options.counts ?? (() => true);
  const log: RackLog = (level, message, data) => {
    const entry: LogEntry = { time: Date.now(), level, message };
    if (data !== undefined) entry.data = data;
    options.log(entry);
  };
  /** Logs that the watch or a reload failed, through the rack's log once the rack runs. */
  const logFailure = (level: "error" | "warn", message: string) => {
    const write = options.rackLog?.() ?? log;
    write(level, message);
  };
  /** Does what logs what the watch says of itself as it begins, once the rack runs. */
  const onceStarted = (say: () => void) => {
    if (options.started === undefined) say();
    else void options.started.then(say);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the first change that the next reload applies arrived. */
  let firstChange: number | undefined;
  let reloading = false;
  let again = false;
  let closed = false;
  let manifestChanged = false;
  /** Whether no reload has taken the manifest's last edit in full yet. */
  let manifestDue = false;
  /** The message with which the last reload failed; `undefined` once one has gone well. */
  let lastFailure: string | undefined;
  let watcher: FSWatcher | undefined;
  /** The parent's watch, for the base directory's own removal. */
  let parentWatcher: FSWatcher | undefined;

  const closeWatch = (closing: FSWatcher | undefined) => {
    try {
      closing?.close();
    } catch {
      // A watch that already failed has nothing left to close.
    }
  };

  const close = () => {
    closed = true;
    clearTimeout(timer);
    closeWatch(watcher);
    closeWatch(parentWatcher);
  };

  // @decision .agents/decisions/261120_221450-watching-outside-files.md#failure-modes
  const stopWatching = (reason: string) => {
    if (closed) return;
    close();
    logFailure("error", `stopped watching ${where}: ${reason}`);
  };

  const reload = async () => {
    if (reloading) {
      again = true;
      return;
    }
    reloading = true;
    await options.started;
    if (closed) return;
    do {
      again = false;
      try {
        await reloadOnce();
        lastFailure = undefined;
      } catch (error) {
        // Cut before it is joined, as the line of a failed operation cuts its error's message.
        // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
        const message = cutMessage(String(error instanceof Error ? error.message : error));
        const write = message === lastFailure ? log : logFailure;
        write("error", `reload failed: ${message}`);
        lastFailure = message;
      }
    } while (again && !closed);
    reloading = false;
  };

  // The device files on disk are those that the edited manifest means, so while the rack refuses
  // it, no reload applies them as the manifest before had them.
  const reloadOnce = async () => {
    let manifest: RackManifest | undefined;
    const edited = manifestChanged;
    manifestChanged = false;
    manifestDue ||= edited;
    if (manifestDue && manifestPath !== undefined) {
      manifest = await importManifest(manifestPath, baseDir);
      const what = edited
        ? "the manifest changed; applying it"
        : "applying the edited manifest again";
      log("info", what, { manifestPath });
    }
    const results = await running.reload(manifest);
    if (manifest !== undefined) manifestDue = results.some((result) => result.error !== undefined);
    if (results.length === 0) log("info", "reload: no firmware changed");
  };

  const due = () => {
    timer = undefined;
    firstChange = undefined;
    if (closed) return;
    // The system reports the removal of a watched directory differently on each system, if at
    // all, but always the removals of what it held, which bring the reload here.
    const gone = goneReason(baseDir);
    if (gone !== undefined) {
      stopWatching(gone);
      return;
    }
    void reload();
  };

  const changed = () => {
    const now = performance.now();
    firstChange ??= now;
    clearTimeout(timer);
    timer = setTimeout(due, Math.max(0, Math.min(DEBOUNCE_MS, firstChange + MAX_WAIT_MS - now)));
  };

  try {
    watcher = watch(baseDir, { recursive: true }, (event, filename) => {
      if (closed) return;
      // No name, as for the watched directory itself or for events the system dropped: anything
      // may have changed.
      if (filename === null || filename === undefined) {
        changed();
        return;
      }
      const relative = filename.toString();
      if (OWN_BUILDS.test(relative)) return;
      const below = options.scope === undefined ? relative : options.scope(relative, event);
      if (below === undefined) return;
      if (below === "") {
        changed();
        return;
      }
      if (below.split(/[\\/]/).some((part) => part === "node_modules" || part.startsWith("."))) {
        return;
      }
      const isManifest = manifestPath !== undefined && resolve(baseDir, relative) === manifestPath;
      if (!isManifest && !counts(relative)) return;
      if (isManifest) manifestChanged = true;
      changed();
    });
  } catch (error) {
    closed = true;
    const reason = error instanceof Error ? error.message : error;
    onceStarted(() => logFailure("error", `cannot watch ${where}: ${reason}`));
    return () => undefined;
  }
  watcher.on("error", (error: unknown) => {
    stopWatching(goneReason(baseDir) ?? (error instanceof Error ? error.message : String(error)));
  });
  parentWatcher = watchParent(
    baseDir,
    () => {
      if (closed) return;
      const gone = goneReason(baseDir);
      if (gone !== undefined) stopWatching(gone);
    },
    (reason) =>
      onceStarted(() =>
        logFailure(
          "warn",
          `cannot watch ${dirname(baseDir)}${sep} for the removal of ${where}: ${reason}`,
        ),
      ),
  );
  onceStarted(() => log("info", `watching ${options.what ?? where} for changes`));

  return close;
}

/**
 * Watches the parent of `dir`, without recursion, and calls `changed` at each event that names
 * `dir`, or names nothing. Bun 1.4.4 on macOS drops the events of a watch about the watched
 * directory itself, such as its removal, which so reaches only the parent's watch.
 *
 * @param failed Called with the reason when the parent can't be watched.
 * @returns The parent's watch; `undefined` for a directory without a parent, or when the parent
 *   can't be watched. A watch that fails later closes itself.
 * @decision .agents/decisions/261121_034144-watching-the-parent-directory.md
 */
function watchParent(
  dir: string,
  changed: () => void,
  failed: (reason: string) => void,
): FSWatcher | undefined {
  const parent = dirname(dir);
  if (parent === dir) return undefined;
  // Without regard to case, as macOS and Windows usually name files: a sibling that differs only
  // in case costs one more check of `dir`, which `changed` makes.
  const name = basename(dir).toLowerCase();
  let parentWatcher: FSWatcher;
  try {
    parentWatcher = watch(parent, { recursive: false }, (_event, filename) => {
      if (filename === null || filename === undefined) changed();
      else if (filename.toString().toLowerCase() === name) changed();
    });
  } catch (error) {
    failed(error instanceof Error ? error.message : String(error));
    return undefined;
  }
  parentWatcher.on("error", () => {
    // The base directory's own watch goes on, and reports what it can.
    try {
      parentWatcher.close();
    } catch {
      // A watch that failed has nothing left to close.
    }
  });
  return parentWatcher;
}

/**
 * Why `dir` can no longer be watched: `it was removed` when it is gone or is no longer a
 * directory, the reason when it can't be read, and `undefined` while it is there.
 */
function goneReason(dir: string): string | undefined {
  try {
    return statSync(dir).isDirectory() ? undefined : "it was removed";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "it was removed";
    return error instanceof Error ? error.message : String(error);
  }
}

/** How often each bundle of a manifest failed as it ran, by the bundle's path. */
const failedRuns = new Map<string, number>();

/**
 * Imports an edited manifest file. Bun 1.4.4 keeps returning its first copy of a module, even
 * for a URL with a new query, so the manifest is bundled like firmware: an edit gives the bundle
 * a new content hash, and with it a new module, helpers included. Each of its files keeps the
 * `import.meta` paths of its own source, as firmware does, so a manifest that reads a file next
 * to it reads the same file as when the rack started.
 *
 * Bun also keeps the error of a module that failed as it ran, such as for a file that it reads and
 * that wasn't there. So the same bundle runs again from a copy, which goes once it ran.
 *
 * @throws Error when the file does not build or does not default-export a rack(), and what the
 *   manifest throws as it runs.
 */
async function importManifest(manifestPath: string, baseDir: string): Promise<RackManifest> {
  const { path } = await buildFirmware(manifestPath, baseDir);
  const failures = failedRuns.get(path) ?? 0;
  const from = failures === 0 ? path : `${path.slice(0, -extname(path).length)}-${failures}.js`;
  if (from !== path) await copyFile(path, from);
  let manifest: unknown;
  try {
    ({ default: manifest } = (await import(pathToFileURL(from).href)) as { default?: unknown });
  } catch (error) {
    failedRuns.set(path, failures + 1);
    throw error;
  } finally {
    if (from !== path) await rm(from, { force: true });
  }
  if (!isRackManifest(manifest))
    throw new Error(`${manifestPath} does not default-export a rack()`);
  return manifest;
}
