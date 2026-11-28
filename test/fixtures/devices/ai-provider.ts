import { device } from "racku";
import {
  AiChat,
  aiError,
  type ChatStreamEvent,
  packStream,
  readChatResponse,
  readChatStream,
  readError,
  readSse,
  type SseEvent,
  writeChatRequest,
} from "racku/ai";
import * as v from "valibot";

/**
 * A provider of `ai-chat/v1` that calls a vendor speaking Anthropic's Messages API at the
 * configured URL: the tests run a fake one.
 */
export default device({
  model: "ai-provider",
  config: v.object({ url: v.string() }),
  provides: { chat: AiChat },
  powerOn: (ctx) => {
    const post = (body: unknown, signal: AbortSignal) =>
      fetch(`${ctx.config.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2026-10-21" },
        body: JSON.stringify(body),
        signal,
      });
    return {
      chat: {
        complete: async (request, call) => {
          const response = await post(
            writeChatRequest("anthropic.messages", { ...request, stream: false }),
            call.signal,
          );
          const body: unknown = await response.json();
          if (!response.ok) throw aiError(readError("anthropic.messages", body, response.status));
          return readChatResponse("anthropic.messages", body);
        },
        stream: async (request, call) => {
          const response = await post(
            writeChatRequest("anthropic.messages", { ...request, stream: true }),
            call.signal,
          );
          if (!response.ok || response.body === null) {
            throw aiError(readError("anthropic.messages", await response.json(), response.status));
          }
          const reader = readChatStream("anthropic.messages");
          return response.body
            .pipeThrough(readSse())
            .pipeThrough(
              new TransformStream<SseEvent, ChatStreamEvent>({
                transform(event, controller) {
                  for (const formEvent of reader.push(event)) controller.enqueue(formEvent);
                },
                flush(controller) {
                  for (const formEvent of reader.end()) controller.enqueue(formEvent);
                },
              }),
            )
            .pipeThrough(packStream("chat.event"));
        },
      },
    };
  },
});
