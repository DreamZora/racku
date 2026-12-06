/**
 * Tests of the decision connector, ai-decision/v1: the AI device in a rack, with each call's
 * setting for a vendor speaking TypeSafe's System One API, here a fake one, answers in the order
 * of the questions; a vendor's error reaches the caller as AI_VENDOR; a call whose timeout passes
 * stops the device's request to its vendor; and the container packs both kinds of the decision
 * form.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-connector
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#tests
 * @decision .agents/decisions/261203_231022-ai-vendors.md#the-ai-device
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decode as referenceDecode } from "@msgpack/msgpack";
import {
  type AiVendor,
  aiDevice,
  type DecisionRequest,
  type DecisionResponse,
  pack,
  packStream,
  readDecisionRequest,
  readDecisionResponse,
  unpack,
  unpackStream,
} from "racku/ai";
import type { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/decision.ts";
import { errorOf, useRacks, waitFor } from "./fixtures/app.ts";

const received: { body: Record<string, unknown>; images: string | null; auth: string | null }[] =
  [];
let aborted = 0;
let upstream: ReturnType<typeof Bun.serve>;

/** The fake vendor's answer to a question of System One's. */
function answerTo(question: Record<string, unknown>): Record<string, unknown> {
  if (question.type === "choice") {
    const [first = ""] = Object.keys(question.criteria as object);
    return { type: "choice", choice: first, confidence: 1, probabilities: { [first]: 1 } };
  }
  if (question.type === "box") {
    return { type: "box", box: { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 }, confidence: null };
  }
  return { type: "noul", noul: 0.75 };
}

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      received.push({
        body,
        images: request.headers.get("typesafe-danger-zone-images"),
        auth: request.headers.get("authorization"),
      });
      request.signal.addEventListener("abort", () => aborted++);
      if (body.model === "busy") return Response.json({ detail: "Overloaded" }, { status: 529 });
      if (body.model === "hang") return new Promise<Response>(() => {});
      // The map of answers comes in the reverse order of the questions.
      const questions = body.questions as Record<string, Record<string, unknown>>;
      const answers: Record<string, unknown> = {};
      for (const key of Object.keys(questions).reverse()) {
        answers[key] = answerTo(questions[key] ?? {});
      }
      // A vendor that leaves the second question without an answer.
      if (body.model === "partial") delete answers[Object.keys(questions)[1] ?? ""];
      return Response.json({
        model: "jev-1.14.0",
        answers,
        usage: { input_tokens: 42, output_tokens: 3 },
      });
    },
  });
});
afterAll(() => upstream.stop(true));

const startRack = useRacks();

async function provider() {
  return startRack({ slots: { 1: aiDevice() } });
}

/** The caller's setting, with its key, which goes with each call. */
const vendor = (): AiVendor => ({
  api: "typesafe.systemone",
  url: upstream.url.origin,
  key: "test-key",
});

const request = (model: string): DecisionRequest => ({
  model,
  input: [
    { type: "text", text: "The doorbell camera saw this:" },
    {
      type: "image",
      source: { type: "data", data: Uint8Array.fromBase64(F.PNG), mediaType: "image/png" },
    },
  ],
  questions: [
    { type: "boolean", name: "person", instructions: "Is a person at the door?" },
    {
      type: "choice",
      instructions: "What are they carrying?",
      options: [{ value: "package" }, { value: "nothing" }],
    },
    { type: "box", name: "where", instructions: "Where is the person?" },
  ],
});

// @doc docs/reference/ai.md#the-decision-connector
describe("the decision connector", () => {
  test("decide answers with the response, its answers in the order of the questions", async () => {
    const { running } = await provider();
    const response = (await running.call(
      "ai.decision",
      "decide",
      { vendor: vendor(), request: request("jev-1.14.0") },
      {
        timeout: 10_000,
      },
    )) as DecisionResponse;
    expect(response).toEqual({
      model: "jev-1.14.0",
      answers: [
        { type: "boolean", name: "person", probability: 0.75 },
        {
          type: "choice",
          name: "q2",
          choice: "package",
          probabilities: [{ value: "package", probability: 1 }],
          extensions: { "typesafe.systemone": { confidence: 1 } },
        },
        {
          type: "box",
          name: "where",
          box: { top: 0.1, bottom: 0.9, left: 0.2, right: 0.8 },
          extensions: { "typesafe.systemone": { confidence: null } },
        },
      ],
      usage: { inputTokens: 42, outputTokens: 3 },
    });
    // The image crossed the backplane as bytes, and reached the vendor as an asset.
    const sent = received.at(-1);
    expect(sent?.images).toBe("true");
    expect(sent?.auth).toBe("Bearer test-key");
    const state = (sent?.body.state ?? []) as [string, string];
    expect(state[0]).toBe("The doorbell camera saw this:");
    expect(((sent?.body.assets ?? {}) as Record<string, unknown>)[state[1]]).toEqual({
      type: "image",
      format: "png",
      data_base64: F.PNG,
    });
  });

  // @doc docs/reference/ai.md#request-functions
  // @doc docs/reference/errors.md#codes-of-rackuai
  test("an answer that leaves a question without one fails with AI_INVALID, rather than move the next answers up", async () => {
    const { running } = await provider();
    const error = await errorOf(
      running.call(
        "ai.decision",
        "decide",
        { vendor: vendor(), request: request("partial") },
        { timeout: 10_000 },
      ),
    );
    expect(error.code).toBe("AI_INVALID");
    expect(error.message).toContain("questions[1]");
    expect(error.data).toEqual({ api: "typesafe.systemone", path: "answers", questions: [1] });
  });

  test("a vendor's error reaches the caller as AI_VENDOR with the error form", async () => {
    const { running } = await provider();
    const error = await errorOf(
      running.call(
        "ai.decision",
        "decide",
        { vendor: vendor(), request: request("busy") },
        { timeout: 10_000 },
      ),
    );
    expect(error.code).toBe("AI_VENDOR");
    expect((error.data as { error: unknown }).error).toEqual({
      message: "Overloaded",
      type: "overloaded",
      status: 529,
    });
  });

  test("a call whose timeout passes stops the provider's request to its vendor", async () => {
    const { running } = await provider();
    const before = aborted;
    const error = await errorOf(
      running.call(
        "ai.decision",
        "decide",
        { vendor: vendor(), request: request("hang") },
        { timeout: 300 },
      ),
    );
    expect(error.code).toBe("RACK_TIMEOUT");
    await waitFor(() => (aborted > before ? true : undefined), 5_000);
  });

  test("a request that doesn't fit the form fails at the provider", async () => {
    const { running } = await provider();
    const sent = received.length;
    const error = await errorOf(
      running.call(
        "ai.decision",
        "decide",
        { vendor: vendor(), request: { questions: "none" } },
        { timeout: 10_000 },
      ),
    );
    expect(error.code).toBe("RACK_INVALID_INPUT");
    // The schema refused it before the provider wrote anything to its vendor.
    expect(received.length).toBe(sent);
  });
});

// @doc docs/reference/ai.md#the-decision-connector
describe("the container's kinds of the decision form", () => {
  const decisionRequest = readDecisionRequest("typesafe.systemone", F.typesafePictures);
  const decisionResponse = readDecisionResponse("perplexity.decisions", F.perplexityLocateAnswer);

  test("decision.request and decision.response pack and unpack, bytes as binaries", () => {
    const bytes = pack("decision.request", decisionRequest);
    expect(unpack(bytes, "decision.request")).toEqual({
      kind: "decision.request",
      value: decisionRequest,
    });
    const envelope = referenceDecode(bytes) as { value: { questions: unknown[] } };
    const option = (envelope.value.questions[0] as { options: { description: unknown[] }[] })
      .options[0];
    const image = (option?.description[0] ?? {}) as { source?: { data: unknown } };
    expect(image.source?.data).toBeInstanceOf(Uint8Array);
    expect(unpack(pack("decision.response", decisionResponse)).value).toEqual(decisionResponse);
  });

  test("a value that doesn't fit its kind fails with AI_INVALID", () => {
    let code = "";
    try {
      pack("decision.response", { answers: "none" });
    } catch (error) {
      code = (error as RackError).code;
    }
    expect(code).toBe("AI_INVALID");
  });

  test("streams of envelopes carry them too", async () => {
    const bytes = await new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(decisionResponse);
          controller.enqueue(decisionResponse);
          controller.close();
        },
      }).pipeThrough(packStream("decision.response")),
    ).bytes();
    const values: unknown[] = [];
    const pieces = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 7));
        controller.enqueue(bytes.subarray(7));
        controller.close();
      },
    });
    for await (const { value } of pieces.pipeThrough(unpackStream("decision.response"))) {
      values.push(value);
    }
    expect(values).toEqual([decisionResponse, decisionResponse]);
  });
});
