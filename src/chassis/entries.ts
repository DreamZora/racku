/**
 * What the rack's main thread starts and reads for a chassis instance: the URL of the bridge's
 * module, the command with which the bridge starts the child and the build that the child must
 * name, and the process id that the rack takes as its own; and the seams through which a test
 * replaces each of them.
 *
 * The seams are settings of this module on the rack's main thread, which a test sets and then
 * resets. No entry point exports them, and nothing reads them from the environment, a file, or a
 * command line. Device code can't reach them: it runs in Workers and children, each with its own
 * copy of racku's modules.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#how-an-instance-runs
 * @decision .agents/decisions/261210_142909-chassis-processes.md#how-an-executable-runs-as-a-host
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 */
import { fileURLToPath } from "node:url";
import { bunBuild } from "./wire.ts";

/** The bridge's module, which an instance's Worker runs in place of the Worker host. */
const BRIDGE_URL = new URL("./bridge.ts", import.meta.url).href;
/** The host's module, which a child under `bun` runs. */
const HOST_ENTRY = fileURLToPath(new URL("./host-entry.ts", import.meta.url));
/** An empty file of Bun's settings, which keeps the working directory's `bunfig.toml` out. */
const EMPTY_BUNFIG = fileURLToPath(new URL("./empty-bunfig.toml", import.meta.url));

/** How a bridge starts its child, which the main thread hands the bridge with its control port. */
export interface ChassisStart {
  /** The program, and its arguments. */
  argv: string[];
  /** The build that the child's first message must name. */
  build: string;
}

/**
 * What a test sets in place of what the rack starts or reads, through {@link setSeams}: the URL of
 * the bridge's module, such as one that wraps racku's bridge and adds a fault; the command that
 * starts the child, such as one of a host that sends a wrong first message; and the process id
 * that the rack takes as its own, such as 1.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 */
export interface Seams {
  bridgeUrl?: string;
  command?: string[];
  processId?: number;
}

let seams: Seams = {};

/**
 * Sets seams for a test, on the rack's main thread, beside those already set. A test resets them
 * with {@link resetSeams} once its racks have stopped.
 *
 * @throws TypeError for a URL that isn't text, a command that isn't a list of text with a program,
 *   or a process id that isn't a whole number above 0.
 */
export function setSeams(next: Seams): void {
  if (next.bridgeUrl !== undefined && typeof next.bridgeUrl !== "string") {
    throw new TypeError("the bridge's URL must be text");
  }
  if (
    next.command !== undefined &&
    !(
      Array.isArray(next.command) &&
      next.command.length > 0 &&
      next.command.every((part) => typeof part === "string")
    )
  ) {
    throw new TypeError("the child's command must be a list of text, its program first");
  }
  if (
    next.processId !== undefined &&
    !(Number.isSafeInteger(next.processId) && next.processId > 0)
  ) {
    throw new TypeError("the rack's process id must be a whole number above 0");
  }
  seams = { ...seams, ...next };
}

/** Takes back every seam that a test set, so that the rack starts and reads its own. */
export function resetSeams(): void {
  seams = {};
}

/** The URL of the module that a chassis instance's Worker runs: the bridge, or a test's. */
export function bridgeUrl(): string {
  return seams.bridgeUrl ?? BRIDGE_URL;
}

/**
 * How the bridge starts a chassis child, and the build that the child must name.
 *
 * Under `bun`, the child is the Bun executable that runs the rack, with the host's module. It runs
 * with `--no-env-file`, and with `--config` naming an empty file of racku's, so that it reads
 * neither the `.env` nor the `bunfig.toml` of the rack's working directory, and it gets none of
 * the Bun options of the rack's command line. Its build names racku's version, the protocol, and
 * Bun's revision. A test's command replaces the program and its arguments, not the build.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-childs-build
 */
export function chassisStart(): ChassisStart {
  const argv = seams.command ?? [
    process.execPath,
    "--no-env-file",
    `--config=${EMPTY_BUNFIG}`,
    HOST_ENTRY,
  ];
  return { argv: [...argv], build: bunBuild() };
}

/**
 * The process id that the rack takes as its own: its own, or a test's. A rack that runs as
 * process 1 receives the processes of the groups that it kills, which nothing reaps, and logs a
 * warning when it starts a chassis child.
 *
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 */
export function processId(): number {
  return seams.processId ?? process.pid;
}
