import { device, RackError } from "racku";
import {
  AiGeneration,
  aiError,
  cancelGeneration,
  fromResponse,
  type GenerationApi,
  type GenerationTask,
  pollGeneration,
  readError,
  readGenerationTask,
  toRequest,
  writeGenerationRequest,
} from "racku/ai";
import * as v from "valibot";

/**
 * A provider of `ai-generation/v1` for any generation API at the configured URL, which the tests
 * fake: it polls a task before it cancels it, and polls again for the answer.
 */
export default device({
  model: "ai-generator",
  config: v.object({ url: v.string(), api: v.string() }),
  provides: { images: AiGeneration },
  powerOn: (ctx) => {
    const api = ctx.config.api as GenerationApi;
    const send = async (http: Parameters<typeof toRequest>[1], signal: AbortSignal) => {
      const answer = await fromResponse(await fetch(toRequest(ctx.config.url, http, { signal })));
      if (answer.status >= 400) throw aiError(readError(api, answer.body, answer.status));
      return readGenerationTask(api, answer);
    };
    const get = async (task: GenerationTask, signal: AbortSignal) => {
      const poll = pollGeneration(api, task);
      return poll === undefined ? task : send(poll, signal);
    };
    return {
      images: {
        start: (request, call) => send(writeGenerationRequest(api, request), call.signal),
        get: (task, call) => get(task, call.signal),
        cancel: async (task, call) => {
          const now = await get(task, call.signal);
          const cancel = cancelGeneration(api, now);
          if (cancel === undefined) {
            throw new RackError("AI_UNMAPPED", `${api} can't cancel the task now`, {
              api,
              items: [{ kind: "field", path: "cancel" }],
            });
          }
          const answer = await fromResponse(
            await fetch(toRequest(ctx.config.url, cancel, { signal: call.signal })),
          );
          if (answer.status >= 400 && answer.status !== 404) {
            throw aiError(readError(api, answer.body, answer.status));
          }
          try {
            return await get(now, call.signal);
          } catch (error) {
            // A vendor that deletes a cancelled task answers its poll with 404: it is cancelled.
            if (
              error instanceof RackError &&
              (error.data as { error?: { status?: number } })?.error?.status === 404
            ) {
              return { ...now, status: "cancelled" };
            }
            throw error;
          }
        },
      },
    };
  },
});
