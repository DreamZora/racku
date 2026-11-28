import { device } from "racku";
import { Commands, commands } from "racku/std";
import * as v from "valibot";

/** A device that offers one command, `now`, which the agent's tests turn into a tool. */
export default device({
  model: "ai-clock",
  provides: { commands: Commands },
  powerOn: () => ({
    commands: commands({
      now: {
        description: "The current time, as ISO 8601",
        input: v.object({}),
        run: () => "2026-11-28T12:00:00Z",
      },
    }),
  }),
});
