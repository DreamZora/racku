import { device } from "racku";
import {
  type AgentHost,
  AiAgent,
  AiChat,
  agent,
  agentHost,
  chatClient,
  commandTools,
} from "racku/ai";
import { Commands } from "racku/std";
import * as v from "valibot";

let host: AgentHost | undefined;

/**
 * A device that hosts the runs of an agent, whose model is a client of `ai-chat/v1` with the
 * setting of a vendor of Anthropic's format at the configured URL, and whose tools are the
 * commands of the device below it, and that carries its runs across a swap.
 */
export default device({
  model: "ai-agent",
  config: v.object({ url: v.string(), stopTimeout: v.optional(v.number()) }),
  needs: { chat: AiChat, tools: Commands },
  provides: { agent: AiAgent },
  powerOn: (ctx) => {
    host = agentHost(
      agent({
        model: chatClient(
          ctx.ports.chat,
          { api: "anthropic.messages", url: ctx.config.url },
          { timeout: 10_000 },
        ),
        system: "You tell the time.",
        request: { model: "fake", maxOutputTokens: 256 },
        tools: () => commandTools(ctx.ports.tools, { prefix: "clock" }),
        stream: false,
        limits: { retries: [] },
      }),
      {
        emit: (payload) => ctx.emit.agent.event(payload),
        stopTimeout: ctx.config.stopTimeout ?? 300,
      },
    );
    return { agent: host.port };
  },
  activate: () => host?.start(),
  deactivate: () => host?.stop(),
  snapshot: () => host?.snapshot(),
  restore: (_ctx, state) => host?.restore(state),
});
