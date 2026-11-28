/**
 * What connects the agent loop to other devices: `chatModel()`, a model from a port of
 * `ai-chat/v1`, and `commandTools()`, tools from the commands of a port of `commands/v1`.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-definition
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#tools
 */
import type { ChatRequest, ChatResponse, ChatStreamEvent } from "../chat/form.ts";
import { unpackStream } from "../container.ts";
import type { AgentTool, ChatModel } from "./form.ts";

/** Options of a call through a port, as a port's client takes them. */
interface PortCallOptions {
  timeout?: number;
  signal?: AbortSignal;
}

/** A port of `ai-chat/v1`, as `ctx.ports.<need>` gives it. */
export interface ChatPort {
  complete(input: ChatRequest, options?: PortCallOptions): Promise<ChatResponse>;
  stream?(input: ChatRequest, options?: PortCallOptions): Promise<ReadableStream<Uint8Array>>;
}

/** The default timeout of the calls of `chatModel()`, as the limit `modelTimeout`. */
const MODEL_TIMEOUT = 600_000;
/** The default timeout of the calls of `commandTools()`, as the limit `toolTimeout`. */
const TOOL_TIMEOUT = 120_000;

/**
 * Makes a model from a port of `ai-chat/v1`, which streams through the port's `stream`.
 *
 * @param port The port, such as `ctx.ports.chat`.
 * @param options `timeout`, the milliseconds of each call: 600 000 by default.
 * @returns The model, for an agent's definition.
 */
export function chatModel(port: ChatPort, options: { timeout?: number } = {}): ChatModel {
  const timeout = options.timeout ?? MODEL_TIMEOUT;
  const model: ChatModel = {
    complete: (request, { signal }) => port.complete(request, { timeout, signal }),
  };
  const stream = port.stream;
  if (typeof stream === "function") {
    model.stream = async (request, { signal }) => {
      const bytes = await stream.call(port, request, { timeout, signal });
      const frames = bytes.pipeThrough(unpackStream("chat.event"));
      return (async function* () {
        for await (const frame of frames) yield frame.value as ChatStreamEvent;
      })();
    };
  }
  return model;
}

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
  /** The milliseconds of each call: 120 000 by default. */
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
 * @throws What the port's `list()` throws, such as `RACK_LINK_DOWN`.
 */
export async function commandTools(
  port: CommandsPort,
  options: CommandToolOptions = {},
): Promise<AgentTool[]> {
  const timeout = options.timeout ?? TOOL_TIMEOUT;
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
