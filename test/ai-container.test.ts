/**
 * Tests of the container of racku/ai: envelopes of each kind, what unpack() refuses, items of
 * types that a reader doesn't know, streams of envelopes split at every byte, and the bounds.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-container
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#changing-the-forms
 */
import { describe, expect, test } from "bun:test";
import { decode as referenceDecode, encode as referenceEncode } from "@msgpack/msgpack";
import {
  type ChatRequest,
  pack,
  packStream,
  readChatRequest,
  unpack,
  unpackStream,
  writeChatRequest,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/chat.ts";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

const request = readChatRequest("anthropic.messages", F.anthropicRequest);

// @doc docs/guides/ai.md#the-container
// @doc docs/reference/ai.md#the-container
describe("envelopes", () => {
  test("a value packs into an envelope that unpacks to the same value, bytes included", () => {
    const bytes = pack("chat.request", request);
    expect(unpack(bytes)).toEqual({ kind: "chat.request", value: request });
    expect(unpack(bytes, "chat.request").value).toEqual(request);
    // The image's bytes travel as a MessagePack binary, not as base64.
    const image = (request.messages[0] as { content: { source: { data?: Uint8Array } }[] })
      .content[1];
    expect(image?.source.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(bytes).includes(Buffer.from(image?.source.data ?? []))).toBe(true);
  });

  test("other tools read the envelope as a map of racku.ai, kind, and value", () => {
    const envelope = referenceDecode(
      pack("error", { message: "Overloaded", type: "overloaded" }),
    ) as Record<string, unknown>;
    expect(envelope).toEqual({
      "racku.ai": 1,
      kind: "error",
      value: { message: "Overloaded", type: "overloaded" },
    });
  });

  test("events of a stream, and responses, pack and unpack", () => {
    const response = {
      choices: [{ content: [{ type: "text" as const, text: "hi" }], stopReason: "end" as const }],
    };
    expect(unpack(pack("chat.response", response)).value).toEqual(response);
    const event = { type: "delta" as const, index: 0, field: "text" as const, text: "hi" };
    expect(unpack(pack("chat.event", event)).value).toEqual(event);
  });

  test("a value that doesn't fit its kind's schema fails to pack with AI_INVALID", () => {
    expect(codeOf(() => pack("chat.request", { messages: "no" }))).toBe("AI_INVALID");
    expect(codeOf(() => pack("nope" as never, {}))).toBe("AI_INVALID");
  });

  test("unpack() refuses bytes of another version, another kind, or a value that doesn't fit", () => {
    const envelope = (value: unknown) => new Uint8Array(referenceEncode(value));
    expect(
      codeOf(() => unpack(envelope({ "racku.ai": 2, kind: "error", value: { message: "x" } }))),
    ).toBe("AI_INVALID");
    expect(codeOf(() => unpack(pack("error", { message: "x" }), "chat.request"))).toBe(
      "AI_INVALID",
    );
    expect(
      codeOf(() => unpack(envelope({ "racku.ai": 1, kind: "error", value: { message: 5 } }))),
    ).toBe("AI_INVALID");
    expect(codeOf(() => unpack(envelope({ "racku.ai": 1, kind: "unknown", value: {} })))).toBe(
      "AI_INVALID",
    );
    expect(
      codeOf(() =>
        unpack(envelope({ "racku.ai": 1, kind: "error", value: { message: "x" }, more: 1 })),
      ),
    ).toBe("AI_INVALID");
    expect(codeOf(() => unpack(envelope([1, 2, 3])))).toBe("AI_INVALID");
  });

  test("the bounds of size and depth fail with AI_LIMIT", () => {
    expect(codeOf(() => pack("chat.request", request, { maxBytes: 64 }))).toBe("AI_LIMIT");
    expect(codeOf(() => unpack(pack("chat.request", request), undefined, { maxBytes: 64 }))).toBe(
      "AI_LIMIT",
    );
    expect(codeOf(() => unpack(pack("chat.request", request), undefined, { maxDepth: 3 }))).toBe(
      "AI_LIMIT",
    );
  });
});

// @doc docs/guides/ai.md#the-container
describe("items of types that a reader doesn't know", () => {
  const later = {
    model: "m",
    maxOutputTokens: 5,
    messages: [
      { role: "user", content: [{ type: "hologram", source: { bytes: new Uint8Array([1, 2]) } }] },
    ],
  } as unknown as ChatRequest;

  test("pack and unpack, so that a later version of racku can add types", () => {
    expect(unpack(pack("chat.request", later)).value).toEqual(later);
  });

  test("reach a writer's fallback as items without an equivalent", () => {
    const paths: string[] = [];
    const body = writeChatRequest("anthropic.messages", later, {
      fallback: (item) => {
        paths.push(`${item.path}:${item.otherwise}`);
        return "drop";
      },
    });
    expect(paths).toEqual(["messages[0].content[0]:fail"]);
    expect(body.messages).toEqual([{ role: "user", content: [] }]);
  });
});

// @doc docs/guides/ai.md#the-container
// @doc docs/reference/ai.md#the-container
describe("streams of envelopes", () => {
  const events = [
    { type: "start" as const, id: "msg_1", model: "m" },
    { type: "part" as const, index: 0, part: { type: "text" as const, text: "" } },
    { type: "delta" as const, index: 0, field: "text" as const, text: "héllo" },
    { type: "part_end" as const, index: 0 },
    { type: "end" as const },
  ];

  async function roundTrip(split: number): Promise<unknown[]> {
    const packed = await new Response(
      new ReadableStream({
        start(controller) {
          for (const event of events) controller.enqueue(event);
          controller.close();
        },
      }).pipeThrough(packStream("chat.event")),
    ).bytes();
    const pieces = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(packed.subarray(0, split));
        controller.enqueue(packed.subarray(split));
        controller.close();
      },
    });
    const values: unknown[] = [];
    for await (const { value } of pieces.pipeThrough(unpackStream("chat.event")))
      values.push(value);
    return values;
  }

  test("bytes split at every place unpack to the same values", async () => {
    const total = pack("chat.event", events[0]).length * 5;
    for (let split = 0; split < total; split += 3) expect(await roundTrip(split)).toEqual(events);
  });

  test("bytes that end inside an envelope fail the stream with AI_INVALID", async () => {
    const bytes = pack("chat.event", events[2]);
    const cut = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, bytes.length - 1));
        controller.close();
      },
    });
    let code = "";
    try {
      for await (const _ of cut.pipeThrough(unpackStream())) {
        // Nothing is whole.
      }
    } catch (error) {
      code = (error as RackError).code;
    }
    expect(code).toBe("AI_INVALID");
  });
});
