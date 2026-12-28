/**
 * The AI device of `racku/ai`, which `aiDevice()` mounts: a provider of `ai-chat/v1`,
 * `ai-generation/v1`, and `ai-decision/v1` that holds no setting, no key, and no state. Each call
 * carries its vendor's setting with its request, and the device makes the request with the
 * request functions, within the bounds of the call.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md#the-ai-device
 */
import { device } from "racku";
import {
  AiChat,
  AiDecision,
  AiGeneration,
  packStream,
  sendChat,
  sendDecision,
  sendGeneration,
  sendGenerationCancel,
  sendGenerationPoll,
  streamChat,
} from "racku/ai";

/**
 * The bounds of a call's request: the call's own. Its timeout aborts its signal, and cancels a
 * stream on which nothing comes, so the request functions wait as long as they can. Their default
 * would end a call that its caller gave more time.
 */
const within = ({ signal }: { signal: AbortSignal }) => ({ signal, timeout: 2_147_483_647 });

export default device({
  model: "ai",
  provides: { chat: AiChat, generation: AiGeneration, decision: AiDecision },
  powerOn: () => ({
    chat: {
      complete: ({ vendor, request }, call) => sendChat(vendor, request, within(call)),
      stream: async ({ vendor, request }, call) =>
        (await streamChat(vendor, request, within(call))).pipeThrough(packStream("chat.event")),
    },
    generation: {
      start: ({ vendor, request }, call) => sendGeneration(vendor, request, within(call)),
      get: ({ vendor, task }, call) => sendGenerationPoll(vendor, task, within(call)),
      cancel: ({ vendor, task }, call) => sendGenerationCancel(vendor, task, within(call)),
    },
    decision: {
      decide: ({ vendor, request }, call) => sendDecision(vendor, request, within(call)),
    },
  }),
});
