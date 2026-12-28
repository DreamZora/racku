import { device, RackError } from "racku";
import {
  AiChat,
  type AiError,
  type ChatStreamEvent,
  collectChat,
  dropExtensions,
  formatSse,
  readChatRequest,
  writeChatResponse,
  writeChatStream,
  writeError,
} from "racku/ai";
import { Http, httpHandler } from "racku/std";
import * as v from "valibot";
import { modelClient } from "./_model.ts";

const API = "openai.chat";

/** What makes a body a request of Chat Completions; the reader and the writers check the rest. */
const Request_ = v.looseObject({
  messages: v.pipe(
    v.array(
      v.looseObject({
        role: v.picklist(["system", "developer", "user", "assistant", "tool", "function"]),
        content: v.optional(v.nullable(v.union([v.string(), v.array(v.looseObject({ type: v.string() }))]))),
      }),
    ),
    v.minLength(1),
  ),
  stream: v.optional(v.nullable(v.boolean())),
  stream_options: v.optional(v.nullable(v.looseObject({ include_usage: v.optional(v.boolean()) }))),
});

/** The answer to a failure, in OpenAI's format. The vendor's own words can hold the key: none leave. */
function failure(type: AiError["type"], message: string): Response {
  const { status, body } = writeError(API, { type, message });
  return Response.json(body, { status });
}

function failureOf(error: unknown): Response {
  if (error instanceof RackError) {
    if (error.code === "AI_VENDOR") {
      const { type } = (error.data as { error: AiError }).error;
      return failure(type ?? "server", "the model's API answered with an error");
    }
    if (error.code === "RACK_TIMEOUT") return failure("timeout", "the model's API sent nothing for too long");
    if (error.code === "AI_UNMAPPED" || error.code === "RACK_INVALID_INPUT") {
      return failure("invalid_request", "the model can't take this request");
    }
  }
  return failure("server", "the model could not answer");
}

/** What the log may say of a failure: its code, never its message, which can hold the key. */
const codeOf = (error: unknown) => (error instanceof RackError ? error.code : "unknown");

export default device({
  model: "gateway",
  needs: { ai: AiChat },
  provides: { http: Http },
  powerOn: (ctx) => ({
    http: httpHandler(async (request) => {
      if (request.method !== "POST") return Response.json({ error: { message: "use POST" } }, { status: 405 });
      const origin = request.headers.get("origin");
      if (origin !== null && origin !== new URL(request.url).origin) return failure("permission", "forbidden");
      let body: v.InferOutput<typeof Request_>;
      let form: ReturnType<typeof readChatRequest>;
      try {
        body = v.parse(Request_, await request.json());
        form = dropExtensions(readChatRequest(API, body));
      } catch {
        return failure("invalid_request", "the body isn't a request of Chat Completions");
      }
      try {
        // The model is asked for a stream also for a whole answer: only so does a silence show,
        // apart from an answer that takes long.
        const events = await modelClient(ctx.ports.ai, ctx.baseDir).stream(
          { ...form, model: undefined, maxOutputTokens: form.maxOutputTokens ?? 4096 },
          { signal: request.signal },
        );
        const fallback = () => "drop" as const;
        if (body.stream !== true) {
          const collector = collectChat();
          for await (const event of events) {
            if (event.type === "error") throw new RackError("AI_VENDOR", "the model failed", { error: event.error });
            collector.push(event);
          }
          // Without the extensions: those of an OpenAI stream's first chunk keep its `choices`, which
          // the writer would put in place of the answer's.
          const answer = dropExtensions(collector.result());
          return Response.json(writeChatResponse(API, answer, { fallback }));
        }
        const reader = events.getReader();
        const writer = writeChatStream(API, { fallback, includeUsage: body.stream_options?.include_usage });
        const encoder = new TextEncoder();
        const encode = (event: ChatStreamEvent) => writer.push(event).map((sse) => encoder.encode(formatSse(sse)));
        const next = async () => {
          const { value } = await reader.read();
          if (value?.type === "error") throw new RackError("AI_VENDOR", "the model failed", { error: value.error });
          return value;
        };
        // Until the answer has begun, a failure still gets a status of its own.
        const head: Uint8Array[] = [];
        for (;;) {
          const event = await next();
          if (event === undefined) throw new RackError("AI_GONE", "the model's answer ended before it began");
          head.push(...encode(event));
          if (event.type === "part" || event.type === "delta" || event.type === "finish") break;
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              for (const chunk of head) controller.enqueue(chunk);
            },
            async pull(controller) {
              try {
                for (;;) {
                  const event = await next();
                  if (event === undefined) return controller.close();
                  const chunks = encode(event);
                  if (chunks.length === 0) continue;
                  for (const chunk of chunks) controller.enqueue(chunk);
                  return;
                }
              } catch (error) {
                // The answer ends early, without its closing event.
                controller.error(error instanceof RackError ? new RackError(error.code, "the answer was cut off") : error);
              }
            },
            cancel: () => reader.cancel(),
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      } catch (error) {
        ctx.log.warn("a request to the model failed", { code: codeOf(error) });
        return failureOf(error);
      }
    }),
  }),
});
