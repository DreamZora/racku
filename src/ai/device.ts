/**
 * The AI device of `racku/ai`, which `aiDevice()` mounts: a provider of `ai-chat/v1`,
 * `ai-generation/v1`, and `ai-decision/v1` that holds no setting, no key, and no state. Each call
 * carries its vendor's setting with its request, and the device makes the request with the
 * request functions and the call's signal.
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

export default device({
  model: "ai",
  provides: { chat: AiChat, generation: AiGeneration, decision: AiDecision },
  powerOn: () => ({
    chat: {
      complete: ({ vendor, request }, call) => sendChat(vendor, request, { signal: call.signal }),
      stream: async ({ vendor, request }, call) =>
        (await streamChat(vendor, request, { signal: call.signal })).pipeThrough(
          packStream("chat.event"),
        ),
    },
    generation: {
      start: ({ vendor, request }, call) =>
        sendGeneration(vendor, request, { signal: call.signal }),
      get: ({ vendor, task }, call) => sendGenerationPoll(vendor, task, { signal: call.signal }),
      cancel: ({ vendor, task }, call) =>
        sendGenerationCancel(vendor, task, { signal: call.signal }),
    },
    decision: {
      decide: ({ vendor, request }, call) => sendDecision(vendor, request, { signal: call.signal }),
    },
  }),
});
