/**
 * The command line of an executable that `rack compile` made. Without a command, it starts the
 * rack it packaged, as `rack start` starts a manifest, with the same flags, `--base-dir`, and
 * `--watch`, which also applies outside files as they change; with `ctl`, it operates the rack
 * that it runs for the same base directory, as `rack ctl` does; with `dashboard`, it serves the
 * dashboard of that rack, as `rack dashboard` does.
 *
 * The argument that makes the executable run as a chassis host, which only its first argument
 * can be, is a usage error anywhere else, and the usage doesn't list it: the main entry that
 * `rack compile` writes runs the host instead of this command line when it comes first.
 *
 * @decision .agents/decisions/261120_011627-single-executables.md#running-an-executable
 * @decision .agents/decisions/261120_221450-watching-outside-files.md#on-command-or-as-files-change
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#rack-dashboard
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 */
import { basename, dirname, resolve } from "node:path";
import { HOST_ARGUMENT } from "./chassis/wire.ts";
import { fail, parseArgs, runRack, sendOperation, setProgram } from "./commands.ts";
import { runDashboard } from "./dashboard/server.ts";
import { isDeviceFileOrJson } from "./dev.ts";
import { isRackManifest } from "./manifest.ts";
import { type PackagedTable, setPackaged } from "./packaged.ts";

const START_FLAGS = [
  "--base-dir",
  "--watch",
  "--no-plan",
  "--no-watchdog",
  "--control-port",
  "--log",
  "--log-limit",
  "--stop-on-stdin-close",
];

const CTL_FLAGS = ["--base-dir", "--url", "--token-file", "--no-cascade", "--to", "--after"];

const DASHBOARD_FLAGS = ["--base-dir", "--port", "--url", "--token-file"];

/** Flags that take a value, as `--flag value` or `--flag=value`. */
const VALUE_FLAGS = new Set([
  "--base-dir",
  "--control-port",
  "--log",
  "--log-limit",
  "--url",
  "--token-file",
  "--to",
  "--after",
  "--port",
]);

/**
 * Whether an argument of the command line holds the argument that makes the executable run as a
 * chassis host: whole, with a value of its own, or as the value of a flag after its `=`.
 */
function isHostArgument(arg: string): boolean {
  if (arg === HOST_ARGUMENT || arg.startsWith(`${HOST_ARGUMENT}=`)) return true;
  const equals = arg.indexOf("=");
  return arg.startsWith("--") && equals !== -1 && arg.slice(equals + 1) === HOST_ARGUMENT;
}

/**
 * Runs the executable's command line. The executable's main module calls it, after the prelude
 * that `rack compile` writes installed the executable's `import.meta` paths.
 *
 * @param table What `rack compile` packaged.
 * @param loadManifest Loads the packaged manifest; called once the base directory is known, so
 *   that the manifest's `import.meta` paths name places under it.
 */
export async function runExecutable(
  table: PackagedTable,
  loadManifest: () => Promise<{ default?: unknown }>,
): Promise<void> {
  const name = basename(process.execPath).replace(/\.exe$/i, "");
  setProgram(name);
  const usage = (): never => {
    console.error(
      [
        `usage: ${name} [--base-dir <dir>] [--watch] [--no-plan] [--no-watchdog]`,
        "         [--control-port <port>] [--log text|json] [--log-limit <entries>]",
        "         [--stop-on-stdin-close]",
        `       ${name} ctl status | metrics | reload | stop`,
        `       ${name} ctl swap <device> [source] | restart <device> [--no-cascade]`,
        `       ${name} ctl rollback <device> [--to <firmware>] | history [device]`,
        `       ${name} ctl events [--after <seq>]`,
        "         [--base-dir <dir>] [--url <url> [--token-file <file>]]",
        `       ${name} dashboard [--base-dir <dir>] [--port <port>]`,
        `       ${name} dashboard --url <url> [--token-file <file>] [--port <port>]`,
      ].join("\n"),
    );
    process.exit(2);
  };
  const args = process.argv.slice(2);
  // Anywhere but first, such as after a command or as a flag's value, after the flag or after its
  // `=`, or with a value of its own.
  // @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
  if (args.some(isHostArgument)) usage();
  const { positional, flags } = parseArgs(args, VALUE_FLAGS, usage);
  const command = positional[0] === "ctl" || positional[0] === "dashboard" ? positional[0] : "";
  const known =
    command === "ctl" ? CTL_FLAGS : command === "dashboard" ? DASHBOARD_FLAGS : START_FLAGS;
  if ([...flags.keys()].some((flag) => !known.includes(flag))) usage();
  if (command === "" && positional.length > 0) usage();
  // The base directory stands for the manifest's directory: by default, the executable's own.
  const baseDir = resolve(flags.get("--base-dir") ?? dirname(process.execPath));
  setPackaged(table, baseDir);
  if (command === "ctl") {
    await sendOperation(positional.slice(1), flags, baseDir, usage);
    return;
  }
  if (command === "dashboard") {
    await runDashboard({
      positional: positional.slice(1),
      flags,
      dir: baseDir,
      dirFlag: "--base-dir",
      usage,
    });
    return;
  }
  await runRack({
    command: "start",
    manifest: async () => {
      const manifest = (await loadManifest()).default;
      if (!isRackManifest(manifest)) fail("the packaged manifest does not default-export a rack()");
      return manifest;
    },
    baseDir,
    flags,
    usage,
    // Outside files apply as they change, as well as on command: only device files and JSON
    // count, so the data that devices keep in the base directory starts no reloads.
    ...(flags.has("--watch") ? { watch: { counts: isDeviceFileOrJson } } : {}),
  });
}
