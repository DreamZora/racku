import { device } from "racku";
import { AiAgent } from "racku/ai";
import { Commands, commands } from "racku/std";
import * as v from "valibot";

const heard = new Map<string, string[]>();

/** Records the events of an agent's runs, each as its number and its type, for the command `read`. */
export default device({
  model: "ai-agent-reader",
  needs: { agent: AiAgent },
  provides: { commands: Commands },
  powerOn: (ctx) => {
    ctx.on.agent.event(({ id, seq, event }) => {
      const lines = heard.get(id) ?? [];
      heard.set(id, lines);
      lines.push(`${seq} ${event.type}${event.type === "end" ? ` ${event.status}` : ""}`);
    });
    return {
      commands: commands({
        read: { input: v.object({ id: v.string() }), run: ({ id }) => heard.get(id) ?? [] },
      }),
    };
  },
});
