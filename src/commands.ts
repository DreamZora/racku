/**
 * What the `rack` command and an executable that `rack compile` made share: their arguments,
 * running a rack with its management endpoint until a signal, `rack ctl stop`, or the end of
 * standard input stops it, printing a plan, sending an operation to a running rack, and finding
 * that rack's endpoint, which `rack dashboard` also reaches it by.
 *
 * @decision .agents/decisions/261112_043034-device-api.md#command-line
 * @decision .agents/decisions/261115_222025-p0-api-details.md#command-line
 * @decision .agents/decisions/261116_233919-automatic-assembly.md#commands-and-management
 * @decision .agents/decisions/261116_233919-automatic-assembly.md#plan-file
 * @decision .agents/decisions/261117_005821-management-endpoint.md#the-command
 * @decision .agents/decisions/261118_173838-running-under-another-program.md
 * @decision .agents/decisions/261120_011627-single-executables.md#running-an-executable
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#on-command-or-as-files-change
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#rack-dashboard
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#rack-ctl-and-the-dashboards-server
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-rack-ctl-prints
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { alive, type Control, type ControlFile, controlPaths, openControl } from "./control.ts";
import { isDeviceFileOrJson, type WatchOptions, watchAndReload } from "./dev.ts";
import { RackError } from "./errors.ts";
import { consoleLogger, jsonLogger, type LogEntry } from "./log.ts";
import { isLogLimit } from "./logbudget.ts";
import { isRackManifest, type RackManifest } from "./manifest.ts";
import {
  planRack,
  type RackHandle,
  rackLog,
  reloadHotplug,
  start,
  sweepUnneededFirmware,
} from "./rack.ts";

/** The program that messages name: `rack`, or an executable's own name. */
let program = "rack";

/** Names the program in the messages that {@link fail} prints. */
export function setProgram(name: string): void {
  program = name;
}

/** Prints a message on standard error and exits with code 1. */
export function fail(message: string): never {
  console.error(`${program}: ${message}`);
  process.exit(1);
}

/** An error's code, when it has one, and message. */
export function describeError(error: unknown): string {
  const code = error instanceof RackError ? `${error.code}: ` : "";
  return `${code}${error instanceof Error ? error.message : String(error)}`;
}

/** Arguments split into positional ones and flags. */
export interface Arguments {
  positional: string[];
  flags: Map<string, string>;
}

/**
 * Splits arguments into positional ones and flags.
 *
 * @param valueFlags Flags that take a value, as `--flag value` or `--flag=value`.
 * @param usage Prints the usage and exits; called on a malformed flag.
 */
export function parseArgs(
  args: string[],
  valueFlags: ReadonlySet<string>,
  usage: () => never,
): Arguments {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];
    if (!valueFlags.has(name)) {
      if (inline !== undefined) usage();
      flags.set(name, "");
      continue;
    }
    const value = inline ?? args[++index];
    if (value === undefined || value === "") usage();
    flags.set(name, value);
  }
  return { positional, flags };
}

/** Loads the default export of a manifest file; exits when it isn't a rack. */
export async function loadManifest(manifestPath: string): Promise<RackManifest> {
  let manifest: unknown;
  try {
    manifest = ((await import(manifestPath)) as { default?: unknown }).default;
  } catch (error) {
    fail(`cannot load ${manifestPath}: ${describeError(error)}`);
  }
  if (!isRackManifest(manifest)) fail(`${manifestPath} does not default-export a rack()`);
  return manifest;
}

/**
 * Prints the plan of a rack. With `--write`, writes the plan file of a scanned rack; with
 * `--check`, exits with code 1 when that file is missing or no longer fits the devices.
 */
export async function printPlan(
  manifestPath: string,
  flags: ReadonlyMap<string, string>,
): Promise<void> {
  if (flags.has("--write") && flags.has("--check")) fail("--write and --check exclude each other");
  const manifest = await loadManifest(manifestPath);
  if (manifest.scan === undefined && (flags.has("--write") || flags.has("--check"))) {
    fail(`${manifestPath} places devices by hand, so it has no plan file`);
  }
  // Plan output goes to stdout; only the rack's warnings and errors reach stderr.
  const logger = (entry: LogEntry) => {
    if (entry.level === "warn" || entry.level === "error") consoleLogger(entry);
  };
  let report: Awaited<ReturnType<typeof planRack>>;
  try {
    report = await planRack(
      manifest,
      { baseDir: dirname(manifestPath), logger },
      flags.has("--write"),
    );
  } catch (error) {
    fail(describeError(error));
  }
  process.stdout.write(report.text);
  if (report.unused.length > 0) console.log(`# unused models: ${report.unused.join(", ")}`);
  // Hot-plug devices aren't in the plan file: they come and go with their files.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#observation
  for (const line of report.hotplug) console.log(`# hot-plug ${line}`);
  for (const { path, reason } of report.leftOut) console.log(`# left out ${path}: ${reason}`);
  const file = report.file;
  if (file === undefined) return;
  const where = file.path;
  if (file.state === "fits") console.log(`# ${where} fits`);
  if (file.state === "reordered") {
    console.log(
      `# ${where} fits, with another order than the priorities give; --write applies them`,
    );
  }
  if (file.state === "missing") console.log(`# ${where} does not exist; --write creates it`);
  if (file.state === "differs") {
    console.log(`# ${where} no longer fits:`);
    for (const difference of file.differences) console.log(`#   ${difference}`);
  }
  if (flags.has("--check") && (file.state === "missing" || file.state === "differs")) {
    process.exit(1);
  }
}

/**
 * Sends one operation to a running rack and prints its result as JSON. The rack is the one whose
 * base directory is `dir`, or the TCP endpoint at `--url`.
 *
 * Without `--url`, the token is the control file's, which goes out only while the process that
 * the file names runs. With `--url`, it is the first line of `--token-file`, or else
 * `RACK_CONTROL_TOKEN`; no token goes on the command line, where other users could read it.
 *
 * @param positional The operation and its arguments.
 * @param dir The base directory of the rack to reach without `--url`.
 * @param usage Prints the usage and exits; called on malformed arguments.
 */
export async function sendOperation(
  positional: string[],
  flags: ReadonlyMap<string, string>,
  dir: string,
  usage: () => never,
): Promise<void> {
  const [op = "", ...rest] = positional;
  const args = ctlArgs(op, rest, flags, usage);
  const endpoint = await findEndpoint(await rackTarget(flags, dir));
  if (typeof endpoint === "string") fail(endpoint);
  // The bound of the dashboard's wait, which covers the answer's body as well as its arrival.
  // @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rack-ctl-waits-within-bounds
  const limit = boundOf(op);
  let response: Response;
  let text: string;
  try {
    response = await postOperation(endpoint, op, args, AbortSignal.timeout(limit));
    text = await response.text();
  } catch (error) {
    if ((error as { name?: unknown }).name === "TimeoutError") fail(unanswered(op, limit));
    fail(`cannot reach the rack: ${describeError(error)}`);
  }
  if (!response.ok) {
    // The endpoint answers a defect of its own with HTTP 500 and the JSON of an error.
    // @decision .agents/decisions/261210_222701-error-data-in-reports.md#rack-ctl-and-the-dashboards-server
    const error = endpointError(text);
    const status = `the rack answered ${response.status} ${response.statusText}`;
    fail(error === undefined ? status : `${status}: ${error.code}: ${error.message}`);
  }
  const body = JSON.parse(text) as
    | { ok: true; value: unknown; cut?: true }
    | { ok: false; error: { code: string; message: string; cut?: true } };
  if (!body.ok) {
    const failed = `${body.error.code}: ${body.error.message}`;
    if (body.error.cut !== true) fail(failed);
    console.error(`${program}: ${failed}`);
    // The rack cuts an error to fit its bound, and the endpoint answers an error that it can't
    // write with its code and message alone: the line names no cause, which fits both.
    fail("the rack cut this error: it dropped its data, or the end of its message");
  }
  console.log(ctlText(body.value));
  if (body.cut === true) {
    console.error(
      `${program}: the rack ran ${op}, but couldn't write its result; the rack's log says why`,
    );
  }
}

/**
 * The levels of nesting whose arrays and objects `rack ctl` prints one member to a line: racku's
 * own reports nest eight levels at most, so they print as `JSON.stringify(value, null, 2)` prints
 * them, and only data deeper than that, such as an error's or a log entry's, prints compactly.
 *
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-rack-ctl-prints
 */
const PRINTED_LEVELS = 8;

/**
 * The text that `rack ctl` prints of a report or a result, a value that `JSON.parse` made: its
 * members, and those of each array and object down to the eighth level, one to a line, indented
 * by two spaces for each level, as `JSON.stringify(value, null, 2)` writes them, and an array or
 * an object at the ninth level or deeper compactly, on the line of its member. So the text stays
 * under 18 times as long as the endpoint's answer, where indenting every level made it grow with
 * the square of the data's nesting.
 *
 * Exported for its test; racku's entry points don't export it.
 *
 * @param value The value, as `JSON.parse` made it of the endpoint's answer.
 * @returns Its text, without a trailing newline.
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-rack-ctl-prints
 */
export function ctlText(value: unknown): string {
  return printedText(value, 1, "");
}

/** The text of a value at a level, whose lines start with `indent`. */
function printedText(value: unknown, level: number, indent: string): string {
  if (typeof value !== "object" || value === null || level > PRINTED_LEVELS) {
    return JSON.stringify(value);
  }
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => `${inner}${printedText(item, level + 1, inner)}`);
    return `[\n${items.join(",\n")}\n${indent}]`;
  }
  const members = Object.entries(value);
  if (members.length === 0) return "{}";
  const lines = members.map(
    ([key, item]) => `${inner}${JSON.stringify(key)}: ${printedText(item, level + 1, inner)}`,
  );
  return `{\n${lines.join(",\n")}\n${indent}}`;
}

/**
 * The error that the body of an answer of the management endpoint holds, `{ ok: false, error: {
 * code, message } }`, as that of its HTTP 500 does; `undefined` for any other body.
 *
 * @param text The body of the answer.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#rack-ctl-and-the-dashboards-server
 */
export function endpointError(text: string): { code: string; message: string } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON, such as an empty body: no error of the endpoint.
    return undefined;
  }
  if (typeof body !== "object" || body === null) return undefined;
  const { ok, error } = body as { ok?: unknown; error?: { code?: unknown; message?: unknown } };
  if (ok !== false || typeof error?.code !== "string" || typeof error.message !== "string") {
    return undefined;
  }
  return { code: error.code, message: error.message };
}

/**
 * The rack that a command reaches: the one whose base directory is a path, or the one whose TCP
 * endpoint answers at a URL, with its token.
 */
export type RackTarget = { dir: string } | { url: string; token: string };

/** A running rack's management endpoint, as {@link findEndpoint} finds it. */
export interface Endpoint {
  /** The origin that operations go to: `http://localhost` on a Unix socket. */
  url: string;
  /** The path of the Unix socket, when the endpoint is one. */
  unix?: string;
  /** The bearer token of a TCP endpoint. */
  token?: string;
}

/**
 * The rack that `--url` names, with the token on the first line of `--token-file`, or else in
 * `RACK_CONTROL_TOKEN`; without `--url`, the rack whose base directory is `dir`. No token goes
 * on the command line, where other users could read it.
 *
 * Exits with code 1, printing why, for `--token-file` without `--url`, a token file that it can't
 * read or whose first line is empty, and `--url` without a token.
 *
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
 */
export async function rackTarget(
  flags: ReadonlyMap<string, string>,
  dir: string,
): Promise<RackTarget> {
  const url = flags.get("--url");
  const tokenFile = flags.get("--token-file");
  if (url === undefined) {
    if (tokenFile !== undefined) fail("--token-file goes with --url");
    return { dir };
  }
  const token = tokenFile === undefined ? process.env.RACK_CONTROL_TOKEN : await tokenIn(tokenFile);
  if (token === undefined) fail("--url needs --token-file or RACK_CONTROL_TOKEN");
  return { url, token };
}

/**
 * Finds the management endpoint of a running rack, as `rack ctl` and `rack dashboard` reach it.
 * For a base directory, it is the rack's Unix socket, or else the URL and token in its control
 * file, which it reads at each call, so that it finds a rack that started since the last one.
 * A URL target is its own endpoint.
 *
 * @returns The endpoint, or a message for people when no running rack has the base directory,
 *   or its control file can't be read.
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#rack-dashboard
 */
export async function findEndpoint(target: RackTarget): Promise<Endpoint | string> {
  if ("url" in target) return { url: target.url, token: target.token };
  const paths = controlPaths(target.dir);
  const none = `no running rack has the base directory ${target.dir}`;
  if (process.platform !== "win32" && existsSync(paths.socket)) {
    return { url: "http://localhost", unix: paths.socket };
  }
  if (!existsSync(paths.file)) return none;
  let file: Partial<ControlFile>;
  try {
    file = (await Bun.file(paths.file).json()) as Partial<ControlFile>;
  } catch (error) {
    // The rack removes its file as it stops, which may come between the check and the read.
    if (!existsSync(paths.file)) return none;
    return `cannot read the control file ${paths.file}: ${describeError(error)}`;
  }
  if (
    typeof file.url !== "string" ||
    typeof file.token !== "string" ||
    typeof file.pid !== "number"
  ) {
    return `the control file ${paths.file} has no url, token, and pid`;
  }
  // A file left by a rack that ended names a process that no longer runs; its token would go to
  // whatever listens on its port now.
  if (!alive(file.pid)) return none;
  return { url: file.url, token: file.token };
}

/**
 * Posts one operation to a management endpoint, as `{ "args": [...] }`, directly: never through
 * a proxy that `HTTP_PROXY` names.
 *
 * @param signal Aborts the request, and the reading of its answer. With it, it alone bounds the
 *   wait. Without it, as for `rack ctl`, Bun's fetch ends a request whose connection stays idle
 *   past `BUN_CONFIG_HTTP_IDLE_TIMEOUT`, by default 5 minutes.
 * @returns The endpoint's answer.
 * @throws What `fetch` throws when nothing answers, when `signal` aborts, or without `signal`,
 *   when Bun's idle timeout ends the request.
 */
export function postOperation(
  endpoint: Endpoint,
  op: string,
  args: unknown[],
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${endpoint.url}/v1/${op}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(endpoint.token === undefined ? {} : { authorization: `Bearer ${endpoint.token}` }),
    },
    body: JSON.stringify({ args }),
    // The endpoint listens on loopback. Bun's fetch sends a request for 127.0.0.1 through the
    // proxy of HTTP_PROXY unless NO_PROXY names it, and the token with it.
    // @decision .agents/decisions/261122_011655-security-review-fixes.md#the-management-endpoint-and-rack-ctl
    proxy: false,
    ...(endpoint.unix === undefined ? {} : { unix: endpoint.unix }),
    // Bun's idle timeout, by default 5 minutes, ends a request after 5 to 7 minutes: before the
    // dashboard's bound of 10 minutes for an operation, with a TimeoutError like the bound's own.
    // A request with a signal has the signal's bound alone.
    // @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
    ...(signal === undefined ? {} : { signal, timeout: false }),
  });
}

/** The token on the first line of a file, for `--token-file`. */
async function tokenIn(path: string): Promise<string> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (error) {
    fail(`cannot read the token file ${path}: ${describeError(error)}`);
  }
  const token = text.split(/\r?\n/, 1)[0] ?? "";
  if (token === "") fail(`the token file ${path} has no token on its first line`);
  return token;
}

/** The arguments of a `rack ctl` operation, from its command-line words and flags. */
function ctlArgs(
  op: string,
  rest: string[],
  flags: ReadonlyMap<string, string>,
  usage: () => never,
): unknown[] {
  const at = (min: number, max: number) => {
    if (rest.length < min || rest.length > max) usage();
  };
  switch (op) {
    case "status":
    case "metrics":
    case "reload":
    case "stop":
      at(0, 0);
      return [];
    case "swap":
      at(1, 2);
      return rest;
    case "restart":
      at(1, 1);
      return flags.has("--no-cascade") ? [rest[0], { cascade: false }] : rest;
    case "rollback": {
      at(1, 1);
      const to = flags.get("--to");
      return to === undefined ? rest : [rest[0], { to }];
    }
    case "history":
      at(0, 1);
      return rest;
    case "events": {
      at(0, 0);
      const after = flags.get("--after");
      if (after === undefined) return [];
      // A whole number of 0 or more, the only `after` that events() takes.
      // @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
      if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) usage();
      return [Number(after)];
    }
    default:
      return usage();
  }
}

/**
 * How long `rack ctl` and the dashboard wait for the rack's answer to a read, in ms: 60 s, more
 * than the default `hookTimeout` of 30 s for which `metrics()` waits for a device.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
 * @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rack-ctl-waits-within-bounds
 */
export const READ_TIMEOUT_MS = 60_000;

/**
 * How long `rack ctl` and the dashboard wait for the rack's answer to an operation that changes
 * it, in ms: 10 minutes, more than any of the rack's own timeouts.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
 * @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rack-ctl-waits-within-bounds
 */
export const OPERATION_TIMEOUT_MS = 10 * 60_000;

/** The operations of the management endpoint that read the rack; the others change it. */
export const READS: ReadonlySet<string> = new Set(["status", "metrics", "history", "events"]);

/**
 * How long a command waits for the rack's answer to an operation.
 *
 * @param op The operation, such as `status` or `reload`.
 * @returns {@link READ_TIMEOUT_MS} for a read, and {@link OPERATION_TIMEOUT_MS} otherwise.
 */
export function boundOf(op: string): number {
  return READS.has(op) ? READ_TIMEOUT_MS : OPERATION_TIMEOUT_MS;
}

/**
 * What a command says when the rack didn't answer an operation within its bound: for an
 * operation that changes the rack, also that it may still run, and where its outcome shows.
 *
 * @param op The operation.
 * @param limit The bound it waited, in ms.
 * @param history Where the outcome shows; by default `rack ctl history`.
 */
export function unanswered(op: string, limit: number, history = "rack ctl history"): string {
  const after = READS.has(op) ? "" : `; it may still run, and ${history} will show its outcome`;
  return `the rack didn't answer ${op} within ${duration(limit)}${after}`;
}

/**
 * A bound in ms, for people: `60 s`, or `10 min` from 2 minutes up.
 *
 * @param ms The bound.
 */
export function duration(ms: number): string {
  return ms >= 120_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} s`;
}

/** What {@link runRack} runs. */
export interface RunOptions {
  /** `start`, or `dev`, which keeps a scanned rack's plan file in step with its devices. */
  command: "start" | "dev";
  /** Loads the manifest, once the signals that stop the rack are handled. */
  manifest: () => Promise<RackManifest>;
  baseDir: string;
  /** The flags of `rack start`. */
  flags: ReadonlyMap<string, string>;
  /** Prints the usage and exits; called on a malformed flag. */
  usage: () => never;
  /**
   * Watches the base directory, and reloads the rack after changes: for `rack dev`, with its
   * manifest file, and for an executable with `--watch`, with the changes that count.
   */
  watch?: Omit<WatchOptions, "baseDir" | "log" | "rackLog" | "started">;
}

/**
 * Runs a rack with its management endpoint, and shuts it down in order on `SIGINT`, `SIGTERM`,
 * `SIGBREAK`, `rack ctl stop`, and with `--stop-on-stdin-close` when standard input closes.
 */
export async function runRack(options: RunOptions): Promise<void> {
  const { command, baseDir, flags, usage } = options;
  const portFlag = flags.get("--control-port");
  const port = portFlag === undefined ? undefined : Number(portFlag);
  if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port <= 65535)) usage();
  const format = flags.get("--log") ?? "text";
  if (format !== "text" && format !== "json") usage();
  // @decision .agents/decisions/261223_192543-log-budget.md#the-option
  const limitFlag = flags.get("--log-limit");
  const logLimit = limitFlag === undefined ? undefined : Number(limitFlag);
  if (logLimit !== undefined && !isLogLimit(logLimit)) usage();
  // @decision .agents/decisions/261118_173838-running-under-another-program.md#logs-as-json
  const logger = format === "json" ? jsonLogger : consoleLogger;

  let running: RackHandle | undefined;
  let control: Control | undefined;
  let unwatch: (() => void) | undefined;
  let stopping = false;
  const stop = async (rack: RackHandle) => {
    await control?.close().catch(() => undefined);
    await rack.stop().then(
      () => process.exit(0),
      (error: unknown) => fail(`shutdown failed: ${describeError(error)}`),
    );
  };
  // Installed before the rack starts, so a signal during start-up still shuts down in order.
  const onSignal = (signal: NodeJS.Signals | "stdin") => {
    if (stopping) {
      const what = signal === "stdin" ? "standard input closed" : `${signal} again`;
      console.error(`${program}: ${what}, exiting without finishing the shutdown`);
      process.exit(1);
    }
    stopping = true;
    unwatch?.();
    if (running !== undefined) void stop(running);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Ctrl+Break on Windows, which has no SIGTERM. Other systems never send it.
  // @decision .agents/decisions/261118_015204-windows.md#changes-to-the-rack
  process.on("SIGBREAK", onSignal);
  // A program that runs the rack stops it by closing the pipe, which the system also closes when
  // the program ends for any reason.
  // @decision .agents/decisions/261118_173838-running-under-another-program.md#stopping-when-standard-input-closes
  if (flags.has("--stop-on-stdin-close")) {
    void (async () => {
      try {
        for await (const _chunk of Bun.stdin.stream()) {
          // What arrives is dropped: only the end of the input matters.
        }
      } catch {
        // A read that fails ends the input as surely as a close does.
      }
      if (!stopping) logger({ time: Date.now(), level: "info", message: "standard input closed" });
      onSignal("stdin");
    })();
  }

  // The watch begins before the rack reads its files, so that one that changes while the rack
  // starts applies too, once the rack runs.
  const started = Promise.withResolvers<void>();
  const watching = {
    baseDir,
    log: logger,
    // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
    rackLog: () => (running === undefined ? undefined : rackLog(running)),
    started: started.promise,
  };
  const rack = () => running as RackHandle;
  /** Where the hot-plug directories lie of the manifest that the rack was given last. */
  let scope: HotplugScope | undefined;
  const scopeTo = (manifest: RackManifest) => {
    const dirs = manifest.scan?.hotplug ?? [];
    scope = dirs.length > 0 ? hotplugScope(baseDir, dirs) : undefined;
  };
  if (options.watch !== undefined) {
    // rack dev applies the changes of hot-plug directories with the rest: below one, as rack start
    // counts them, and elsewhere by the whole path.
    // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#what-the-watches-of-rack-start-and-rack-dev-count
    unwatch = watchAndReload(
      {
        reload: (manifest) => {
          if (manifest !== undefined) scopeTo(manifest);
          return rack().reload(manifest);
        },
      },
      { ...options.watch, ...watching, scope: (path, event) => scope?.(path, event) ?? path },
    );
  }
  const manifest = await options.manifest();
  scopeTo(manifest);
  // rack start watches the hot-plug directories, and applies the hot-plug devices' changes
  // alone; the fixed devices change at rack ctl reload.
  // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
  const hotplug = manifest.scan?.hotplug ?? [];
  if (command === "start" && options.watch === undefined && scope !== undefined) {
    unwatch = watchAndReload(
      { reload: () => reloadHotplug(rack()) },
      {
        ...watching,
        scope,
        counts: isDeviceFileOrJson,
        what: `the hot-plug directories ${hotplug.map((dir) => `${dir}/`).join(", ")}`,
      },
    );
  }
  // rack dev keeps the plan file in step with the devices; rack start follows it.
  // @decision .agents/decisions/261116_233919-automatic-assembly.md#plan-file
  const planMode = flags.has("--no-plan") ? false : command === "dev" ? "update" : true;
  // @decision .agents/decisions/261117_062959-watchdog.md#configuration-and-observation
  const watchdog = flags.has("--no-watchdog") ? { watchdog: 0 } : {};
  try {
    running = await start(manifest, {
      baseDir,
      logger,
      plan: planMode,
      ...watchdog,
      ...(logLimit === undefined ? {} : { logLimit }),
    });
  } catch (error) {
    fail(describeError(error));
  }
  if (stopping) {
    await stop(running);
    return;
  }
  // rack ctl stop shuts down the same way as a signal.
  // @decision .agents/decisions/261117_005821-management-endpoint.md#the-protocol
  try {
    control = await openControl(running, {
      baseDir,
      ...(port === undefined ? {} : { port }),
      stop: () => onSignal("SIGTERM"),
      // What the endpoint does on its own reaches the rack's log and its feed of recent events.
      // @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-management-endpoint
      log: rackLog(running),
    });
  } catch (error) {
    await running.stop().catch(() => undefined);
    fail(describeError(error));
  }
  // The endpoint makes this the one rack of its base directory, which may now delete the
  // firmware that earlier runs left.
  // @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
  await sweepUnneededFirmware(running).catch((error: unknown) => {
    logger({
      time: Date.now(),
      level: "warn",
      message: "firmware of earlier runs couldn't be deleted",
      data: { error: describeError(error) },
    });
  });
  logger({
    time: Date.now(),
    level: "info",
    message: "control listening",
    data: { address: control.address },
  });
  started.resolve();
}

/** From a changed path and the watch's event, the path below its hot-plug directory. */
type HotplugScope = NonNullable<WatchOptions["scope"]>;

/**
 * Finds the hot-plug directory that holds a changed file, for the watches of `rack start` and
 * `rack dev`: by the path that the manifest gives the directory, or by the path where a symbolic
 * link on the way, or a junction on Windows, leads within the base directory, by which the watch
 * reports a change there. Those paths are read again when a change names a hot-plug directory's
 * path or one on the way to it, as when a link is made there after the start; and, while the real
 * path of a hot-plug directory can't be read, at each file or directory that comes or goes in a
 * path that none of them holds, as when the directory is made after the start below a link, or
 * where a link leads.
 *
 * @param dirs The hot-plug directories, relative to `baseDir`, with `/` separators.
 * @returns From a changed file's path relative to `baseDir`, and the watch's event, its path below
 *   the innermost hot-plug directory that holds it, with `/` separators; an empty string for a
 *   hot-plug directory, the path where a link leads it, or a path on the way to either, that comes,
 *   goes, or moves; or `undefined` for a file in none of them, and for another change of such a
 *   path.
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
 * @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#what-the-watches-of-rack-start-and-rack-dev-count
 */
function hotplugScope(baseDir: string, dirs: readonly string[]): HotplugScope {
  const realBase = realpathOr(baseDir);
  /** Whether the real path of a hot-plug directory couldn't be read at the last reading. */
  let unread = false;
  const read = () => {
    const paths = new Set(dirs);
    unread = false;
    for (const dir of dirs) {
      let real: string;
      try {
        real = realpathSync(join(baseDir, dir));
      } catch {
        // The directory, or where a link on the way leads, may come later.
        unread = true;
        continue;
      }
      const led = relative(realBase, real).replaceAll("\\", "/");
      // A link that leads out of the base directory, which the watch doesn't see, adds no path;
      // the rack's scan warns of it.
      // @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#a-hot-plug-directory-that-a-link-leads-out-of-the-base-directory
      if (led !== "" && led !== ".." && !led.startsWith("../") && !isAbsolute(led)) paths.add(led);
    }
    // The innermost first: of two hot-plug directories, one can lie in the other, below a
    // node_modules or a name that starts with a dot, where the outer one's scan doesn't look.
    return [...paths].sort((a, b) => b.length - a.length);
  };
  let paths = read();
  const inside = (changed: string) =>
    paths.some((dir) => changed === dir || changed.startsWith(`${dir}/`));
  return (path, event) => {
    const changed = path.replaceAll("\\", "/");
    // A change on the way to a hot-plug directory may move where it leads. A path that comes or
    // goes elsewhere, which Bun reports as a rename, may be where an unread one leads now.
    if (
      dirs.some((dir) => dir === changed || dir.startsWith(`${changed}/`)) ||
      (unread && event === "rename" && !inside(changed))
    ) {
      paths = read();
    }
    // The directory itself, or a path on the way to it, that comes, goes, or moves takes all that
    // it holds with it. A change of its own, such as of its time, which Windows reports at each
    // change in it, brings nothing that the changes in it don't.
    if (paths.some((dir) => dir === changed || dir.startsWith(`${changed}/`))) {
      return event === "rename" ? "" : undefined;
    }
    for (const dir of paths) {
      if (changed.startsWith(`${dir}/`)) return changed.slice(dir.length + 1);
    }
    return undefined;
  };
}

/** The real path of `path`, or `path` itself while it can't be read. */
function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // The base directory that the rack runs in is there; one that is gone is the watch's to report.
    return path;
  }
}
