/**
 * What connects the agent loop to other devices: `commandTools()`, tools from the commands of a
 * port of `commands/v1`. Its model comes from `chatClient()`, a client of `ai-chat/v1`.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#tools
 * @decision .agents/decisions/261203_231022-ai-vendors.md#what-changes-in-earlier-decisions
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 */
import { checkTimeout } from "../common.ts";
import type { AgentTool } from "./form.ts";

/** Options of a call through a port, as a port's client takes them. */
interface PortCallOptions {
  timeout?: number;
  signal?: AbortSignal;
}

/** The default timeout of the calls of `commandTools()`, as the limit `toolTimeout`. */
const TOOL_TIMEOUT = 120_000;

/** One command, as `list()` of `commands/v1` describes it. */
export interface CommandInfoLike {
  name: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
}

/** A port of `commands/v1`, as `ctx.ports.<need>` gives it, or a port of an every need. */
export interface CommandsPort {
  list(input: undefined, options?: PortCallOptions): Promise<readonly CommandInfoLike[]>;
  run(input: { name: string; input: unknown }, options?: PortCallOptions): Promise<unknown>;
}

/** Options of {@link commandTools}. */
export interface CommandToolOptions {
  /** Put with `_` before each command's name, such as the device's name. */
  prefix?: string;
  /** Picks the commands to make tools of. */
  filter?(info: CommandInfoLike): boolean;
  /** The approval of every tool; without one, the model runs commands at its word. */
  approval?: AgentTool["approval"];
  /**
   * The milliseconds of each call, and of the call to `list()`: from 1 to 2 147 483 647, 120 000
   * by default, also for `undefined` or `null`.
   */
  timeout?: number;
  /** Whether an interrupted call may run again. */
  rerun?: boolean;
  /** Told about a command left out, since its tool name doesn't fit or repeats another's. */
  skipped?(info: CommandInfoLike, reason: string): void;
}

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Makes a tool of each command of a port of `commands/v1`: named by the command, with `.` as
 * `_`, its input's JSON Schema as the tool's, and running the command with `run()`.
 *
 * @param port The port.
 * @param options The prefix, a filter, and what the tools take.
 * @returns The tools, for a `tools` function of an agent's definition, which follows the devices
 *   that an every need reaches as they come and go.
 * @throws RackError `AI_INVALID` for a `timeout` that isn't a number of milliseconds from 1 to
 *   2 147 483 647, `NaN`, `Infinity`, and a string included, before it calls `list()`; and what
 *   the port's `list()` throws, such as `RACK_LINK_DOWN`.
 */
export async function commandTools(
  port: CommandsPort,
  options: CommandToolOptions = {},
): Promise<AgentTool[]> {
  const timeout = checkTimeout("timeout", options.timeout, TOOL_TIMEOUT);
  const infos = await port.list(undefined, { timeout });
  const tools: AgentTool[] = [];
  const names = new Set<string>();
  for (const info of infos) {
    if (options.filter !== undefined && !options.filter(info)) continue;
    const name = `${options.prefix === undefined ? "" : `${options.prefix}_`}${info.name.replace(/\./g, "_")}`;
    if (!TOOL_NAME.test(name)) {
      options.skipped?.(info, `the tool name ${name} isn't 1 to 64 letters, digits, "_", and "-"`);
      continue;
    }
    if (names.has(name)) {
      options.skipped?.(info, `another command has the tool name ${name}`);
      continue;
    }
    names.add(name);
    const command = info.name;
    const tool: AgentTool = {
      name,
      parameters: info.input ?? { type: "object" },
      timeout,
      run: (input, context) =>
        port.run({ name: command, input }, { timeout, signal: context.signal }),
    };
    const description = info.description ?? info.title;
    if (description !== undefined) tool.description = description;
    if (options.approval !== undefined) tool.approval = options.approval;
    if (options.rerun !== undefined) tool.rerun = options.rerun;
    tools.push(tool);
  }
  return tools;
}
