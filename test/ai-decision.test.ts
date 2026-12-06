/**
 * Tests of the decision form of racku/ai: round trips of the requests, answers, and errors of
 * TypeSafe's System One API, OpenAI's Decisions API, OpenRouter's, Perplexity's, and Cloudflare's
 * Clef; every line of the mappings both ways; conversions between System One and OpenAI; the
 * order of answers by the questions; the confidence that vendors document; and every item that
 * fails without a fallback reaching it with its default.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#tests
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-mappings
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-form
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#fields-that-an-api-requires
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#normalizations
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#tests
 */
import { describe, expect, test } from "bun:test";
import {
  AiDecision,
  type AiHttpRequest,
  convertDecisionRequest,
  convertDecisionResponse,
  type DecisionApi,
  type DecisionChoiceQuestion,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionScoreQuestion,
  type DecisionWriteOptions,
  type Fallback,
  readDecisionRequest,
  readDecisionResponse,
  readError,
  type Unmapped,
  type VendorItem,
  writeDecisionRequest,
  writeDecisionResponse,
  writeError,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/decision.ts";

const TS = "typesafe.systemone";
const OA = "openai.decisions";
const OR = "openrouter.decisions";
const PP = "perplexity.decisions";
const CF = "cloudflare.clef";

const bytes = (base64: string) => Uint8Array.fromBase64(base64);
const png = { type: "data" as const, data: bytes(F.PNG), mediaType: "image/png" };
const pngPart = { type: "image" as const, source: png };
const jpegPart = (n: number) => ({
  type: "image" as const,
  source: { type: "data" as const, data: bytes(F.jpeg(n)), mediaType: "image/jpeg" },
});
const KEY = /^<image:[0-9a-f]{32}>$/;

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

interface Attempt<T> {
  /** The items that reached the fallback, as `kind path default`. */
  seen: string[];
  items: Unmapped[];
  value?: T;
  error?: RackError;
}

/** Writes with a fallback that records each item and gives `answer`'s answer. */
function attempt<T>(
  write: (options: DecisionWriteOptions) => T,
  answer: Fallback = () => undefined,
): Attempt<T> {
  const items: Unmapped[] = [];
  const seen = () => items.map((item) => `${item.kind} ${item.path} ${item.otherwise}`);
  try {
    const value = write({
      fallback: (item) => {
        items.push(item);
        return answer(item);
      },
    });
    return { seen: seen(), items, value };
  } catch (error) {
    if (error instanceof RackError) return { seen: seen(), items, error };
    throw error;
  }
}

/** The items that an `AI_UNMAPPED` error lists, as `kind path`. */
function failed(error: RackError | undefined): string[] {
  expect(error?.code).toBe("AI_UNMAPPED");
  const items = (error?.data as { items?: { kind: string; path: string }[] } | undefined)?.items;
  return (items ?? []).map((item) => `${item.kind} ${item.path}`);
}

function body(http: AiHttpRequest): Record<string, unknown> {
  return http.body ?? {};
}

/**
 * The normalization of TypeSafe's assets, which get new keys: each new key takes the key of the
 * fixture's asset with the same bytes.
 */
function originalKeys(
  http: AiHttpRequest,
  assets: Record<string, { data_base64: string }>,
): AiHttpRequest {
  const byBytes = new Map(Object.entries(assets).map(([key, asset]) => [asset.data_base64, key]));
  const written = (body(http).assets ?? {}) as Record<string, { data_base64: string }>;
  const names = new Map<string, string>();
  for (const [key, asset] of Object.entries(written)) {
    expect(key in assets || KEY.test(key)).toBe(true);
    if (KEY.test(key)) names.set(key, byBytes.get(asset.data_base64) ?? key);
  }
  const rename = (value: unknown): unknown => {
    if (typeof value === "string") return names.get(value) ?? value;
    if (Array.isArray(value)) return value.map(rename);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rename(item)]));
    }
    return value;
  };
  const renamed = rename(body(http)) as Record<string, unknown>;
  renamed.assets = Object.fromEntries(
    Object.entries(written).map(([key, asset]) => [names.get(key) ?? key, asset]),
  );
  return { ...http, body: renamed };
}

function roundTrip(api: DecisionApi, http: AiHttpRequest): AiHttpRequest {
  return writeDecisionRequest(api, readDecisionRequest(api, http));
}

function answerTrip(api: DecisionApi, answer: unknown): Record<string, unknown> {
  return writeDecisionResponse(api, readDecisionResponse(api, answer));
}

/** A request of the form with one question and some input. */
const asking = (input: DecisionRequest["input"], question?: DecisionQuestion): DecisionRequest => ({
  model: "m",
  input,
  questions: [question ?? { type: "boolean", name: "q", instructions: "Is it?" }],
});

/** A response of the form with one answer. */
const answering = (answer: DecisionResponse["answers"][number]): DecisionResponse => ({
  model: "m",
  answers: [answer],
  usage: { inputTokens: 1, outputTokens: 0 },
});

// @doc docs/guides/ai.md#decisions
// @doc docs/reference/ai.md#decisions
// @doc docs/reference/ai.md#decisions-normalizations
describe("decisions", () => {
  test("a request of OpenAI's converts to System One, and its answer back in OpenAI's order", () => {
    const openai: AiHttpRequest = {
      method: "POST",
      path: "/decisions",
      body: {
        model: "gpt-6-luna",
        input: "The package arrived with a broken screen.",
        questions: [
          { type: "predicate", instructions: "Is the item damaged?" },
          { type: "predicate", name: "refund", instructions: "Does the customer want a refund?" },
        ],
      },
    };
    const systemOne = convertDecisionRequest(OA, TS, openai);
    expect(systemOne).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/systemone",
      body: {
        model: "gpt-6-luna",
        state: "The package arrived with a broken screen.",
        questions: {
          q1: { type: "noul", instructions: "Is the item damaged?" },
          refund: { type: "noul", instructions: "Does the customer want a refund?" },
        },
      },
    });
    // TypeSafe answers in a map, here in another order than the questions.
    const answered = {
      model: "jev-1.14.0",
      answers: { refund: { type: "noul", noul: 0.2 }, q1: { type: "noul", noul: 0.95 } },
      usage: { input_tokens: 40, output_tokens: 2 },
    };
    const questions = readDecisionRequest(OA, openai).questions;
    expect(convertDecisionResponse(TS, OA, answered, { questions })).toEqual({
      model: "jev-1.14.0",
      answers: [
        { type: "predicate", name: null, probability: 0.95 },
        { type: "predicate", name: "refund", probability: 0.2 },
      ],
      // OpenAI's reference requires the details, whose counts TypeSafe doesn't give.
      // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
      usage: {
        input_tokens: 40,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 42,
      },
    });
  });

  test("the five APIs' request writers return HTTP descriptions, and their response writers bodies", () => {
    const request = asking("Evidence.", { type: "boolean", name: "q", instructions: "Is it?" });
    const response = answering({ type: "boolean", name: "q", probability: 0.5 });
    const paths: Record<DecisionApi, string> = {
      [TS]: "/systemone",
      [OA]: "/decisions",
      [OR]: "/decisions",
      [PP]: "/decisions",
      [CF]: "/run/@cf/cloudflare/m",
    };
    for (const api of [TS, OA, OR, PP, CF] as const) {
      const http = writeDecisionRequest(api, request);
      expect(http.method).toBe("POST");
      expect(http.path).toBe(paths[api]);
      expect(http.body).toMatchObject({ model: "m" });
      const answer = writeDecisionResponse(api, response);
      expect(api === CF ? answer.result : answer).toMatchObject({ model: "m" });
    }
  });

  test("AiDecision is ai-decision/v1, with one member, decide", () => {
    expect(AiDecision.id).toBe("ai-decision/v1");
    expect(Object.keys(AiDecision.members)).toEqual(["decide"]);
  });
});

// @doc docs/reference/ai.md#system-one
describe("TypeSafe's System One API", () => {
  test("the examples of the OpenAPI document come back as they were", () => {
    for (const fixture of [F.typesafeNoul, F.typesafeChoice, F.typesafeScore]) {
      expect(roundTrip(TS, fixture)).toEqual(structuredClone(fixture));
    }
    for (const fixture of [
      F.typesafeNoulAnswer,
      F.typesafeChoiceAnswer,
      F.typesafeScoreAnswer,
      F.typesafeBoxAnswer,
    ]) {
      expect(answerTrip(TS, fixture)).toEqual(structuredClone(fixture));
    }
  });

  test("questions read in the map's order, each key as its name, and answers by name", () => {
    expect(readDecisionRequest(TS, F.typesafeChoice)).toEqual({
      model: "jev-latest",
      input: "I was charged twice for my subscription this month. Please refund the extra charge.",
      questions: [
        {
          type: "choice",
          name: "tone",
          instructions: "What is the tone of this message?",
          options: [
            { value: "angry", description: "An upset or hostile message" },
            { value: "calm", description: "A neutral or polite message" },
            { value: "excited", description: "An enthusiastic or eager message" },
          ],
        },
      ],
    });
    expect(readDecisionRequest(TS, F.typesafeScore).questions[0]).toEqual({
      type: "score",
      name: "urgency",
      instructions: "How urgent is this message?",
      levels: [
        { label: "Can wait" },
        { label: "Needs attention this week" },
        { label: "Needs attention today" },
      ],
    });
    expect(readDecisionResponse(TS, F.typesafeChoiceAnswer).answers).toEqual([
      {
        type: "choice",
        name: "tone",
        choice: "calm",
        probabilities: [
          { value: "angry", probability: 0.15 },
          { value: "calm", probability: 0.8 },
          { value: "excited", probability: 0.05 },
        ],
        extensions: { [TS]: { confidence: 0.7 } },
      },
    ]);
    expect(readDecisionResponse(TS, F.typesafeScoreAnswer)).toEqual({
      model: "jev-latest",
      answers: [
        {
          type: "score",
          name: "urgency",
          score: 1.7,
          probabilities: [
            { level: 0, label: "Can wait", probability: 0.1 },
            { level: 1, label: "Needs attention this week", probability: 0.1 },
            { level: 2, label: "Needs attention today", probability: 0.8 },
          ],
          extensions: { [TS]: { confidence: 0.55 } },
        },
      ],
      usage: { inputTokens: 120, outputTokens: 12 },
    });
  });

  test("noul reads as boolean, its criteria as yes and no, and null as absent", () => {
    const form = readDecisionRequest(TS, F.typesafeLongContext);
    expect(form.questions[0]).toEqual({ type: "boolean", name: "closed", yes: "It is shut." });
    const written = writeDecisionRequest(TS, {
      ...form,
      questions: [{ type: "boolean", instructions: "Shut?", yes: "Closed.", no: "Open." }],
    });
    expect(body(written).questions).toEqual({
      q1: { type: "noul", instructions: "Shut?", criteria: { true: "Closed.", false: "Open." } },
    });
  });

  test("a string state stays a string, and a list of JSON is one json part, both ways", () => {
    expect(readDecisionRequest(TS, F.typesafeNoul).input).toBe(
      "I was charged twice for my subscription this month. Please refund the extra charge.",
    );
    const form = readDecisionRequest(TS, F.typesafeLongContext);
    expect(form.input).toEqual([
      {
        type: "json",
        data: [
          { seconds_ago: 2, event: "door opened" },
          { seconds_ago: 0, event: "door closed" },
        ],
      },
    ]);
    // instructions: null is no instructions, and goes back as none.
    const expected = structuredClone(F.typesafeLongContext);
    delete (body(expected).questions as { closed: { instructions?: unknown } }).closed.instructions;
    expect(roundTrip(TS, F.typesafeLongContext)).toEqual(expected);
  });

  test("an object state is one json part, and a list of one text part is written as a string", () => {
    expect(readDecisionRequest(OR, F.openrouterRequest).input).toEqual([
      {
        type: "json",
        data: {
          customer_tier: "enterprise",
          ticket:
            "My checkout page shows a blank screen after I click Pay. I have tried two browsers.",
        },
      },
    ]);
    expect(body(writeDecisionRequest(TS, asking([{ type: "text", text: "plain" }]))).state).toBe(
      "plain",
    );
    expect(
      body(writeDecisionRequest(TS, asking([{ type: "json", data: { a: [1, 2] } }]))).state,
    ).toEqual({ a: [1, 2] });
    expect(
      body(
        writeDecisionRequest(
          TS,
          asking([
            { type: "text", text: "Notes:" },
            { type: "json", data: { a: 1 } },
          ]),
        ),
      ).state,
    ).toEqual(["Notes:", { a: 1 }]);
  });

  test("an asset that a whole string names is an image part, under a new key on the way back", () => {
    const form = readDecisionRequest(TS, F.typesafeBox);
    expect(form).toEqual({
      model: "jev-preview",
      input: [pngPart],
      questions: [
        { type: "box", name: "red_rectangle", instructions: "Locate the red rectangle." },
      ],
    });
    const written = writeDecisionRequest(TS, form);
    const [key] = Object.keys(body(written).assets as object);
    expect(key).toMatch(KEY);
    expect(written.headers).toEqual({ "typesafe-danger-zone-images": "true" });
    // A state that was one reference comes back as a list of one: a list of one image part is
    // "any other list", which the writer writes as a list.
    const expected = structuredClone(F.typesafeBox);
    body(expected).state = ["photo"];
    expect(originalKeys(written, body(F.typesafeBox).assets as never)).toEqual(expected);
  });

  test("references inside longer text and JSON stay as text, with their assets in the extensions", () => {
    const form = readDecisionRequest(TS, F.typesafePictures);
    expect(form.input).toEqual([{ type: "json", data: { camera: "e48a6f30-cam" } }]);
    const [gesture, badge, openness] = form.questions as [
      DecisionChoiceQuestion,
      DecisionQuestion,
      DecisionScoreQuestion,
    ];
    expect(gesture.options).toEqual([
      { value: "thumbs_up", description: [jpegPart(1)] },
      {
        value: "open_palm",
        description: [
          {
            type: "json",
            data: {
              description: "A hand held up with the palm facing the camera.",
              examples: ["4fd2e7b9-palm1", "c83a0e15-palm2"],
            },
          },
        ],
      },
      { value: "fist", description: [jpegPart(4)] },
      { value: "none", description: "No hand, or a hand that matches none of the examples." },
    ]);
    expect(badge).toEqual({
      type: "boolean",
      name: "is_badge_holder",
      instructions:
        "Is the person in `camera` the same person as in this badge photo: 9a21c7d3-badge?",
      yes: [
        {
          type: "json",
          data: { description: "Correctly matched", examples: ["9a21c7d3-badge"] },
        },
      ],
      no: "A different person.",
    });
    expect(openness.levels).toEqual([
      { description: [jpegPart(4)] },
      { label: "Half open" },
      { description: [jpegPart(2)] },
    ]);
    // The assets that only image parts took aren't kept: TypeSafe refuses one that nothing uses.
    const kept = form.extensions?.[TS]?.assets as Record<string, unknown>;
    expect(Object.keys(kept)).toEqual([
      "e48a6f30-cam",
      "4fd2e7b9-palm1",
      "c83a0e15-palm2",
      "9a21c7d3-badge",
    ]);

    const written = writeDecisionRequest(TS, form);
    const expected = structuredClone(F.typesafePictures);
    const questions = body(expected).questions as Record<string, { criteria: unknown }>;
    const criteria = questions.gesture?.criteria as Record<string, unknown>;
    criteria.thumbs_up = ["0b6c51aa-thumb"];
    criteria.fist = ["a7e94d02-fist"];
    (questions.openness as { criteria: unknown }).criteria = [
      ["a7e94d02-fist"],
      "Half open",
      ["4fd2e7b9-palm1"],
    ];
    const normalized = originalKeys(written, F.pictureAssets);
    expect(normalized.body?.questions).toEqual(body(expected).questions);
    expect(normalized.body?.state).toEqual(body(expected).state);
    expect(normalized.body?.assets).toEqual(body(expected).assets);
    expect(normalized.headers).toEqual({ "typesafe-danger-zone-images": "true" });
  });

  test("a multipart request reads its request part and files, and is written as JSON", () => {
    const form = readDecisionRequest(TS, F.typesafeMultipart);
    expect(form.input).toEqual([{ type: "json", data: { door: "a3f1c2e8-door" } }]);
    expect(writeDecisionRequest(TS, form)).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/systemone",
      headers: { "typesafe-danger-zone-images": "true" },
      body: {
        model: "jev-latest",
        state: { door: "a3f1c2e8-door" },
        questions: {
          person_present: { type: "noul", instructions: "Is there a person in `door`?" },
        },
        // A multipart request is written as JSON with data_base64, and jpeg as jpg.
        assets: { "a3f1c2e8-door": { type: "image", format: "jpg", data_base64: F.JPEG } },
      },
    });
  });

  test("an image part is written as an asset of PNG or JPEG bytes, jpeg as jpg", () => {
    const form = readDecisionRequest(TS, {
      method: "POST",
      path: "/systemone",
      body: {
        model: "jev-latest",
        state: ["Is this the same dog?", "5f0c2a91-dog"],
        questions: { same: { type: "noul" } },
        assets: { "5f0c2a91-dog": { type: "image", format: "jpeg", data_base64: F.JPEG } },
      },
    });
    expect(form.input).toEqual([
      { type: "text", text: "Is this the same dog?" },
      { type: "image", source: { type: "data", data: bytes(F.JPEG), mediaType: "image/jpeg" } },
    ]);
    const written = body(writeDecisionRequest(TS, form));
    const [key] = Object.keys(written.assets as object);
    expect(written.state).toEqual(["Is this the same dog?", key]);
    expect(written.assets).toEqual({
      [key as string]: { type: "image", format: "jpg", data_base64: F.JPEG },
    });
  });

  test("the long-context header goes into the extensions and back as a header", () => {
    const form = readDecisionRequest(TS, F.typesafeLongContext);
    expect(form.extensions).toEqual({
      [TS]: { headers: { "typesafe-danger-zone-long-context": "true" } },
    });
    const written = writeDecisionRequest(TS, form);
    expect(written.headers).toEqual({ "typesafe-danger-zone-long-context": "true" });
    expect(body(written).headers).toBeUndefined();
  });

  test("criteria read as state is: a choice's null is no description, written back as null", () => {
    const form = readDecisionRequest(OR, F.openrouterImage);
    expect((form.questions[1] as DecisionChoiceQuestion).options).toEqual([
      { value: "red" },
      { value: "green" },
      { value: "blue" },
    ]);
    const written = writeDecisionRequest(
      TS,
      asking("x", {
        type: "choice",
        name: "c",
        options: [
          { value: "a" },
          { value: "b", description: "Bee" },
          { value: "c", description: [{ type: "json", data: { kind: "insect" } }] },
        ],
      }),
    );
    expect((body(written).questions as Record<string, unknown>).c).toEqual({
      type: "choice",
      criteria: { a: null, b: "Bee", c: { kind: "insect" } },
    });
  });

  test("a level writes as its label or as its description's content", () => {
    const written = writeDecisionRequest(
      TS,
      asking("x", {
        type: "score",
        name: "s",
        levels: [
          { label: "Low" },
          { description: [{ type: "json", data: { level: "middle" } }] },
          { description: "High" },
        ],
      }),
    );
    expect((body(written).questions as Record<string, unknown>).s).toEqual({
      type: "score",
      criteria: ["Low", { level: "middle" }, "High"],
    });
  });

  test("a writer fills missing names with q1, q2, and so on, by position", () => {
    const written = writeDecisionRequest(TS, {
      model: "m",
      input: "x",
      questions: [
        { type: "boolean", instructions: "A?" },
        { type: "boolean", name: "named", instructions: "B?" },
        { type: "boolean", instructions: "C?" },
      ],
    });
    expect(Object.keys(body(written).questions as object)).toEqual(["q1", "named", "q3"]);
  });

  test("a non-string entry of the legend stays in the answer's extensions and goes back", () => {
    const answer = {
      model: "jev-latest",
      answers: {
        openness: {
          type: "score",
          score: 1,
          confidence: 0.5,
          legend: { "0": "Closed", "1": { picture: "<image:00000000000000000000000000000000>" } },
          probabilities: { "0": 0.5, "1": 0.5 },
        },
      },
      usage: { input_tokens: 1, output_tokens: 0 },
    };
    const form = readDecisionResponse(TS, answer);
    expect(form.answers[0]).toEqual({
      type: "score",
      name: "openness",
      score: 1,
      probabilities: [
        { level: 0, label: "Closed", probability: 0.5 },
        { level: 1, probability: 0.5 },
      ],
      extensions: {
        [TS]: {
          confidence: 0.5,
          legend: { "1": { picture: "<image:00000000000000000000000000000000>" } },
        },
      },
    });
    expect(writeDecisionResponse(TS, form)).toEqual(answer);
  });

  test("a box answer's confidence is TypeSafe's own value, or null", () => {
    const form = readDecisionResponse(TS, F.typesafeBoxAnswer);
    expect(form.answers[0]).toEqual({
      type: "box",
      name: "red_rectangle",
      box: { top: 0.2, bottom: 0.66, left: 0.19, right: 0.68 },
      extensions: { [TS]: { confidence: null } },
    });
    const box = { type: "box" as const, name: "b", box: { top: 0, bottom: 1, left: 0, right: 1 } };
    expect(writeDecisionResponse(TS, answering(box)).answers).toEqual({
      b: { type: "box", box: { top: 0, bottom: 1, left: 0, right: 1 }, confidence: null },
    });
  });

  test("answers of types that the reader doesn't know are vendor items in their places", () => {
    const form = readDecisionResponse(TS, {
      model: "jev-latest",
      answers: { a: { type: "noul", noul: 0.5 }, b: { type: "sketch", lines: [] } },
      usage: { input_tokens: 1, output_tokens: 0 },
    });
    expect(form.answers[1]).toEqual({
      type: "vendor",
      api: TS,
      value: { b: { type: "sketch", lines: [] } },
    });
  });

  test("values nested more than 64 levels deep fail with AI_LIMIT", () => {
    let deep: unknown = "bottom";
    for (let level = 0; level < 70; level++) deep = { inner: deep };
    expect(
      codeOf(() =>
        readDecisionRequest(TS, {
          method: "POST",
          path: "/systemone",
          body: { model: "m", state: deep, questions: { q: { type: "noul" } } },
        }),
      ),
    ).toBe("AI_LIMIT");
  });

  test("a body without a map of questions or answers fails with AI_INVALID", () => {
    expect(
      codeOf(() =>
        readDecisionRequest(TS, { method: "POST", path: "/systemone", body: { questions: [] } }),
      ),
    ).toBe("AI_INVALID");
    expect(codeOf(() => readDecisionResponse(TS, { answers: [] }))).toBe("AI_INVALID");
    expect(codeOf(() => readDecisionResponse(TS, "no"))).toBe("AI_INVALID");
  });

  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  test("token counts that TypeSafe's SDK gives as null are written back as null, and are missing for other APIs", () => {
    const answer = {
      model: "jev-1.14.0",
      answers: { late: { type: "noul", noul: 0.4 } },
      usage: { input_tokens: null, output_tokens: null },
    };
    expect(readDecisionResponse(TS, answer).usage).toEqual({
      extensions: { [TS]: { input_tokens: null, output_tokens: null } },
    });
    const run = attempt((options) =>
      writeDecisionResponse(TS, readDecisionResponse(TS, answer), options),
    );
    expect(run.seen).toEqual([]);
    expect(run.value).toEqual(structuredClone(answer));
    const partial = { ...answer, usage: { input_tokens: 120, output_tokens: null } };
    expect(answerTrip(TS, partial)).toEqual(structuredClone(partial));
    // OpenAI and Perplexity require the counts, which a null leaves missing.
    for (const api of [OA, PP] as const) {
      const converted = attempt((options) => convertDecisionResponse(TS, api, answer, options));
      expect(failed(converted.error)).toEqual([
        "required usage.inputTokens",
        "required usage.outputTokens",
      ]);
    }
  });
});

// @doc docs/reference/ai.md#openai-decisions
describe("OpenAI's Decisions API", () => {
  test("the reference's and the guide's examples come back as they were", () => {
    for (const fixture of [
      F.openaiPredicate,
      F.openaiChoice,
      F.openaiScore,
      F.openaiJson,
      F.openaiImage,
      F.openaiInstructionImages,
    ]) {
      expect(roundTrip(OA, fixture)).toEqual(structuredClone(fixture));
    }
    for (const fixture of [
      F.openaiPredicateAnswer,
      F.openaiChoiceAnswer,
      F.openaiScoreAnswer,
      F.openaiConversationAnswer,
    ]) {
      expect(answerTrip(OA, fixture)).toEqual(structuredClone(fixture));
    }
  });

  test("a conversation comes back with its user messages as lists of parts, merged in their runs", () => {
    const expected = structuredClone(F.openaiConversation);
    const input = body(expected).input as unknown[];
    // User messages lose type: "message", take their content as a list of parts, and merge.
    input.splice(1, 2, {
      role: "user",
      content: [
        { type: "input_text", text: "My order hasn't arrived." },
        {
          type: "input_text",
          text: "Order 1042, shipped on Monday.",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    });
    expect(roundTrip(OA, F.openaiConversation)).toEqual(expected);
  });

  test("input reads as a string, or as the parts of user messages with other items as vendor items", () => {
    expect(readDecisionRequest(OA, F.openaiPredicate).input).toBe(
      "The package arrived with a broken screen.",
    );
    const form = readDecisionRequest(OA, F.openaiConversation);
    expect(form.input).toEqual([
      {
        type: "vendor",
        api: OA,
        value: { role: "developer", content: "Judge only what the customer says." },
      },
      { type: "text", text: "My order hasn't arrived." },
      {
        type: "text",
        text: "Order 1042, shipped on Monday.",
        extensions: { [OA]: { prompt_cache_breakpoint: { mode: "explicit" } } },
      },
      {
        type: "vendor",
        api: OA,
        value: {
          type: "function_call",
          call_id: "call_1",
          name: "track_order",
          arguments: '{"order":1042}',
        },
      },
      {
        type: "vendor",
        api: OA,
        value: { type: "function_call_output", call_id: "call_1", output: "In transit, delayed." },
      },
      {
        type: "vendor",
        api: OA,
        value: {
          role: "assistant",
          content: [{ type: "output_text", text: "Your order is delayed." }],
          phase: "final_answer",
        },
      },
    ]);
    expect(form.userId).toBe("user-42");
    expect(form.extensions).toEqual({
      [OA]: {
        prompt_cache_key: "support-1042",
        prompt_cache_options: { mode: "explicit", ttl: "30m" },
      },
    });
    expect(form.questions[1]).toEqual({
      type: "choice",
      instructions: "Should the agent apologize?",
      options: [{ value: true }, { value: false, description: "No apology is due." }],
    });
  });

  test("parts read as text, images with their detail, and JSON", () => {
    expect(readDecisionRequest(OA, F.openaiImage).input).toEqual([
      { type: "text", text: "Inspect the product in this photo." },
      { ...pngPart, detail: "high" },
    ]);
    expect(readDecisionRequest(OA, F.openaiJson).input).toEqual([
      { type: "text", text: "Evaluate the ticket using the order evidence." },
      {
        type: "json",
        data: {
          ticket: { body: "Please refund the duplicate charge." },
          order: { charges: [49, 49] },
        },
      },
    ]);
    expect(readDecisionRequest(OA, F.openaiInstructionImages).questions[0]).toEqual({
      type: "boolean",
      name: "candidate_matches_reference",
      instructions: [
        {
          type: "text",
          text: "Is candidate image B a derivative or variant of reference image A, including recompression or resizing?",
        },
        { type: "image", source: { type: "url", url: "https://example.com/candidate.jpg" } },
      ],
    });
  });

  test("predicate reads as boolean, choices as options, and levels as labeled levels", () => {
    expect(readDecisionRequest(OA, F.openaiScore).questions[0]).toEqual({
      type: "score",
      name: "severity",
      instructions: "How severe is this issue?",
      levels: [
        { label: "Cosmetic", description: "Appearance only; no lost functionality." },
        { label: "Workaround available", description: "A task fails, but another way works." },
        { label: "Fully blocked", description: "A task fails with no workaround." },
      ],
    });
  });

  test("answers read by position: name null as no name, probabilities as lists, refusals", () => {
    const form = readDecisionResponse(OA, F.openaiConversationAnswer);
    expect(form).toEqual({
      model: "gpt-6-luna",
      answers: [{ type: "boolean", name: "late", probability: 0.88 }, { type: "refusal" }],
      usage: {
        inputTokens: 2048,
        outputTokens: 0,
        totalTokens: 2048,
        cacheReadTokens: 1024,
        extensions: {
          [OA]: {
            input_tokens_details: { cache_write_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      },
    });
    expect(readDecisionResponse(OA, F.openaiScoreAnswer).answers[0]).toEqual({
      type: "score",
      name: "severity",
      score: 1.1,
      probabilities: [
        { level: 0, label: "Cosmetic", probability: 0.1 },
        { level: 1, label: "Workaround available", probability: 0.7 },
        { level: 2, label: "Fully blocked", probability: 0.2 },
      ],
      extensions: { [OA]: { confidence: 0.55 } },
    });
  });

  test("an answer without a name is written with name: null", () => {
    const written = writeDecisionResponse(OA, answering({ type: "boolean", probability: 0.4 }));
    expect(written.answers).toEqual([{ type: "predicate", name: null, probability: 0.4 }]);
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
    expect(written.usage).toEqual({
      input_tokens: 1,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 1,
    });
  });

  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  test("usage always has the details that OpenAI's reference requires, 0 for a count that nothing gives", () => {
    const usageOf = (usage: DecisionResponse["usage"]) =>
      writeDecisionResponse(OA, { ...answering({ type: "boolean", probability: 0.4 }), usage })
        .usage;
    // The form's cached count, and zeros for the counts that it has no field for.
    expect(usageOf({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 })).toEqual({
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 12,
    });
    // OpenAI's own counts, which its extensions keep, come back in place of the zeros.
    const own = structuredClone(F.openaiConversationAnswer);
    own.usage.input_tokens_details.cache_write_tokens = 256;
    own.usage.output_tokens_details.reasoning_tokens = 64;
    expect(answerTrip(OA, own).usage).toEqual(own.usage);
    // An answer of another vendor, which has none of them, reaches a client that reads
    // usage.input_tokens_details.cached_tokens, as OpenAI's guide does.
    const converted = convertDecisionResponse(OR, OA, F.openrouterRefusal);
    expect(
      (converted.usage as { input_tokens_details: { cached_tokens: number } }).input_tokens_details
        .cached_tokens,
    ).toBe(0);
    expect(converted.usage).toEqual({
      input_tokens: 50,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 50,
    });
  });

  test("a body without a list of questions or answers fails with AI_INVALID", () => {
    expect(
      codeOf(() => readDecisionRequest(OA, { method: "POST", path: "/decisions", body: {} })),
    ).toBe("AI_INVALID");
    expect(codeOf(() => readDecisionResponse(OA, { answers: {} }))).toBe("AI_INVALID");
  });
});

// @doc docs/reference/ai.md#openrouter-decisions
describe("OpenRouter's Decisions API", () => {
  test("the examples of the OpenAPI document and the guides come back as they were", () => {
    for (const fixture of [
      F.openrouterRequest,
      F.openrouterImage,
      F.openrouterMedia,
      F.openrouterAssets,
      F.openrouterBox,
    ]) {
      expect(roundTrip(OR, fixture)).toEqual(structuredClone(fixture));
    }
    for (const fixture of [
      F.openrouterAnswer,
      F.openrouterImageAnswer,
      F.openrouterBoxAnswer,
      F.openrouterRefusal,
    ]) {
      expect(answerTrip(OR, fixture)).toEqual(structuredClone(fixture));
    }
  });

  test("its media parts read as images, audio, video, and files, and its user as userId", () => {
    const form = readDecisionRequest(OR, F.openrouterMedia);
    expect(form.input).toEqual([
      { type: "text", text: "A support call, its screen recording, and the invoice." },
      { type: "audio", source: { type: "data", data: bytes(F.WAV), mediaType: "audio/wav" } },
      {
        type: "audio",
        source: { type: "data", data: bytes(F.WAV), mediaType: "audio/mpeg" },
        // A format that the writer wouldn't give the media type stays.
        extensions: { [OR]: { input_audio: { format: "mpeg" } } },
      },
      { type: "video", source: { type: "data", data: bytes(F.MP4), mediaType: "video/mp4" } },
      {
        type: "file",
        source: { type: "data", data: bytes(F.PDF), mediaType: "application/pdf" },
        extensions: { [OR]: { file: { filename: "invoice.pdf" } } },
      },
      {
        type: "image",
        source: { type: "url", url: "https://example.com/screen.png" },
        detail: "high",
      },
    ]);
    expect(form.userId).toBe("user-42");
    expect(form.extensions).toEqual({
      [OR]: {
        provider: { order: ["google-ai-studio"], allow_fallbacks: false },
        session_id: "session-1234",
        trace: { trace_id: "trace-1" },
      },
    });
  });

  test("assets that whole strings name are written as image_url parts", () => {
    const form = readDecisionRequest(OR, {
      method: "POST",
      path: "/decisions",
      body: {
        model: "cloudflare/clef-flash",
        state: ["Listing title: Red square sticker", "listing-photo"],
        questions: { matches: { type: "noul", instructions: "The photo shows the item." } },
        assets: { "listing-photo": { type: "image", format: "png", data_base64: F.PNG } },
      },
    });
    expect(form.input).toEqual([
      { type: "text", text: "Listing title: Red square sticker" },
      pngPart,
    ]);
    expect(form.extensions).toBeUndefined();
    expect(body(writeDecisionRequest(OR, form)).state).toEqual([
      "Listing title: Red square sticker",
      { type: "image_url", image_url: { url: `data:image/png;base64,${F.PNG}` } },
    ]);
  });

  test("refusals and boxes read as answers, and cached tokens as cacheReadTokens", () => {
    expect(readDecisionResponse(OR, F.openrouterRefusal).answers).toEqual([
      {
        type: "boolean",
        name: "safe_question",
        probability: 0.92,
        extensions: { [OR]: { confidence: 0.92 } },
      },
      { type: "refusal", name: "flagged_question" },
    ]);
    const box = readDecisionResponse(OR, F.openrouterBoxAnswer);
    expect(box.answers[0]).toMatchObject({ type: "box", name: "damage_area" });
    expect(box.usage).toEqual({ inputTokens: 300, outputTokens: 20, cacheReadTokens: 128 });
    expect(readDecisionResponse(OR, F.openrouterAnswer).extensions).toEqual({
      [OR]: {
        id: "gen-dec-1789738314-X5e5eKGQdvR9rblyX250",
        provider: "TypeSafe",
      },
    });
  });

  // @doc docs/reference/ai.md#decisions-what-fails-without-a-fallback
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  test("audio, video, and files fail in instructions and criteria, as OpenRouter's multimodal guide says, and images there are written", () => {
    const audio = {
      type: "audio" as const,
      source: { type: "data" as const, data: bytes(F.WAV), mediaType: "audio/wav" },
    };
    const video = {
      type: "video" as const,
      source: { type: "data" as const, data: bytes(F.MP4), mediaType: "video/mp4" },
    };
    const file = {
      type: "file" as const,
      source: { type: "data" as const, data: bytes(F.PDF), mediaType: "application/pdf" },
    };
    const run = attempt((options) =>
      writeDecisionRequest(
        OR,
        {
          model: "m",
          // state takes them, as before.
          input: [audio, video, file],
          questions: [
            { type: "boolean", name: "b", instructions: [audio], yes: [video], no: [file] },
            { type: "choice", name: "c", options: [{ value: "a", description: [audio] }] },
            { type: "score", name: "s", levels: [{ description: [video] }, { label: "High" }] },
          ],
        },
        options,
      ),
    );
    expect(run.seen).toEqual([
      "item questions[0].instructions[0] fail",
      "item questions[0].yes[0] fail",
      "item questions[0].no[0] fail",
      "item questions[1].options[0].description[0] fail",
      "item questions[2].levels[0].description[0] fail",
    ]);
    // Some of OpenRouter's models read images there.
    const image = { type: "image_url", image_url: { url: `data:image/png;base64,${F.PNG}` } };
    const images = writeDecisionRequest(
      OR,
      asking("x", {
        type: "boolean",
        name: "b",
        instructions: [{ type: "text", text: "Does it match?" }, pngPart],
        yes: [pngPart],
      }),
    );
    expect((body(images).questions as Record<string, unknown>).b).toEqual({
      type: "noul",
      instructions: ["Does it match?", image],
      criteria: { true: [image] },
    });
    // OpenRouter's own request with audio in its instructions doesn't come back.
    const own = attempt((options) =>
      convertDecisionRequest(
        OR,
        OR,
        {
          method: "POST",
          path: "/decisions",
          body: {
            model: "m",
            state: "A call.",
            questions: {
              b: {
                type: "noul",
                instructions: [
                  "Is the caller angry?",
                  { type: "input_audio", input_audio: { data: F.WAV, format: "wav" } },
                ],
              },
            },
          },
        },
        options,
      ),
    );
    expect(failed(own.error)).toEqual(["item questions[0].instructions[1]"]);
  });

  // @doc docs/reference/ai.md#decisions-what-fails-without-a-fallback
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  test("an image's detail that OpenRouter's guide doesn't list, such as OpenAI's original, drops", () => {
    const url = `data:image/png;base64,${F.PNG}`;
    const run = attempt((options) =>
      writeDecisionRequest(
        OR,
        asking([
          { ...pngPart, detail: "original" },
          { ...pngPart, detail: "low" },
        ]),
        options,
      ),
    );
    expect(run.seen).toEqual(["field input[0].detail drop"]);
    expect(body(run.value as AiHttpRequest).state).toEqual([
      { type: "image_url", image_url: { url } },
      { type: "image_url", image_url: { url, detail: "low" } },
    ]);
    // OpenAI's input_image with the detail original.
    const openai: AiHttpRequest = {
      method: "POST",
      path: "/decisions",
      body: {
        model: "gpt-6-luna",
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: url, detail: "original" }],
          },
        ],
        questions: [{ type: "predicate", instructions: "Is the square red?" }],
      },
    };
    const converted = attempt((options) => convertDecisionRequest(OA, OR, openai, options));
    expect(converted.seen).toEqual(["field input[0].detail drop"]);
    expect(body(converted.value as AiHttpRequest).state).toEqual([
      { type: "image_url", image_url: { url } },
    ]);
  });
});

// @doc docs/reference/ai.md#perplexity-decisions
describe("Perplexity's Decisions API", () => {
  test("the examples of the documentation come back as they were", () => {
    for (const fixture of [
      F.perplexityRequest,
      F.perplexityImage,
      F.perplexityNested,
      F.perplexityLocate,
      F.perplexityGrounding,
    ]) {
      expect(roundTrip(PP, fixture)).toEqual(structuredClone(fixture));
    }
    for (const fixture of [
      F.perplexityAnswer,
      F.perplexityLocateAnswer,
      F.perplexityGroundingAnswer,
    ]) {
      expect(answerTrip(PP, fixture)).toEqual(structuredClone(fixture));
    }
  });

  test("a list with image_url parts is its items as parts", () => {
    expect(readDecisionRequest(PP, F.perplexityImage).input).toEqual([
      { type: "text", text: "Which color is the square?" },
      pngPart,
    ]);
  });

  test("a state that is one image part is that part, written back as a list of one", () => {
    const part = { type: "image_url", image_url: { url: `data:image/png;base64,${F.PNG}` } };
    // A noul with instructions, which Perplexity requires without criteria.
    const question = { type: "noul", instructions: "Is the square red?" };
    const form = readDecisionRequest(PP, {
      method: "POST",
      path: "/decisions",
      body: { model: "pplx-decider-latest", state: part, questions: { q: question } },
    });
    expect(form.input).toEqual([pngPart]);
    expect(body(writeDecisionRequest(PP, form)).state).toEqual([part]);
  });

  test("a state with an image nested inside its JSON is kept whole as a vendor item", () => {
    const form = readDecisionRequest(PP, F.perplexityNested);
    expect(form.input).toEqual([
      { type: "vendor", api: PP, value: body(F.perplexityNested).state },
    ]);
  });

  test("locate questions and answers are vendor items, and mode and search results extensions", () => {
    const form = readDecisionRequest(PP, F.perplexityLocate);
    expect(form.questions[0]).toEqual({
      type: "vendor",
      api: PP,
      value: { email: { type: "locate", instructions: "email address" } },
    });
    expect(readDecisionRequest(PP, F.perplexityGrounding).extensions).toEqual({
      [PP]: { mode: "web_grounding" },
    });
    const answer = readDecisionResponse(PP, F.perplexityLocateAnswer);
    expect(answer.answers[0]).toEqual({
      type: "vendor",
      api: PP,
      value: { email: F.perplexityLocateAnswer.answers.email },
    });
    const grounded = readDecisionResponse(PP, F.perplexityGroundingAnswer);
    expect(grounded.extensions?.[PP]?.search_results).toEqual(
      F.perplexityGroundingAnswer.search_results,
    );
    expect(grounded.usage?.extensions?.[PP]).toEqual({
      tool_calls_details: { search_web: { invocation: 1 } },
    });
  });

  test("an image's detail drops, through the fallback", () => {
    const run = attempt((options) =>
      writeDecisionRequest(PP, asking([{ ...pngPart, detail: "high" }]), options),
    );
    expect(run.seen).toEqual(["field input[0].detail drop"]);
    expect(body(run.value as AiHttpRequest).state).toEqual([
      { type: "image_url", image_url: { url: `data:image/png;base64,${F.PNG}` } },
    ]);
  });

  // @doc docs/reference/ai.md#decisions-what-fails-without-a-fallback
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  test("a noul needs instructions, yes, or no, which Perplexity's decisions.md requires of it", () => {
    const write = (question: DecisionQuestion) =>
      attempt((options) => writeDecisionRequest(PP, asking("x", question), options));
    const bare = write({ type: "boolean", name: "b" });
    expect(bare.seen).toEqual(["required questions[0].instructions fail"]);
    expect(failed(bare.error)).toEqual(["required questions[0].instructions"]);
    expect(write({ type: "boolean", name: "b", yes: "Ads." }).error).toBeUndefined();
    expect(write({ type: "boolean", name: "b", no: "Mail." }).error).toBeUndefined();
    expect(write({ type: "boolean", name: "b", instructions: "Spam?" }).error).toBeUndefined();
    // Choices and scores take none, and TypeSafe and OpenRouter take a bare noul.
    expect(
      write({ type: "choice", name: "c", options: [{ value: "a" }, { value: "b" }] }).error,
    ).toBeUndefined();
    for (const api of [TS, OR] as const) {
      expect(
        attempt((options) =>
          writeDecisionRequest(api, asking("x", { type: "boolean", name: "b" }), options),
        ).error,
      ).toBeUndefined();
    }
    // OpenRouter's bare noul, converted for Perplexity, fails, unless the fallback gives it
    // instructions.
    const openrouter: AiHttpRequest = {
      method: "POST",
      path: "/decisions",
      body: { model: "m", state: "Buy now!", questions: { spam: { type: "noul" } } },
    };
    const converted = attempt((options) => convertDecisionRequest(OR, PP, openrouter, options));
    expect(failed(converted.error)).toEqual(["required questions[0].instructions"]);
    const given = convertDecisionRequest(OR, PP, openrouter, {
      fallback: (item) =>
        item.kind === "required" ? { raw: { instructions: "Is it spam?" } } : undefined,
    });
    expect(body(given).questions).toEqual({
      spam: { type: "noul", instructions: "Is it spam?" },
    });
  });
});

// @doc docs/reference/ai.md#perplexity-decisions
// @doc docs/reference/ai.md#cloudflare-clef
// @doc docs/reference/ai.md#decisions-what-fails-without-a-fallback
// @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
describe("the images that Perplexity and Clef take", () => {
  const gif = {
    type: "image" as const,
    source: { type: "data" as const, data: bytes(F.GIF), mediaType: "image/gif" },
  };
  const webp = {
    type: "image" as const,
    source: { type: "data" as const, data: bytes(F.WEBP), mediaType: "image/webp" },
  };

  test("images of PNG, JPEG, and WebP bytes are written, as their documentation lists them", () => {
    expect(body(writeDecisionRequest(PP, asking([pngPart, jpegPart(1), webp]))).state).toEqual([
      { type: "image_url", image_url: { url: `data:image/png;base64,${F.PNG}` } },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${F.jpeg(1)}` } },
      { type: "image_url", image_url: { url: `data:image/webp;base64,${F.WEBP}` } },
    ]);
    expect(body(writeDecisionRequest(CF, asking([pngPart, jpegPart(1), webp]))).images).toEqual([
      `data:image/png;base64,${F.PNG}`,
      `data:image/jpeg;base64,${F.jpeg(1)}`,
      `data:image/webp;base64,${F.WEBP}`,
    ]);
  });

  test("other images fail, such as a GIF that OpenRouter takes", () => {
    for (const api of [PP, CF] as const) {
      const run = attempt((options) => writeDecisionRequest(api, asking([gif]), options));
      expect(run.seen).toEqual(["item input[0] fail"]);
      expect(failed(run.error)).toEqual(["item input[0]"]);
    }
    const openrouter: AiHttpRequest = {
      method: "POST",
      path: "/decisions",
      body: {
        model: "m",
        state: [
          "Which animal is it?",
          { type: "image_url", image_url: { url: `data:image/gif;base64,${F.GIF}` } },
        ],
        questions: { cat: { type: "noul", instructions: "Is it a cat?" } },
      },
    };
    expect(readDecisionRequest(OR, openrouter).input).toEqual([
      { type: "text", text: "Which animal is it?" },
      gif,
    ]);
    for (const api of [PP, CF] as const) {
      const run = attempt((options) => convertDecisionRequest(OR, api, openrouter, options));
      expect(failed(run.error)).toEqual(["item input[1]"]);
    }
  });
});

// @doc docs/reference/ai.md#cloudflare-clef
describe("Cloudflare's Clef", () => {
  test("the model page's example comes back as it was, with the model in the path and the body", () => {
    const form = readDecisionRequest(CF, F.clefRequest);
    expect(form.model).toBe("clef-flash");
    expect(form.extensions).toBeUndefined();
    expect(writeDecisionRequest(CF, form)).toEqual(structuredClone(F.clefRequest));
    expect(roundTrip(CF, F.clefOmni)).toEqual(structuredClone(F.clefOmni));
  });

  test("answers come in Cloudflare's envelope, both ways", () => {
    const form = readDecisionResponse(CF, F.clefAnswer);
    expect(form.model).toBe("clef-flash");
    expect(form.answers.map((answer) => answer.type)).toEqual(["boolean", "choice", "score"]);
    expect(form.extensions).toBeUndefined();
    expect(writeDecisionResponse(CF, form)).toEqual(structuredClone(F.clefAnswer));
  });

  test("a model of the body that differs from the path's stays in the extensions", () => {
    const http = structuredClone(F.clefRequest);
    body(http).model = " clef-flash ";
    const form = readDecisionRequest(CF, http);
    expect(form.model).toBe("clef-flash");
    expect(form.extensions).toEqual({ [CF]: { model: " clef-flash " } });
    expect(writeDecisionRequest(CF, form)).toEqual(http);
  });

  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  test("images are media parts before the rest of input, where Clef's schemas place them, and audio and videos after it", () => {
    const text = "A doorbell camera's clip, its sound, and two stills from it.";
    const jpeg = {
      type: "image" as const,
      source: { type: "data" as const, data: bytes(F.JPEG), mediaType: "image/jpeg" },
    };
    expect(readDecisionRequest(CF, F.clefOmni).input).toEqual([
      pngPart,
      jpeg,
      { type: "text", text },
      { type: "audio", source: { type: "data", data: bytes(F.WAV), mediaType: "audio/wav" } },
      { type: "video", source: { type: "data", data: bytes(F.MP4), mediaType: "video/mp4" } },
    ]);
    // For OpenRouter, whose state holds its media in their places, the images come first.
    expect(body(convertDecisionRequest(CF, OR, F.clefOmni)).state).toEqual([
      { type: "image_url", image_url: { url: `data:image/png;base64,${F.PNG}` } },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${F.JPEG}` } },
      text,
      { type: "input_audio", input_audio: { data: F.WAV, format: "wav" } },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${F.MP4}` } },
    ]);
    // A state without text is the media alone.
    const media = structuredClone(F.clefOmni);
    body(media).state = "";
    expect(readDecisionRequest(CF, media).input).toEqual([
      pngPart,
      jpeg,
      { type: "audio", source: { type: "data", data: bytes(F.WAV), mediaType: "audio/wav" } },
      { type: "video", source: { type: "data", data: bytes(F.MP4), mediaType: "video/mp4" } },
    ]);
  });

  test("media given as content_type and base64 read the same, and are written as data URLs", () => {
    const http = structuredClone(F.clefOmni);
    body(http).images = [{ content_type: "image/png", base64: F.PNG }];
    const form = readDecisionRequest(CF, http);
    expect((form.input as unknown[])[0]).toEqual(pngPart);
    expect(body(writeDecisionRequest(CF, form)).images).toEqual([`data:image/png;base64,${F.PNG}`]);
  });

  test("a writer moves the media of input into the lists, and writes an empty state as ''", () => {
    const written = writeDecisionRequest(CF, {
      model: "clef-omni",
      input: [
        pngPart,
        { type: "text", text: "Who is it?" },
        { type: "audio", source: { type: "data", data: bytes(F.WAV), mediaType: "audio/wav" } },
      ],
      questions: [{ type: "boolean", name: "person", instructions: "Is a person there?" }],
    });
    expect(written.path).toBe("/run/@cf/cloudflare/clef-omni");
    expect(written.body).toEqual({
      model: "clef-omni",
      state: "Who is it?",
      questions: { person: { type: "noul", instructions: "Is a person there?" } },
      images: [`data:image/png;base64,${F.PNG}`],
      audio: [`data:audio/wav;base64,${F.WAV}`],
    });
    const only = writeDecisionRequest(CF, { ...asking([pngPart]), model: "clef-flash" });
    expect(body(only).state).toBe("");
  });

  test("success: false fails readDecisionResponse with AI_INVALID, and readError reads it", () => {
    expect(codeOf(() => readDecisionResponse(CF, F.clefErrors.badRequest.body))).toBe("AI_INVALID");
    expect(readError(CF, F.clefErrors.badRequest.body, 400)).toEqual({
      message: "Bad input: questions is required",
      type: "invalid_request",
      status: 400,
    });
  });
});

// @doc docs/reference/ai.md#confidence
describe("confidence", () => {
  const choice = (probabilities: number[]) =>
    answering({
      type: "choice",
      name: "c",
      choice: "o0",
      probabilities: probabilities.map((probability, index) => ({
        value: `o${index}`,
        probability,
      })),
    });
  const score = (probabilities: number[]) =>
    answering({
      type: "score",
      name: "s",
      score: 1,
      probabilities: probabilities.map((probability, level) => ({
        level,
        label: `L${level}`,
        probability,
      })),
    });
  const confidenceOf = (api: DecisionApi, response: DecisionResponse, name: string): number =>
    (writeDecisionResponse(api, response).answers as Record<string, { confidence: number }>)[name]
      ?.confidence as number;

  test("TypeSafe's formulas give its examples: 0.70 for a choice and 0.55 for a score", () => {
    expect(confidenceOf(TS, choice([0.15, 0.8, 0.05]), "c")).toBeCloseTo(0.7, 10);
    expect(confidenceOf(TS, score([0.1, 0.1, 0.8]), "s")).toBeCloseTo(0.55, 10);
  });

  test("Perplexity's formulas give its examples: 0.9255 for a choice and 0.7839 for a score", () => {
    const sentiment = [0.020649883775315993, 0.9503497962668123, 0.02900031995787183];
    const severity = [0.008423954913615923, 0.199283458194343, 0.7922925868920411];
    expect(confidenceOf(PP, choice(sentiment), "c")).toBeCloseTo(0.9255246944002182, 12);
    expect(confidenceOf(PP, score(severity), "s")).toBeCloseTo(0.7838686319784252, 12);
    // TypeSafe's score formula measures from the middle level, and gives another value.
    expect(confidenceOf(TS, score(severity), "s")).toBeCloseTo(0.676, 3);
  });

  test("a single entry gives 1, and ties take the lowest index", () => {
    expect(confidenceOf(TS, choice([1]), "c")).toBe(1);
    expect(confidenceOf(PP, score([1]), "s")).toBe(1);
    // Levels 0 and 1 tie, and m is 0: Perplexity's D is then 1, and the spread 0.8, where m = 1
    // would give 0.1; TypeSafe's spread passes its D, where m = 1 would give 0.1.
    expect(confidenceOf(PP, score([0.4, 0.4, 0.2]), "s")).toBeCloseTo(0.2, 12);
    expect(confidenceOf(TS, score([0.4, 0.4, 0.2]), "s")).toBe(0);
    expect(confidenceOf(TS, choice([0.4, 0.4, 0.2]), "c")).toBeCloseTo(0.1, 12);
  });

  test("the API's own value wins, and another API's isn't passed on", () => {
    const own = choice([0.15, 0.8, 0.05]);
    const first = own.answers[0] as { extensions?: unknown };
    first.extensions = { [TS]: { confidence: 0.42 } };
    expect(confidenceOf(TS, own, "c")).toBe(0.42);
    // Perplexity computes its own from the probabilities, and TypeSafe's drops.
    const run = attempt((options) => writeDecisionResponse(PP, own, options));
    expect(run.seen).toEqual([`extension answers[0].extensions["${TS}"].confidence drop`]);
    expect(
      ((run.value?.answers ?? {}) as Record<string, { confidence: number }>).c?.confidence,
    ).toBeCloseTo(0.7, 10);
  });

  test("OpenAI and Clef document no formula: without their own value, confidence is required", () => {
    for (const api of [OA, CF] as const) {
      const run = attempt((options) => writeDecisionResponse(api, choice([0.2, 0.8]), options));
      expect(run.seen).toEqual(["required answers[0].confidence fail"]);
      expect(failed(run.error)).toEqual(["required answers[0].confidence"]);
    }
  });

  test("without probabilities, or with levels that aren't 0 to n − 1, confidence is required", () => {
    const run = attempt((options) =>
      writeDecisionResponse(TS, answering({ type: "choice", name: "c", choice: "a" }), options),
    );
    expect(run.seen).toEqual([
      "required answers[0].probabilities fail",
      "required answers[0].confidence fail",
    ]);
    const gapped = answering({
      type: "score",
      name: "s",
      score: 1,
      probabilities: [
        { level: 0, label: "a", probability: 0.5 },
        { level: 2, label: "c", probability: 0.5 },
      ],
    });
    const second = attempt((options) => writeDecisionResponse(PP, gapped, options));
    expect(second.seen).toEqual(["required answers[0].confidence fail"]);
  });

  test("OpenRouter's confidence is optional: its own value, or none", () => {
    expect(writeDecisionResponse(OR, choice([0.2, 0.8])).answers).toEqual({
      c: {
        type: "choice",
        choice: "o0",
        probabilities: { o0: 0.2, o1: 0.8 },
      },
    });
  });
});

// @doc docs/reference/ai.md#answers-and-questions
describe("answers and questions", () => {
  const questions: DecisionQuestion[] = [
    { type: "boolean", name: "late", instructions: "Late?" },
    { type: "boolean", instructions: "Damaged?" },
  ];

  test("readers keep the answers in the order of the body, with their names", () => {
    const form = readDecisionResponse(PP, F.perplexityAnswer);
    expect(form.answers.map((answer) => (answer as { name?: string }).name)).toEqual([
      "defect",
      "sentiment",
      "severity",
    ]);
  });

  test("with the questions, a writer orders by names, and by positions for questions without one", () => {
    const asked: DecisionQuestion[] = [
      { type: "boolean", name: "late", instructions: "Late?" },
      { type: "score", instructions: "How bad?", levels: [{ label: "Fine" }, { label: "Bad" }] },
      { type: "boolean", name: "damaged", instructions: "Damaged?" },
    ];
    const half = [
      { level: 0, probability: 0.5 },
      { level: 1, probability: 0.5 },
    ];
    // The named answers come in another order; the unnamed one is in its question's place.
    const response: DecisionResponse = {
      model: "m",
      answers: [
        { type: "boolean", name: "damaged", probability: 0.1 },
        { type: "score", score: 0.5, probabilities: half },
        { type: "boolean", name: "late", probability: 0.9 },
      ],
      usage: { inputTokens: 1, outputTokens: 0 },
    };
    const written = attempt(
      (options) => writeDecisionResponse(OA, response, { ...options, questions: asked }),
      (item) => (item.path.endsWith("confidence") ? { raw: { confidence: 0.5 } } : undefined),
    );
    expect(written.value?.answers).toEqual([
      { type: "predicate", name: "late", probability: 0.9 },
      {
        type: "score",
        name: null,
        score: 0.5,
        probabilities: [
          // The labels come from the question's levels.
          { value: 0, label: "Fine", probability: 0.5 },
          { value: 1, label: "Bad", probability: 0.5 },
        ],
        confidence: 0.5,
      },
      { type: "predicate", name: "damaged", probability: 0.1 },
    ]);
    // For System One, the names are the questions', with q2 for the unnamed one.
    const systemOne = writeDecisionResponse(TS, response, { questions: asked });
    expect(Object.keys(systemOne.answers as object)).toEqual(["late", "q2", "damaged"]);
    expect((systemOne.answers as Record<string, unknown>).q2).toEqual({
      type: "score",
      score: 0.5,
      legend: { "0": "Fine", "1": "Bad" },
      probabilities: { "0": 0.5, "1": 0.5 },
      confidence: 0,
    });
  });

  test("with the questions, a question without an answer fails as a required item", () => {
    const response = answering({ type: "boolean", name: "late", probability: 0.9 });
    for (const api of [OA, TS] as const) {
      const run = attempt((options) =>
        writeDecisionResponse(api, response, { ...options, questions: questions.slice(0, 2) }),
      );
      expect(run.seen).toEqual(["required answers[1] fail"]);
      expect(failed(run.error)).toEqual(["required answers[1]"]);
    }
  });

  test("a response without its middle answer, written for OpenAI with the questions, fails", () => {
    const response: DecisionResponse = {
      model: "m",
      answers: [
        { type: "boolean", name: "a", probability: 0.1 },
        { type: "boolean", name: "c", probability: 0.3 },
      ],
      usage: { inputTokens: 1, outputTokens: 0 },
    };
    const asked: DecisionQuestion[] = ["a", "b", "c"].map((name) => ({ type: "boolean", name }));
    const run = attempt((options) =>
      writeDecisionResponse(OA, response, { ...options, questions: asked }),
    );
    expect(failed(run.error)).toEqual(["required answers[1]"]);
    // Without the questions, the writer keeps the form's order, and doesn't know of the gap.
    expect(writeDecisionResponse(OA, response).answers).toEqual([
      { type: "predicate", name: "a", probability: 0.1 },
      { type: "predicate", name: "c", probability: 0.3 },
    ]);
  });

  test("without the questions, OpenAI's writer fails when the fallback leaves an answer out", () => {
    const response: DecisionResponse = {
      model: "m",
      answers: [
        { type: "boolean", name: "a", probability: 0.1 },
        { type: "box", name: "b", box: { top: 0, bottom: 1, left: 0, right: 1 } },
        { type: "boolean", name: "c", probability: 0.3 },
      ],
      usage: { inputTokens: 1, outputTokens: 0 },
    };
    const run = attempt(
      (options) => writeDecisionResponse(OA, response, options),
      () => "drop",
    );
    expect(run.seen).toEqual(["item answers[1] fail"]);
    expect(failed(run.error)).toEqual(["item answers[1]"]);
    // System One's answers are keyed, so leaving one out moves no other.
    const keyed = attempt(
      (options) => writeDecisionResponse(PP, response, options),
      () => "drop",
    );
    expect(keyed.error).toBeUndefined();
    expect(Object.keys(keyed.value?.answers as object)).toEqual(["a", "c"]);
  });

  test("an answer to none of the questions fails unless the fallback leaves it out", () => {
    const response: DecisionResponse = {
      model: "m",
      answers: [
        { type: "boolean", name: "late", probability: 0.9 },
        { type: "boolean", name: "other", probability: 0.2 },
      ],
      usage: { inputTokens: 1, outputTokens: 0 },
    };
    const run = attempt((options) =>
      writeDecisionResponse(TS, response, { ...options, questions: questions.slice(0, 1) }),
    );
    expect(failed(run.error)).toEqual(["item answers[1]"]);
  });

  test("a response converted from System One carries the names of its map", () => {
    const form = readDecisionResponse(TS, {
      model: "jev-latest",
      answers: { q1: { type: "noul", noul: 0.3 }, q2: { type: "noul", noul: 0.6 } },
      usage: { input_tokens: 1, output_tokens: 0 },
    });
    expect(writeDecisionResponse(OA, form).answers).toEqual([
      { type: "predicate", name: "q1", probability: 0.3 },
      { type: "predicate", name: "q2", probability: 0.6 },
    ]);
    const unnamed: DecisionQuestion[] = [{ type: "boolean" }, { type: "boolean" }];
    expect(writeDecisionResponse(OA, form, { questions: unnamed }).answers).toEqual([
      { type: "predicate", name: null, probability: 0.3 },
      { type: "predicate", name: null, probability: 0.6 },
    ]);
  });

  test("questions without a name match the names that System One's map gave them, in any order", () => {
    const reversed = readDecisionResponse(TS, {
      model: "jev-latest",
      answers: { q2: { type: "noul", noul: 0.2 }, q1: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 1, output_tokens: 0 },
    });
    const unnamed: DecisionQuestion[] = [
      { type: "boolean", instructions: "First?" },
      { type: "boolean", instructions: "Second?" },
    ];
    expect(writeDecisionResponse(OA, reversed, { questions: unnamed }).answers).toEqual([
      { type: "predicate", name: null, probability: 0.9 },
      { type: "predicate", name: null, probability: 0.2 },
    ]);
  });

  test("names that repeat, a generated one included, fail", () => {
    const run = attempt((options) =>
      writeDecisionRequest(
        TS,
        {
          model: "m",
          input: "x",
          questions: [{ type: "boolean", name: "q2" }, { type: "boolean" }],
        },
        options,
      ),
    );
    expect(run.seen).toEqual(["item questions[1] fail"]);
    const renamed = writeDecisionRequest(
      TS,
      { model: "m", input: "x", questions: [{ type: "boolean", name: "q2" }, { type: "boolean" }] },
      { fallback: (item) => ({ replace: { ...(item.value as object), name: "other" } }) },
    );
    expect(Object.keys(body(renamed).questions as object)).toEqual(["q2", "other"]);
    const answers = attempt((options) =>
      writeDecisionResponse(
        TS,
        {
          model: "m",
          answers: [
            { type: "boolean", name: "a", probability: 0.1 },
            { type: "boolean", name: "a", probability: 0.2 },
          ],
          usage: { inputTokens: 1, outputTokens: 0 },
        },
        options,
      ),
    );
    expect(answers.seen).toEqual(["item answers[1] fail"]);
  });
});

// @doc docs/reference/ai.md#system-one
// @doc docs/reference/ai.md#openai-decisions
describe("conversions between System One and OpenAI", () => {
  test("JSON evidence: an object state is input_json in a user message, and back", () => {
    const toOpenAi = convertDecisionRequest(PP, OA, F.perplexityRequest);
    expect(body(toOpenAi).input).toEqual([
      { role: "user", content: [{ type: "input_json", data: body(F.perplexityRequest).state }] },
    ]);
    expect(body(toOpenAi).questions).toEqual([
      {
        type: "predicate",
        name: "defect",
        instructions: "Does the review report a product defect?",
      },
      {
        type: "choice",
        name: "sentiment",
        instructions: "What is the overall sentiment of the review?",
        choices: [
          { value: "positive", description: "Mostly satisfied" },
          { value: "mixed", description: "Praise and complaints in one review" },
          { value: "negative", description: "Mostly dissatisfied" },
        ],
      },
      {
        type: "score",
        name: "severity",
        instructions: "How severe is the reported problem?",
        levels: [{ label: "Cosmetic" }, { label: "Inconvenient" }, { label: "Product unusable" }],
      },
    ]);
    const fromOpenAi = convertDecisionRequest(OA, TS, F.openaiJson);
    expect(body(fromOpenAi).state).toEqual([
      "Evaluate the ticket using the order evidence.",
      { ticket: { body: "Please refund the duplicate charge." }, order: { charges: [49, 49] } },
    ]);
  });

  test("images: TypeSafe's assets are OpenAI's input_image, and OpenAI's images TypeSafe's assets", () => {
    const toOpenAi = convertDecisionRequest(TS, OA, F.typesafeBox, {
      fallback: (item) =>
        item.path === "questions[0]"
          ? {
              replace: {
                type: "boolean",
                name: "red_rectangle",
                instructions: "Is there a red rectangle?",
              },
            }
          : undefined,
    });
    expect(body(toOpenAi).input).toEqual([
      {
        role: "user",
        content: [{ type: "input_image", image_url: `data:image/png;base64,${F.PNG}` }],
      },
    ]);
    const fromOpenAi = convertDecisionRequest(OA, TS, F.openaiImage, {
      fallback: (item) => (item.path === "input[1].detail" ? "drop" : undefined),
    });
    const state = body(fromOpenAi).state as [string, string];
    expect(state[0]).toBe("Inspect the product in this photo.");
    expect(state[1]).toMatch(KEY);
    expect(body(fromOpenAi).assets).toEqual({
      [state[1]]: { type: "image", format: "png", data_base64: F.PNG },
    });
    expect(fromOpenAi.headers).toEqual({ "typesafe-danger-zone-images": "true" });
  });

  test("unnamed questions get q1, q2, and so on", () => {
    const written = convertDecisionRequest(OA, PP, {
      method: "POST",
      path: "/decisions",
      body: {
        model: "gpt-6-luna",
        input: "x",
        questions: [
          { type: "predicate", instructions: "A?" },
          { type: "predicate", instructions: "B?" },
        ],
      },
    });
    expect(body(written).questions).toEqual({
      q1: { type: "noul", instructions: "A?" },
      q2: { type: "noul", instructions: "B?" },
    });
  });

  test("refusals: OpenRouter's reach OpenAI, and fail for TypeSafe", () => {
    const toOpenAi = convertDecisionResponse(OR, OA, F.openrouterRefusal);
    expect(toOpenAi.answers).toEqual([
      { type: "predicate", name: "safe_question", probability: 0.92 },
      { type: "refusal", name: "flagged_question" },
    ]);
    const run = attempt((options) =>
      convertDecisionResponse(OA, TS, F.openaiConversationAnswer, options),
    );
    expect(failed(run.error)).toEqual(["item answers[1]"]);
  });

  test("responses, with and without the questions", () => {
    // OpenAI to TypeSafe: TypeSafe computes its confidence, and OpenAI's drops.
    const toTypeSafe = convertDecisionResponse(OA, TS, F.openaiScoreAnswer);
    expect(toTypeSafe).toEqual({
      model: "gpt-6-luna",
      answers: {
        severity: {
          type: "score",
          score: 1.1,
          legend: { "0": "Cosmetic", "1": "Workaround available", "2": "Fully blocked" },
          probabilities: { "0": 0.1, "1": 0.7, "2": 0.2 },
          confidence: expect.closeTo(0.55, 10),
        },
      },
      usage: { input_tokens: 42, output_tokens: 0 },
    });
    // TypeSafe to OpenAI: OpenAI's confidence is required, which the fallback gives.
    const confidence: Fallback = (item) =>
      item.path.endsWith(".confidence") ? { raw: { confidence: 0.7 } } : undefined;
    const without = convertDecisionResponse(TS, OA, F.typesafeChoiceAnswer, {
      fallback: confidence,
    });
    expect(without.answers).toEqual([
      {
        type: "choice",
        name: "tone",
        choice: "calm",
        probabilities: [
          { value: "angry", probability: 0.15 },
          { value: "calm", probability: 0.8 },
          { value: "excited", probability: 0.05 },
        ],
        confidence: 0.7,
      },
    ]);
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
    expect(without.usage).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 12,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 132,
    });
    const asked = readDecisionRequest(OA, {
      method: "POST",
      path: "/decisions",
      body: {
        model: "gpt-6-luna",
        input: "x",
        questions: [{ type: "choice", instructions: "Tone?", choices: [{ value: "calm" }] }],
      },
    }).questions;
    const named = convertDecisionResponse(
      TS,
      OA,
      { ...F.typesafeChoiceAnswer, answers: { q1: F.typesafeChoiceAnswer.answers.tone } },
      { fallback: confidence, questions: asked },
    );
    expect((named.answers as { name: unknown }[])[0]?.name).toBeNull();
  });
});

// @doc docs/reference/ai.md#decisions-what-fails-without-a-fallback
describe("what fails without a fallback", () => {
  const question = (api: DecisionApi, q: DecisionQuestion | VendorItem) =>
    attempt((options) => writeDecisionRequest(api, asking("x", q as DecisionQuestion), options));

  test("yes and no fail for OpenAI, and a fallback may fold them into the instructions", () => {
    const run = question(OA, {
      type: "boolean",
      name: "q",
      instructions: "Spam?",
      yes: "Ads.",
      no: "Mail.",
    });
    expect(run.seen).toEqual(["field questions[0].yes fail", "field questions[0].no fail"]);
    const folded = writeDecisionRequest(
      OA,
      asking("x", { type: "boolean", name: "q", instructions: "Spam?", yes: "Ads.", no: "Mail." }),
      {
        fallback: (item) =>
          item.path === "questions[0].yes"
            ? { raw: { instructions: "Spam? Yes means: Ads. No means: Mail." } }
            : "drop",
      },
    );
    expect(body(folded).questions).toEqual([
      { type: "predicate", name: "q", instructions: "Spam? Yes means: Ads. No means: Mail." },
    ]);
  });

  test("box fails for OpenAI, Perplexity, and Clef", () => {
    for (const api of [OA, PP, CF] as const) {
      const run = question(api, { type: "box", name: "b", instructions: "Where?" });
      expect(run.seen).toEqual(["item questions[0] fail"]);
      expect(failed(run.error)).toEqual(["item questions[0]"]);
    }
  });

  test("vendor questions of another API, such as locate, and questions of unknown types fail", () => {
    const locate = readDecisionRequest(PP, F.perplexityLocate).questions[0] as VendorItem;
    for (const api of [OA, TS] as const) {
      expect(question(api, locate).seen).toEqual(["item questions[0] fail"]);
    }
    expect(question(TS, { type: "ranking", items: [] } as never).seen).toEqual([
      "item questions[0] fail",
    ]);
  });

  test("boolean option values fail for the System One family", () => {
    const run = question(TS, {
      type: "choice",
      name: "c",
      options: [{ value: true }, { value: "no" }],
    });
    expect(run.seen).toEqual(["item questions[0].options[0] fail"]);
    const replaced = writeDecisionRequest(
      PP,
      asking("x", { type: "choice", name: "c", options: [{ value: true }, { value: false }] }),
      {
        fallback: (item) => ({
          replace: { value: String((item.value as { value: boolean }).value) },
        }),
      },
    );
    expect((body(replaced).questions as Record<string, unknown>).c).toEqual({
      type: "choice",
      criteria: { true: null, false: null },
    });
  });

  test("a level with both a label and a description, or neither, fails for the System One family", () => {
    const run = question(PP, {
      type: "score",
      name: "s",
      levels: [{ label: "Low", description: "Minor." }, {}, { label: "High" }],
    });
    expect(run.seen).toEqual([
      "item questions[0].levels[0] fail",
      "item questions[0].levels[1] fail",
    ]);
    const folded = writeDecisionRequest(
      TS,
      asking("x", { type: "score", name: "s", levels: [{ label: "Low", description: "Minor." }] }),
      {
        fallback: (item) => {
          const level = item.value as { label: string; description: string };
          return { raw: `${level.label}: ${level.description}` };
        },
      },
    );
    expect((body(folded).questions as Record<string, unknown>).s).toEqual({
      type: "score",
      criteria: ["Low: Minor."],
    });
  });

  test("content that the API can't hold fails", () => {
    const audio = {
      type: "audio" as const,
      source: { type: "data" as const, data: bytes(F.WAV), mediaType: "audio/wav" },
    };
    const video = {
      type: "video" as const,
      source: { type: "data" as const, data: bytes(F.MP4), mediaType: "video/mp4" },
    };
    const file = {
      type: "file" as const,
      source: { type: "data" as const, data: bytes(F.PDF), mediaType: "application/pdf" },
    };
    // Audio, video, and files for OpenAI, TypeSafe, and Perplexity.
    for (const api of [OA, TS, PP] as const) {
      const run = attempt((options) =>
        writeDecisionRequest(api, asking([audio, video, file]), options),
      );
      expect(run.seen).toEqual(["item input[0] fail", "item input[1] fail", "item input[2] fail"]);
    }
    // Files for Clef.
    expect(attempt((options) => writeDecisionRequest(CF, asking([file]), options)).seen).toEqual([
      "item input[0] fail",
    ]);
    // Media other than PNG and JPEG bytes for TypeSafe.
    const webp = {
      type: "image" as const,
      source: { type: "data" as const, data: bytes(F.WEBP), mediaType: "image/webp" },
    };
    expect(attempt((options) => writeDecisionRequest(TS, asking([webp]), options)).seen).toEqual([
      "item input[0] fail",
    ]);
    // URLs for TypeSafe, Perplexity, and Clef, which take bytes.
    const url = {
      type: "image" as const,
      source: { type: "url" as const, url: "https://example.com/a.png" },
    };
    for (const api of [TS, PP, CF] as const) {
      expect(attempt((options) => writeDecisionRequest(api, asking([url]), options)).seen).toEqual([
        "item input[0] fail",
      ]);
    }
    // Files that only a vendor stores.
    const stored = {
      type: "image" as const,
      source: { type: "file" as const, id: "file-1", vendor: "openai" },
    };
    for (const api of [OA, OR] as const) {
      expect(
        attempt((options) => writeDecisionRequest(api, asking([stored]), options)).seen,
      ).toEqual(["item input[0] fail"]);
    }
    // For OpenAI, JSON that isn't an object or a list of objects, and descriptions that aren't text.
    expect(
      attempt((options) =>
        writeDecisionRequest(OA, asking([{ type: "json", data: ["a", "b"] }]), options),
      ).seen,
    ).toEqual(["item input[0] fail"]);
    const described = attempt((options) =>
      writeDecisionRequest(
        OA,
        asking("x", {
          type: "choice",
          name: "c",
          instructions: "Which?",
          options: [{ value: "a", description: [{ type: "json", data: { pictures: 2 } }] }],
        }),
        options,
      ),
    );
    expect(described.seen).toEqual(["field questions[0].options[0].description fail"]);
  });

  test("vendor items of another API in content fail: a developer message, or media nested in JSON", () => {
    const developer = readDecisionRequest(OA, F.openaiConversation).input;
    const run = attempt((options) => writeDecisionRequest(TS, asking(developer), options));
    expect(run.seen).toEqual([
      "item input[0] fail",
      `extension input[2].extensions["${OA}"].prompt_cache_breakpoint drop`,
      "item input[3] fail",
      "item input[4] fail",
      "item input[5] fail",
    ]);
    // An image nested in Perplexity's JSON state, written for OpenAI.
    const nested = attempt((options) =>
      convertDecisionRequest(PP, OA, F.perplexityNested, options),
    );
    expect(nested.seen).toEqual(["item input[0] fail"]);
    expect(nested.items[0]?.value).toEqual({
      type: "vendor",
      api: PP,
      value: body(F.perplexityNested).state,
    });
    expect(failed(nested.error)).toEqual(["item input[0]"]);
  });

  test("parts of types that a writer doesn't know fail for every API", () => {
    const later = { type: "hologram", frames: 3 } as never;
    for (const api of [TS, OA, OR, PP, CF] as const) {
      const run = attempt((options) =>
        writeDecisionRequest(api, asking([{ type: "text", text: "a" }, later]), options),
      );
      expect(run.seen).toEqual(["item input[1] fail"]);
    }
  });

  test("TypeSafe's and OpenRouter's assets, and Perplexity's mode, fail for other APIs", () => {
    const assets = attempt((options) =>
      convertDecisionRequest(TS, OA, F.typesafePictures, options),
    );
    expect(assets.seen).toContain(`extension extensions["${TS}"].assets fail`);
    const routed = attempt((options) =>
      convertDecisionRequest(OR, TS, F.openrouterAssets, options),
    );
    expect(routed.seen).toContain(`extension extensions["${OR}"].assets fail`);
    const mode = attempt((options) =>
      convertDecisionRequest(PP, OR, F.perplexityGrounding, options),
    );
    expect(mode.seen).toEqual([`extension extensions["${PP}"].mode fail`]);
  });

  test("fields that an API requires fail when the form lacks them", () => {
    const bare = attempt((options) => writeDecisionRequest(TS, { questions: [] }, options));
    expect(bare.seen).toEqual(["required model fail", "required input fail"]);
    // Instructions for OpenAI, Clef, and OpenRouter's box; a label of each level for OpenAI.
    expect(
      question(OA, { type: "score", name: "s", levels: [{ description: "Low" }] }).seen,
    ).toEqual([
      "required questions[0].instructions fail",
      "required questions[0].levels[0].label fail",
    ]);
    expect(question(CF, { type: "boolean", name: "b" }).seen).toEqual([
      "required questions[0].instructions fail",
    ]);
    expect(question(OR, { type: "box", name: "b" }).seen).toEqual([
      "required questions[0].instructions fail",
    ]);
    expect(question(OR, { type: "boolean", name: "b" }).error).toBeUndefined();
  });

  test("OpenAI's instructions without a part, or whose parts the fallback dropped, fail as required", () => {
    expect(question(OA, { type: "boolean", name: "q", instructions: [] }).seen).toEqual([
      "required questions[0].instructions fail",
    ]);
    const audio = {
      type: "audio" as const,
      source: { type: "data" as const, data: bytes(F.WAV), mediaType: "audio/wav" },
    };
    const dropped = attempt(
      (options) =>
        writeDecisionRequest(
          OA,
          asking("x", { type: "boolean", name: "q", instructions: [audio] }),
          options,
        ),
      (item) => (item.kind === "required" ? undefined : "drop"),
    );
    expect(dropped.seen).toEqual([
      "item questions[0].instructions[0] fail",
      "required questions[0].instructions fail",
    ]);
    expect(dropped.error?.code).toBe("AI_UNMAPPED");
  });

  test("responses fail on refusals and boxes where the API has none, and boolean choices for System One", () => {
    const box = { type: "box" as const, name: "b", box: { top: 0, bottom: 1, left: 0, right: 1 } };
    for (const api of [TS, PP, CF] as const) {
      const run = attempt((options) =>
        writeDecisionResponse(api, answering({ type: "refusal", name: "r" }), options),
      );
      expect(run.seen).toEqual(["item answers[0] fail"]);
    }
    for (const api of [OA, PP, CF] as const) {
      expect(
        attempt((options) => writeDecisionResponse(api, answering(box), options)).seen,
      ).toEqual(["item answers[0] fail"]);
    }
    const yes = {
      type: "choice" as const,
      name: "c",
      choice: true,
      probabilities: [{ value: true, probability: 1 }],
    };
    for (const api of [TS, OR, PP, CF] as const) {
      expect(
        attempt((options) => writeDecisionResponse(api, answering(yes), options)).seen,
      ).toEqual(["item answers[0] fail"]);
    }
  });

  test("responses fail on vendor answers of another API, and on what an API requires", () => {
    const locate = readDecisionResponse(PP, F.perplexityLocateAnswer).answers[0] as VendorItem;
    expect(
      attempt((options) => writeDecisionResponse(OA, answering(locate), options)).seen,
    ).toEqual(["item answers[0] fail"]);
    const empty = attempt((options) => writeDecisionResponse(TS, { answers: [] }, options));
    expect(empty.seen).toEqual(["required model fail", "required usage fail"]);
    const unlabeled = attempt((options) =>
      writeDecisionResponse(
        TS,
        answering({
          type: "score",
          name: "s",
          score: 0,
          probabilities: [{ level: 0, probability: 1 }],
        }),
        options,
      ),
    );
    expect(unlabeled.seen).toEqual(["required answers[0].probabilities[0].label fail"]);
    const openai = attempt((options) =>
      writeDecisionResponse(
        OA,
        answering({
          type: "score",
          name: "s",
          score: 0,
          probabilities: [{ level: 0, probability: 1 }],
        }),
        options,
      ),
    );
    expect(openai.seen).toEqual([
      "required answers[0].probabilities[0].label fail",
      "required answers[0].confidence fail",
    ]);
  });

  test("userId, an image's detail, usage details, routing fields, and other extensions drop", () => {
    const request = readDecisionRequest(OR, F.openrouterMedia);
    const run = attempt((options) =>
      writeDecisionRequest(OA, { ...request, input: [{ ...pngPart, detail: "low" }] }, options),
    );
    expect(run.error).toBeUndefined();
    expect(run.seen).toEqual([
      `extension extensions["${OR}"].provider drop`,
      `extension extensions["${OR}"].session_id drop`,
      `extension extensions["${OR}"].trace drop`,
    ]);
    const typesafe = attempt((options) =>
      writeDecisionRequest(
        TS,
        { ...asking([{ ...pngPart, detail: "low" }]), userId: "u" },
        options,
      ),
    );
    expect(typesafe.seen).toEqual(["field input[0].detail drop", "field userId drop"]);
    const usage = attempt(
      (options) =>
        writeDecisionResponse(TS, readDecisionResponse(OA, F.openaiConversationAnswer), options),
      (item) => (item.path === "answers[1]" ? "drop" : undefined),
    );
    expect(usage.seen).toEqual([
      "item answers[1] fail",
      "field usage.totalTokens drop",
      "field usage.cacheReadTokens drop",
      `extension usage.extensions["${OA}"].input_tokens_details drop`,
      `extension usage.extensions["${OA}"].output_tokens_details drop`,
    ]);
  });

  test("a replacement that doesn't fit the form fails with AI_INVALID", () => {
    expect(
      codeOf(() =>
        writeDecisionRequest(OA, asking("x", { type: "box", name: "b" }), {
          fallback: () => ({ replace: { type: "boolean", name: 5 } }),
        }),
      ),
    ).toBe("AI_INVALID");
    expect(codeOf(() => writeDecisionRequest(TS, { questions: "no" } as never))).toBe("AI_INVALID");
    expect(
      codeOf(() =>
        writeDecisionResponse(TS, answering({ type: "boolean", probability: 1 }), {
          questions: [{ type: "boolean", name: 1 }] as never,
        }),
      ),
    ).toBe("AI_INVALID");
  });
});

// @doc docs/reference/ai.md#errors-of-the-decision-apis
describe("errors of the decision APIs", () => {
  const cases: [DecisionApi, { status: number; body: unknown }][] = [
    [TS, F.typesafeErrors.validation],
    [TS, F.typesafeErrors.rule],
    [TS, F.typesafeErrors.overloaded],
    [OA, F.openaiError],
    [OR, F.openrouterErrors.badRequest],
    [OR, F.openrouterErrors.badGateway],
    [OR, F.openrouterErrors.timeout],
    [OR, F.openrouterErrors.overloaded],
    [PP, F.perplexityErrors.badRequest],
    [PP, F.perplexityErrors.unauthorized],
    [PP, F.perplexityErrors.tooLarge],
    [PP, F.perplexityErrors.tooMany],
    [CF, F.clefErrors.badRequest],
    [CF, F.clefErrors.coded],
  ];

  test("each API's error bodies come back as they were, with their statuses", () => {
    for (const [api, error] of cases) {
      expect(writeError(api, readError(api, error.body, error.status))).toEqual(
        structuredClone(error) as never,
      );
    }
  });

  test("errors read into the error form, with types from statuses and vendors' types", () => {
    expect(readError(TS, F.typesafeErrors.validation.body, 422)).toEqual({
      message: "body.state: Field required",
      type: "invalid_request",
      status: 422,
      extensions: { [TS]: { detail: F.typesafeErrors.validation.body.detail } },
    });
    expect(readError(OR, F.openrouterErrors.timeout.body)).toEqual({
      message: "Request timed out. Please try again later.",
      type: "timeout",
      status: 524,
    });
    expect(readError(PP, F.perplexityErrors.unauthorized.body)).toEqual({
      message:
        "Invalid API key provided. You can find your API key at https://console.perplexity.ai.",
      type: "authentication",
      extensions: { [PP]: { error: { code: 401 } } },
    });
    expect(readError(CF, F.clefErrors.coded.body, 404)).toEqual({
      message: "Invalid model ID",
      type: "not_found",
      code: "3042",
      status: 404,
    });
    expect(readError(OA, F.openaiError.body, 400)).toMatchObject({
      type: "invalid_request",
      param: "questions",
    });
  });

  test("an error from another API is written with the status each API gives its type", () => {
    const overloaded = { message: "Busy", type: "overloaded" as const, status: 529 };
    expect(writeError(TS, overloaded)).toEqual({ status: 529, body: { detail: "Busy" } });
    expect(writeError(OR, overloaded)).toEqual({
      status: 529,
      body: { error: { code: 529, message: "Busy" } },
    });
    expect(writeError(PP, overloaded)).toEqual({
      status: 503,
      body: { error: { message: "Busy", type: "service_unavailable" } },
    });
    expect(writeError(CF, { message: "Slow", type: "timeout" })).toEqual({
      status: 408,
      body: { errors: [{ message: "Slow" }], success: false, result: {} },
    });
    expect(writeError(OA, overloaded).status).toBe(503);
  });
});

// @doc docs/guides/ai.md#decisions
test("the guide's example answers an OpenAI client from TypeSafe, its fallback passing TypeSafe's confidence on", () => {
  const openai = F.openaiChoice;
  const systemOne = convertDecisionRequest("openai.decisions", "typesafe.systemone", openai);
  expect(Object.keys((systemOne.body as { questions: object }).questions)).toEqual(["department"]);
  const body = {
    model: "jev-1.14.0",
    answers: {
      department: {
        type: "choice",
        choice: "billing",
        confidence: 0.93,
        probabilities: { billing: 0.95, technical: 0.02, shipping: 0.01, other: 0.02 },
      },
    },
    usage: { input_tokens: 120, output_tokens: 12 },
  };
  const questions = readDecisionRequest("openai.decisions", openai).questions;
  const form = readDecisionResponse("typesafe.systemone", body);
  expect(codeOf(() => writeDecisionResponse("openai.decisions", form, { questions }))).toBe(
    "AI_UNMAPPED",
  );
  const answer = writeDecisionResponse("openai.decisions", form, {
    questions,
    fallback: (item) => {
      const index = /^answers\[(\d+)\]\.confidence$/.exec(item.path)?.[1];
      const own = index === undefined ? undefined : form.answers[Number(index)];
      const extensions = own !== undefined && "extensions" in own ? own.extensions : undefined;
      const confidence = (extensions?.["typesafe.systemone"] as { confidence?: number } | undefined)
        ?.confidence;
      return confidence === undefined ? undefined : { raw: { confidence } };
    },
  });
  expect((answer as { answers: unknown[] }).answers).toEqual([
    {
      type: "choice",
      name: "department",
      choice: "billing",
      probabilities: [
        { value: "billing", probability: 0.95 },
        { value: "technical", probability: 0.02 },
        { value: "shipping", probability: 0.01 },
        { value: "other", probability: 0.02 },
      ],
      confidence: 0.93,
    },
  ]);
});
