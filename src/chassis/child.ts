/**
 * The environment with which a chassis bridge starts its child: the instance's own, without what
 * would turn on Bun's no-orphans mode, make an executable run as Bun, or give the child Bun's
 * options, and with the token of the child's channel.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#the-channel
 * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 */
import { TOKEN_VAR } from "./wire.ts";

const WINDOWS = process.platform === "win32";

/** Bun's no-orphans mode, which the child runs without, so that its group ends with its instance. */
const NO_ORPHANS = "BUN_FEATURE_FLAG_NO_ORPHANS";
/** What makes an executable run as Bun, where the child of an executable must run its host. */
const BE_BUN = "BUN_BE_BUN";
/** Bun's options from the environment, which could run a preload or read a `.env` in the child. */
const OPTIONS = "BUN_OPTIONS";
/** The start of the names of the variables of Bun's inspector, which open a port or run a file. */
const INSPECT = "BUN_INSPECT";

/**
 * The environment of a chassis child: a copy of `env`, the environment that the instance gets,
 * without `BUN_FEATURE_FLAG_NO_ORPHANS`, `BUN_BE_BUN`, `BUN_OPTIONS`, and every variable whose name
 * starts with `BUN_INSPECT`, and with {@link TOKEN_VAR} set to the channel's token. The processes
 * that the child's device starts inherit it, so they get none of these variables either, unless the
 * device passes them. On Windows, which takes the names of variables without regard to case, a
 * name in any case is left out.
 *
 * @param env The instance's environment, which isn't changed.
 * @param token The token of the child's channel.
 * @returns The child's environment, without variables whose value is `undefined`.
 * @decision .agents/decisions/261211_025602-chassis-details.md#buns-options-in-the-child
 */
export function childEnvironment(
  env: Record<string, string | undefined>,
  token: string,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !leftOut(name)) result[name] = value;
  }
  result[TOKEN_VAR] = token;
  return result;
}

/** Whether the child starts without a variable, the token's included, which it gets anew. */
function leftOut(name: string): boolean {
  const key = WINDOWS ? name.toUpperCase() : name;
  return (
    key === NO_ORPHANS ||
    key === BE_BUN ||
    key === OPTIONS ||
    key.startsWith(INSPECT) ||
    key === TOKEN_VAR
  );
}
