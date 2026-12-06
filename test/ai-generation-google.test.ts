/**
 * Tests of Google's generation APIs: Gemini's `generateContent` with image models,
 * `google.images`, and Veo on Vertex AI, `google.veo`. Round trips of requests, starts, polls, and
 * answers; every line of their mappings, read and written; values the readers can't map; items
 * without an equivalent and their defaults; statuses; the request that polls; and errors.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#normalizations
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
 */
import { describe, expect, test } from "bun:test";
import {
  type AiHttpRequest,
  type AiHttpResponse,
  cancelGeneration,
  convertGenerationRequest,
  convertGenerationTask,
  type FallbackAnswer,
  type GenerationApi,
  type GenerationRequest,
  type GenerationTask,
  pollGeneration,
  readError,
  readGenerationRequest,
  readGenerationTask,
  type Unmapped,
  writeError,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as G from "./fixtures/ai/generation/google.ts";
import * as O from "./fixtures/ai/generation/openai-images.ts";

const IMAGES = "google.images";
const VEO = "google.veo";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

function bytes(base64: string): Uint8Array {
  return Uint8Array.fromBase64(base64);
}

/** Records every unmapped item that a write meets, with its kind, path, and default. */
function recorder(answer: (item: Unmapped) => FallbackAnswer = () => undefined) {
  const seen: [Unmapped["kind"], string, Unmapped["otherwise"]][] = [];
  const fallback = (item: Unmapped) => {
    seen.push([item.kind, item.path, item.otherwise]);
    return answer(item);
  };
  return { seen, fallback };
}

function requestRoundTrip(api: GenerationApi, fixture: AiHttpRequest): void {
  expect(writeGenerationRequest(api, readGenerationRequest(api, fixture))).toEqual(
    structuredClone(fixture),
  );
}

function taskRoundTrip(api: GenerationApi, fixture: AiHttpResponse): void {
  expect(writeGenerationTask(api, readGenerationTask(api, fixture))).toEqual(
    structuredClone(fixture),
  );
}

const png = () => ({ type: "data" as const, data: bytes(G.PNG), mediaType: "image/png" });

// @doc docs/reference/ai.md#gemini-images
describe("Gemini's generateContent with image models", () => {
  describe("requests", () => {
    test("requests come back as they were", () => {
      for (const fixture of [
        G.textToImage,
        G.thinking,
        G.fullRequest,
        G.multiTurn,
        G.twoTexts,
        G.vertexStorage,
      ]) {
        requestRoundTrip(IMAGES, fixture);
      }
    });

    test("the path's model, the one user content, and generationConfig read as the mapping says", () => {
      expect(readGenerationRequest(IMAGES, G.fullRequest)).toEqual({
        output: "image",
        model: "gemini-3-pro-image",
        prompt: "An office group photo of these people, they are making funny faces.",
        inputs: [
          { type: "image", role: "reference", media: png() },
          {
            type: "image",
            role: "reference",
            media: { type: "url", url: "gs://my-bucket/people/2.jpg", mediaType: "image/jpeg" },
            extensions: {
              [IMAGES]: {
                fileData: { displayName: "person-2.jpg" },
                partMetadata: { source: "upload" },
              },
            },
          },
          {
            type: "video",
            role: "reference",
            media: { type: "url", url: "gs://my-bucket/people/office.mp4", mediaType: "video/mp4" },
          },
        ],
        count: 2,
        aspectRatio: "5:4",
        resolution: "2k",
        extensions: {
          [IMAGES]: {
            contents: [{ role: "user" }],
            generationConfig: {
              responseModalities: ["TEXT", "IMAGE"],
              seed: 42,
              thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
            },
            safetySettings: [
              { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
            ],
            tools: [{ google_search: {} }],
          },
        },
      });
    });

    test("a form is written as one user content with the prompt first, and generationConfig", () => {
      const written = writeGenerationRequest(IMAGES, {
        output: "image",
        model: "gemini-3.1-flash-image",
        prompt: "A teacup otter",
        inputs: [
          {
            type: "image",
            role: "reference",
            media: { type: "url", url: "https://example.com/otter.png" },
          },
          { type: "image", role: "reference", media: png() },
        ],
        count: 1,
        aspectRatio: "3:2",
        resolution: "512",
        seed: 9,
      });
      expect(written).toEqual({
        method: "POST",
        path: "/models/gemini-3.1-flash-image:generateContent",
        body: {
          contents: [
            {
              parts: [
                { text: "A teacup otter" },
                { fileData: { fileUri: "https://example.com/otter.png" } },
                { inlineData: { mimeType: "image/png", data: G.PNG } },
              ],
            },
          ],
          generationConfig: {
            candidateCount: 1,
            imageConfig: { aspectRatio: "3:2", imageSize: "512" },
          },
        },
      });
      const tier = writeGenerationRequest(IMAGES, {
        output: "image",
        model: "m",
        resolution: "4k",
      });
      expect(tier.body).toEqual({ generationConfig: { imageConfig: { imageSize: "4K" } } });
    });

    test("the model is percent-encoded in the path, and a path of another API doesn't read", () => {
      const written = writeGenerationRequest(IMAGES, {
        output: "image",
        model: "tuned/a b",
        prompt: "p",
      });
      expect(written.path).toBe("/models/tuned%2Fa%20b:generateContent");
      expect(readGenerationRequest(IMAGES, written).model).toBe("tuned/a b");
      expect(
        codeOf(() =>
          readGenerationRequest(IMAGES, { ...G.textToImage, path: "/models/m:predict" }),
        ),
      ).toBe("AI_INVALID");
      expect(
        codeOf(() => readGenerationRequest(IMAGES, { method: "POST", path: G.textToImage.path })),
      ).toBe("AI_INVALID");
    });

    test("a conversation over several contents, or two text parts, stays whole in the extensions", () => {
      const conversation = readGenerationRequest(IMAGES, G.multiTurn);
      expect(conversation.prompt).toBeUndefined();
      expect(conversation.inputs).toBeUndefined();
      expect(conversation.aspectRatio).toBe("16:9");
      expect(conversation.extensions?.[IMAGES]?.contents).toEqual(
        (G.multiTurn.body as Record<string, unknown>).contents,
      );
      const texts = readGenerationRequest(IMAGES, G.twoTexts);
      expect(texts).toEqual({
        output: "image",
        model: "gemini-3.1-flash-image",
        extensions: {
          [IMAGES]: { contents: (G.twoTexts.body as Record<string, unknown>).contents },
        },
      });
    });

    test("parts named as Gemini's REST examples name them read as references, written in camelCase", () => {
      const form = readGenerationRequest(IMAGES, G.snakeCaseEdit);
      expect(form.inputs).toEqual([
        {
          type: "image",
          role: "reference",
          media: { type: "data", data: bytes(G.JPEG), mediaType: "image/jpeg" },
        },
      ]);
      // Normalization: inline_data and mime_type are written as inlineData and mimeType.
      const parts = (G.snakeCaseEdit.body as { contents: { parts: unknown[] }[] }).contents[0]
        ?.parts;
      expect(writeGenerationRequest(IMAGES, form)).toEqual({
        ...structuredClone(G.snakeCaseEdit),
        body: {
          contents: [
            { parts: [parts?.[0], { inlineData: { mimeType: "image/jpeg", data: G.JPEG } }] },
          ],
        },
      });
    });

    test("a part without a media type is a vendor item, and the prompt is written before it", () => {
      const form = readGenerationRequest(IMAGES, G.videoPoster);
      const parts =
        (G.videoPoster.body as { contents: { parts: unknown[] }[] }).contents[0]?.parts ?? [];
      expect(form.prompt).toBe(
        "Generate a poster image that captures the key themes of this video.",
      );
      expect(form.inputs).toEqual([{ type: "vendor", api: IMAGES, value: parts[0] }]);
      // Normalization: Gemini's prompt is written before its images.
      const normalized = structuredClone(G.videoPoster);
      (normalized.body as { contents: { parts: unknown[] }[] }).contents[0]?.parts.reverse();
      expect(writeGenerationRequest(IMAGES, form)).toEqual(normalized);
    });

    test("Vertex's content given as an object reads as the one content, written as a list", () => {
      const form = readGenerationRequest(IMAGES, G.vertexObject);
      expect(form.prompt).toStartWith("Create a tutorial");
      expect(form.aspectRatio).toBe("16:9");
      expect(form.extensions?.[IMAGES]?.contents).toEqual([{ role: "USER" }]);
      // Normalization: the one content is written in a list of one.
      const normalized = structuredClone(G.vertexObject);
      const body = normalized.body as Record<string, unknown>;
      body.contents = [body.contents];
      expect(writeGenerationRequest(IMAGES, form)).toEqual(normalized);
    });

    test("values it can't map stay in the extensions and go back as they were", () => {
      const odd: AiHttpRequest = {
        method: "POST",
        path: "/models/gemini-3.1-flash-image:generateContent",
        body: {
          contents: [
            {
              parts: [
                { text: "p" },
                { inlineData: { mimeType: "image/png", data: "not base64!" } },
                { inlineData: { mimeType: "application/pdf", data: G.PNG } },
                { inline_data: { mime_type: "image/png", data: G.PNG, display_name: "a.png" } },
                { functionResponse: { name: "f", response: {} } },
              ],
            },
          ],
          generationConfig: {
            imageConfig: { aspectRatio: "auto", imageSize: 2 },
            seed: 1.5,
            candidateCount: 0,
          },
        },
      };
      const form = readGenerationRequest(IMAGES, odd);
      expect(form.inputs?.map((input) => input.type)).toEqual([
        "vendor",
        "vendor",
        "vendor",
        "vendor",
      ]);
      expect(form.aspectRatio).toBeUndefined();
      expect(form.resolution).toBeUndefined();
      expect(form.seed).toBeUndefined();
      expect(form.count).toBeUndefined();
      expect(form.extensions?.[IMAGES]?.generationConfig).toEqual(
        (odd.body as Record<string, unknown>).generationConfig,
      );
      requestRoundTrip(IMAGES, odd);
    });

    test("fields without a field fail or drop through the fallback, with their defaults", () => {
      const { seen, fallback } = recorder();
      const request: GenerationRequest = {
        output: "image",
        model: "gemini-3.1-flash-image",
        prompt: "p",
        negativePrompt: "blurry",
        count: 4,
        width: 1024,
        height: 1024,
        quality: "high",
        enhancePrompt: true,
        userId: "user-42",
      };
      expect(codeOf(() => writeGenerationRequest(IMAGES, request, { fallback }))).toBe(
        "AI_UNMAPPED",
      );
      expect(seen).toEqual([
        ["field", "negativePrompt", "fail"],
        ["field", "width", "fail"],
        ["field", "height", "fail"],
        ["field", "quality", "drop"],
        ["field", "enhancePrompt", "drop"],
        ["field", "userId", "drop"],
      ]);
      // count maps to candidateCount; with the failures dropped, the settings are gone.
      const written = writeGenerationRequest(IMAGES, request, { fallback: () => "drop" });
      expect(written.body).toEqual({
        contents: [{ parts: [{ text: "p" }] }],
        generationConfig: { candidateCount: 4 },
      });
    });

    test("a video, a visible mark, and no model fail", () => {
      const base: GenerationRequest = {
        output: "image",
        model: "gemini-3.1-flash-image",
        prompt: "p",
      };
      for (const request of [
        { ...base, output: "video" },
        { ...base, watermark: true },
        { ...base, background: "transparent" as const },
        { ...base, format: "image/png" },
        { output: "image", prompt: "p" },
      ]) {
        expect(codeOf(() => writeGenerationRequest(IMAGES, request))).toBe("AI_UNMAPPED");
      }
      const none = writeGenerationRequest(IMAGES, {
        ...base,
        watermark: false,
        background: "opaque",
      });
      expect(none.body).toEqual({ contents: [{ parts: [{ text: "p" }] }] });
    });

    // Vertex's page of gemini-nano-banana-2.1: "Setting any of these parameters returns an API
    // error.", of seed among others.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
    test("the form's seed drops, and Gemini's own seed stays in the extensions, as Vertex documents that gemini-nano-banana-2.1 refuses one", () => {
      const own = readGenerationRequest(IMAGES, G.fullRequest);
      expect(own.seed).toBeUndefined();
      const config = own.extensions?.[IMAGES]?.generationConfig as Record<string, unknown>;
      expect(config.seed).toBe(42);
      requestRoundTrip(IMAGES, G.fullRequest);

      const { seen, fallback } = recorder();
      const written = writeGenerationRequest(
        IMAGES,
        { output: "image", model: "gemini-nano-banana-2.1", prompt: "p", seed: 7 },
        { fallback },
      );
      expect(seen).toEqual([["field", "seed", "drop"]]);
      expect(written.body).toEqual({ contents: [{ parts: [{ text: "p" }] }] });

      // BFL's seed reads into the form, and reaches Gemini as no seed.
      const converted = recorder();
      const fromBfl = convertGenerationRequest(
        "bfl.flux",
        IMAGES,
        { method: "POST", path: "/flux-2-pro", body: { prompt: "A lighthouse", seed: 42 } },
        { fallback: converted.fallback },
      );
      expect(converted.seen).toEqual([["field", "seed", "drop"]]);
      expect(fromBfl).toEqual({
        method: "POST",
        path: "/models/flux-2-pro:generateContent",
        body: { contents: [{ parts: [{ text: "A lighthouse" }] }] },
      });
    });

    // Google's guide to image generation with Gemini: without a ratio, the model follows the
    // references it's given.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
    // @doc docs/reference/ai.md#generation-normalizations
    test("an aspect ratio of auto is written by leaving aspectRatio out, so that the model chooses one from the references", () => {
      const { seen, fallback } = recorder();
      const written = writeGenerationRequest(
        IMAGES,
        {
          output: "image",
          model: "gemini-3.1-flash-image",
          prompt: "p",
          inputs: [{ type: "image", role: "reference", media: png() }],
          aspectRatio: "auto",
        },
        { fallback },
      );
      expect(seen).toEqual([]);
      expect(written.body).toEqual({
        contents: [
          { parts: [{ text: "p" }, { inlineData: { mimeType: "image/png", data: G.PNG } }] },
        ],
      });

      // xAI's images take auto, the model's choice, which converts as no ratio.
      const fromXai = convertGenerationRequest("xai.images", IMAGES, {
        method: "POST",
        path: "/images/generations",
        body: { model: "grok-imagine-image", prompt: "A lighthouse", aspect_ratio: "auto" },
      });
      expect(fromXai).toEqual({
        method: "POST",
        path: "/models/grok-imagine-image:generateContent",
        body: { contents: [{ parts: [{ text: "A lighthouse" }] }] },
      });
    });

    test("masks, frames, styles, other vendors' files and items fail; its own items go as they are", () => {
      const base: GenerationRequest = {
        output: "image",
        model: "gemini-3.1-flash-image",
        prompt: "p",
      };
      for (const input of [
        { type: "image" as const, role: "mask", media: png(), maskMode: "alpha" as const },
        { type: "image" as const, role: "first_frame", media: png() },
        { type: "image" as const, role: "style", media: png() },
        {
          type: "image" as const,
          role: "reference",
          media: { type: "file" as const, id: "f", vendor: "openai" },
        },
        { type: "vendor" as const, api: "openai.images", value: { markup: {} } },
      ]) {
        expect(codeOf(() => writeGenerationRequest(IMAGES, { ...base, inputs: [input] }))).toBe(
          "AI_UNMAPPED",
        );
      }
      const written = writeGenerationRequest(
        IMAGES,
        {
          ...base,
          inputs: [
            {
              type: "vendor",
              api: IMAGES,
              value: { functionResponse: { name: "f", response: {} } },
            },
            { type: "image", role: "mask", media: png() },
            { type: "image", role: "style", media: png() },
          ],
        },
        {
          fallback: (item) =>
            item.path === "inputs[1]"
              ? { replace: { type: "image", role: "reference", media: png() } }
              : item.path === "inputs[2]"
                ? {
                    raw: {
                      inlineData: { mimeType: "image/png", data: G.PNG },
                      partMetadata: { as: "style" },
                    },
                  }
                : undefined,
        },
      );
      expect(written.body).toEqual({
        contents: [
          {
            parts: [
              { text: "p" },
              { functionResponse: { name: "f", response: {} } },
              { inlineData: { mimeType: "image/png", data: G.PNG } },
              { inlineData: { mimeType: "image/png", data: G.PNG }, partMetadata: { as: "style" } },
            ],
          },
        ],
      });
    });

    test("a request of OpenAI's Images API converts, with what Gemini has no field for settled", () => {
      const { seen, fallback } = recorder((item) => {
        if (item.path === "width")
          return { raw: { generationConfig: { imageConfig: { aspectRatio: "1:1" } } } };
        return item.otherwise === "fail" ? "drop" : undefined;
      });
      const written = convertGenerationRequest("openai.images", IMAGES, O.jsonEdit, { fallback });
      expect(seen).toEqual([
        ["item", "inputs[1]", "fail"],
        ["item", "inputs[2]", "fail"],
        ["field", "width", "fail"],
        ["field", "height", "fail"],
        ["extension", 'extensions["openai.images"].input_fidelity', "drop"],
      ]);
      expect(written).toEqual({
        method: "POST",
        path: "/models/gpt-image-2.6-sunburst:generateContent",
        body: {
          contents: [
            {
              parts: [
                { text: "Put the otter in a teacup" },
                { fileData: { fileUri: "https://example.com/otter.png" } },
              ],
            },
          ],
          generationConfig: { imageConfig: { aspectRatio: "1:1" } },
        },
      });
    });
  });

  describe("answers", () => {
    test("answers come back as they were", () => {
      for (const fixture of [
        G.answer,
        G.twoCandidates,
        G.blockedPrompt,
        G.imageSafety,
        G.vertexAnswer,
        G.textOnly,
      ]) {
        taskRoundTrip(IMAGES, fixture);
      }
    });

    test("an answer reads as a task that succeeded, its parts as outputs of their candidate", () => {
      expect(readGenerationTask(IMAGES, G.answer)).toEqual({
        status: "succeeded",
        outputs: [
          {
            type: "text",
            text: "Here is your nano banana dish.",
            extensions: { [IMAGES]: { candidate: 0, thoughtSignature: "c2lnbmF0dXJlLWE=" } },
          },
          {
            type: "image",
            media: png(),
            extensions: { [IMAGES]: { candidate: 0, thoughtSignature: "c2lnbmF0dXJlLWI=" } },
          },
        ],
        usage: {
          inputTokens: 18,
          outputTokens: 1129,
          totalTokens: 1147,
          extensions: {
            [IMAGES]: {
              promptTokensDetails: [{ modality: "TEXT", tokenCount: 18 }],
              candidatesTokensDetails: [
                { modality: "IMAGE", tokenCount: 1120 },
                { modality: "TEXT", tokenCount: 9 },
              ],
            },
          },
        },
        extensions: {
          [IMAGES]: {
            candidates: [{ content: { role: "model" }, finishReason: "STOP", index: 0 }],
            modelVersion: "gemini-nano-banana-2.1",
            responseId: "bm9uLWV4aXN0ZW50LWlk",
          },
        },
      });
    });

    test("every candidate's parts are outputs in order, and thoughts are vendor items", () => {
      const task = readGenerationTask(IMAGES, G.twoCandidates);
      const candidates = (
        G.twoCandidates.body as { candidates: { content: { parts: unknown[] } }[] }
      ).candidates;
      expect(task.outputs).toEqual([
        { type: "vendor", api: IMAGES, value: candidates[0]?.content.parts[0] },
        {
          type: "text",
          text: "### Step 1: Piping the Batter\n\nPipe the batter onto a baking sheet.",
          extensions: { [IMAGES]: { candidate: 0, thoughtSignature: "<Signature_A>" } },
        },
        {
          type: "image",
          media: png(),
          extensions: { [IMAGES]: { candidate: 0, thoughtSignature: "<Signature_B>" } },
        },
        { type: "vendor", api: IMAGES, value: candidates[1]?.content.parts[0] },
        {
          type: "image",
          media: { type: "data", data: bytes(G.JPEG), mediaType: "image/jpeg" },
          extensions: { [IMAGES]: { candidate: 1, thoughtSignature: "<Signature_C>" } },
        },
      ]);
      expect(task.extensions?.[IMAGES]?.candidates).toEqual([
        { content: { role: "model" }, finishReason: "STOP", index: 0 },
        {
          content: { role: "model" },
          finishReason: "STOP",
          index: 1,
          safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE" }],
        },
      ]);
      expect(task.usage).toEqual({
        inputTokens: 12,
        outputTokens: 2250,
        totalTokens: 2572,
        extensions: { [IMAGES]: { thoughtsTokenCount: 310 } },
      });
    });

    test("a blocked prompt, and a first candidate blocked without an image, fail with content_filter", () => {
      const blocked = readGenerationTask(IMAGES, G.blockedPrompt);
      expect(blocked.status).toBe("failed");
      expect(blocked.error).toEqual({
        message: "Gemini blocked the prompt: PROHIBITED_CONTENT",
        type: "content_filter",
        code: "PROHIBITED_CONTENT",
      });
      const image = readGenerationTask(IMAGES, G.imageSafety);
      expect(image.status).toBe("failed");
      expect(image.error).toEqual({
        message: "The generated image was blocked by the safety filter.",
        type: "content_filter",
        code: "IMAGE_SAFETY",
      });
      const noImage = readGenerationTask(IMAGES, {
        status: 200,
        body: {
          candidates: [
            { content: { role: "model", parts: [{ text: "Sorry" }] }, finishReason: "NO_IMAGE" },
          ],
        },
      });
      expect(noImage).toMatchObject({ status: "failed", error: { code: "NO_IMAGE" } });
      // The Gemini API's escalation rules and its limits for policy violations, and Vertex's
      // Model Armor, block too.
      for (const reason of ["ESCALATION", "PUP_LIMITED_DISABLED", "MODEL_ARMOR"]) {
        const blockedBy = readGenerationTask(IMAGES, {
          status: 200,
          body: { candidates: [{ content: { role: "model" }, finishReason: reason }] },
        });
        expect(blockedBy.status).toBe("failed");
        expect(blockedBy.error).toEqual({
          message: `Gemini generated no image: ${reason}`,
          type: "content_filter",
          code: reason,
        });
      }
      // A candidate with an image has succeeded, whatever another one's reason.
      const some = readGenerationTask(IMAGES, {
        status: 200,
        body: {
          candidates: [
            { finishReason: "IMAGE_SAFETY" },
            { content: { parts: [{ inlineData: { mimeType: "image/png", data: G.PNG } }] } },
          ],
        },
      });
      expect(some.status).toBe("succeeded");
      expect(readGenerationTask(IMAGES, G.textOnly).status).toBe("succeeded");
    });

    test("Vertex's images in Cloud Storage read as URLs", () => {
      expect(readGenerationTask(IMAGES, G.vertexAnswer).outputs).toEqual([
        {
          type: "image",
          media: {
            type: "url",
            url: "gs://my-bucket/outputs/image_1234567890.png",
            mediaType: "image/png",
          },
          extensions: { [IMAGES]: { candidate: 0 } },
        },
      ]);
    });

    test("outputs of another API go into one new candidate", () => {
      const task: GenerationTask = {
        status: "succeeded",
        outputs: [
          { type: "image", media: { type: "url", url: "https://example.com/a.png" } },
          { type: "text", text: "Here you go" },
        ],
        usage: { inputTokens: 5, outputTokens: 10 },
      };
      expect(writeGenerationTask(IMAGES, task)).toEqual({
        status: 200,
        body: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { fileData: { fileUri: "https://example.com/a.png" } },
                  { text: "Here you go" },
                ],
              },
              finishReason: "STOP",
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 10 },
        },
      });
      const converted = convertGenerationTask("openai.images", IMAGES, O.answer);
      expect(converted.body).toEqual({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ inlineData: { mimeType: "image/png", data: O.PNG } }],
            },
            finishReason: "STOP",
            index: 0,
          },
        ],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 50, totalTokenCount: 100 },
      });
    });

    test("a task that a vendor filtered is written as a blocked prompt", () => {
      for (const [code, reason] of [
        ["Request Moderated", "OTHER"],
        ["SAFETY", "SAFETY"],
        [undefined, "OTHER"],
      ] as const) {
        const written = writeGenerationTask(IMAGES, {
          status: "failed",
          error: { message: "moderated", type: "content_filter", ...(code ? { code } : {}) },
        });
        expect(written).toEqual({ status: 200, body: { promptFeedback: { blockReason: reason } } });
        expect(readGenerationTask(IMAGES, written)).toMatchObject({
          status: "failed",
          error: { type: "content_filter", code: reason },
        });
      }
    });

    test("statuses it can't express fail, and ids, times, and progress drop through the fallback", () => {
      for (const task of [
        { status: "queued" },
        { status: "running" },
        { status: "cancelled" },
        { status: "failed", error: { message: "no", type: "server" as const } },
        {},
      ]) {
        expect(codeOf(() => writeGenerationTask(IMAGES, task))).toBe("AI_UNMAPPED");
      }
      const { seen, fallback } = recorder();
      const written = writeGenerationTask(
        IMAGES,
        {
          status: "succeeded",
          id: "task-1",
          model: "flux",
          progress: 1,
          createdAt: 1789000000,
          outputs: [
            { type: "image", media: { type: "url", url: "gs://b/a.png" }, width: 8, height: 8 },
          ],
        },
        { fallback },
      );
      expect(seen).toEqual([
        ["field", "id", "drop"],
        ["field", "model", "drop"],
        ["field", "progress", "drop"],
        ["field", "createdAt", "drop"],
        ["field", "outputs[0].width", "drop"],
        ["field", "outputs[0].height", "drop"],
      ]);
      expect((written.body as { candidates: unknown[] }).candidates).toHaveLength(1);
    });

    test("videos, and images it can't hold, fail; other vendors' outputs drop", () => {
      for (const output of [
        { type: "video" as const, media: { type: "url" as const, url: "gs://b/a.mp4" } },
        { type: "image" as const, media: { type: "file" as const, id: "f", vendor: "openai" } },
      ]) {
        expect(
          codeOf(() => writeGenerationTask(IMAGES, { status: "succeeded", outputs: [output] })),
        ).toBe("AI_UNMAPPED");
      }
      const written = writeGenerationTask(IMAGES, {
        status: "succeeded",
        outputs: [{ type: "vendor", api: "bfl.flux", value: { id: "x" } }],
      });
      expect(written.body).toEqual({});
    });

    test("an answer that isn't the structure of the API doesn't read", () => {
      expect(
        codeOf(() => readGenerationTask(IMAGES, { status: 200, body: { candidates: {} } })),
      ).toBe("AI_INVALID");
      expect(codeOf(() => readGenerationTask(IMAGES, { status: 200, body: "text" }))).toBe(
        "AI_INVALID",
      );
    });

    test("it answers at once: no poll and no cancel", () => {
      expect(pollGeneration(IMAGES, { status: "succeeded" })).toBeUndefined();
      expect(cancelGeneration(IMAGES, { status: "succeeded" })).toBeUndefined();
    });
  });

  describe("errors", () => {
    test("an answer of 400 or above isn't a task, and readError reads it", () => {
      expect(codeOf(() => readGenerationTask(IMAGES, G.invalidKey))).toBe("AI_INVALID");
      const error = readError(IMAGES, G.invalidKey.body, 400);
      expect(error).toEqual({
        message: "API key not valid. Please pass a valid API key.",
        type: "invalid_request",
        code: "INVALID_ARGUMENT",
        status: 400,
        extensions: { [IMAGES]: { error: { details: G.invalidKey.body.error.details } } },
      });
      expect(writeError(IMAGES, error)).toEqual({ status: 400, body: G.invalidKey.body });
      const limited = readError(IMAGES, G.rateLimit.body, 429);
      expect(limited).toMatchObject({ type: "rate_limit", code: "RESOURCE_EXHAUSTED" });
      expect(writeError(IMAGES, limited)).toEqual({ status: 429, body: G.rateLimit.body });
    });

    test("content_filter is written as an invalid request, and other vendors' codes as Google's", () => {
      expect(
        writeError(IMAGES, { message: "blocked", type: "content_filter", code: "IMAGE_SAFETY" }),
      ).toEqual({
        status: 400,
        body: { error: { code: 400, message: "blocked", status: "INVALID_ARGUMENT" } },
      });
      expect(
        writeError(IMAGES, {
          message: "slow down",
          type: "rate_limit",
          code: "rate_limit_exceeded",
        }),
      ).toEqual({
        status: 429,
        body: { error: { code: 429, message: "slow down", status: "RESOURCE_EXHAUSTED" } },
      });
    });
  });
});

// @doc docs/reference/ai.md#veo
describe("Veo on Vertex AI", () => {
  const gcs = (url: string, mediaType?: string) =>
    mediaType === undefined
      ? { type: "url" as const, url }
      : { type: "url" as const, url, mediaType };

  describe("requests", () => {
    test("requests come back as they were", () => {
      for (const fixture of [
        G.textToVideo,
        G.imageToVideo,
        G.frames,
        G.references,
        G.style,
        G.extend,
        G.edit,
        G.fullVideo,
        G.twoInstances,
      ]) {
        requestRoundTrip(VEO, fixture);
      }
    });

    test("the one instance and the parameters read as the mapping says", () => {
      expect(readGenerationRequest(VEO, G.fullVideo)).toEqual({
        output: "video",
        model: "veo-3.1-generate-001",
        prompt: "A lighthouse in a storm, waves crashing",
        inputs: [
          {
            type: "image",
            role: "first_frame",
            media: { type: "data", data: bytes(G.JPEG), mediaType: "image/jpeg" },
          },
        ],
        count: 4,
        duration: 6,
        aspectRatio: "9:16",
        resolution: "4k",
        seed: 1234,
        negativePrompt: "low quality, blurry",
        enhancePrompt: false,
        audio: true,
        extensions: {
          [VEO]: {
            instances: [{ cameraControl: "push_in" }],
            parameters: {
              personGeneration: "allow_adult",
              compressionQuality: "lossless",
              fps: 24,
              storageUri: "gs://my-bucket/videos/",
              pubsubTopic: "projects/my-project/topics/veo",
            },
            labels: { team: "video" },
          },
        },
      });
    });

    test("frames, references, styles, sources, masks, and the task read with their roles", () => {
      expect(readGenerationRequest(VEO, G.frames).inputs).toEqual([
        {
          type: "image",
          role: "first_frame",
          media: gcs("gs://my-bucket/frames/bud.jpg", "image/jpeg"),
        },
        {
          type: "image",
          role: "last_frame",
          media: gcs("gs://my-bucket/frames/bloom.jpg", "image/jpeg"),
        },
      ]);
      expect(readGenerationRequest(VEO, G.references).inputs).toEqual([
        { type: "image", role: "reference", media: png() },
        {
          type: "image",
          role: "reference",
          media: gcs("gs://my-bucket/refs/dog.jpg", "image/jpeg"),
        },
      ]);
      expect(readGenerationRequest(VEO, G.style).inputs).toEqual([
        {
          type: "image",
          role: "style",
          media: gcs("gs://my-bucket/refs/origami.png", "image/png"),
        },
      ]);
      const extension = readGenerationRequest(VEO, G.extend);
      expect(extension.operation).toBe("extend");
      expect(extension.inputs).toEqual([
        {
          type: "video",
          role: "source",
          media: gcs("gs://my-bucket/videos/canyon.mp4", "video/mp4"),
        },
      ]);
      const edit = readGenerationRequest(VEO, G.edit);
      expect(edit.operation).toBe("edit");
      expect(edit.inputs).toEqual([
        {
          type: "video",
          role: "source",
          media: gcs("gs://my-bucket/videos/park.mp4", "video/mp4"),
        },
        {
          type: "image",
          role: "mask",
          media: gcs("gs://my-bucket/masks/sky.png", "image/png"),
          extensions: { [VEO]: { maskMode: "insert" } },
        },
      ]);
      expect(edit.extensions).toBeUndefined();
    });

    test("instances of more than one item stay whole in the extensions", () => {
      const form = readGenerationRequest(VEO, G.twoInstances);
      expect(form).toEqual({
        output: "video",
        model: "veo-3.1-generate-001",
        count: 1,
        extensions: { [VEO]: { instances: [{ prompt: "A sunrise" }, { prompt: "A sunset" }] } },
      });
    });

    test("a form is written as one instance and its parameters", () => {
      const written = writeGenerationRequest(VEO, {
        output: "video",
        model: "veo-3.1-generate-001",
        prompt: "A kite",
        inputs: [
          { type: "image", role: "first_frame", media: png() },
          { type: "image", role: "last_frame", media: gcs("gs://b/last.png", "image/png") },
          { type: "video", role: "mask", media: gcs("gs://b/mask.mp4") },
          { type: "image", role: "reference", media: gcs("gs://b/ref.png") },
          { type: "image", role: "style", media: png() },
        ],
        count: 2,
        duration: 8,
        aspectRatio: "16:9",
        resolution: "1080P",
        seed: 7,
        negativePrompt: "rain",
        enhancePrompt: true,
        audio: false,
        operation: "extend",
      });
      expect(written).toEqual({
        method: "POST",
        path: "/models/veo-3.1-generate-001:predictLongRunning",
        body: {
          instances: [
            {
              prompt: "A kite",
              image: { bytesBase64Encoded: G.PNG, mimeType: "image/png" },
              lastFrame: { gcsUri: "gs://b/last.png", mimeType: "image/png" },
              mask: { gcsUri: "gs://b/mask.mp4" },
              referenceImages: [
                { image: { gcsUri: "gs://b/ref.png" }, referenceType: "asset" },
                {
                  image: { bytesBase64Encoded: G.PNG, mimeType: "image/png" },
                  referenceType: "style",
                },
              ],
            },
          ],
          parameters: {
            sampleCount: 2,
            durationSeconds: 8,
            aspectRatio: "16:9",
            resolution: "1080p",
            seed: 7,
            negativePrompt: "rain",
            enhancePrompt: true,
            generateAudio: false,
            task: "extend",
          },
        },
      });
    });

    test("values it can't map stay as they came, and go back unchanged", () => {
      const odd: AiHttpRequest = {
        method: "POST",
        path: "/models/veo-3.1-lite-generate-001:predictLongRunning",
        body: {
          instances: [
            {
              prompt: "p",
              image: { bytesBase64Encoded: G.PNG, gcsUri: "gs://b/a.png", mimeType: "image/png" },
              video: { gcsUri: "https://example.com/v.mp4", mimeType: "video/mp4" },
              referenceImages: [
                { image: { gcsUri: "gs://b/s.png" }, referenceType: "subject" },
                { image: { gcsUri: "gs://b/a.png" }, referenceType: "asset", referenceId: 2 },
              ],
            },
          ],
          parameters: {
            sampleCount: "2",
            durationSeconds: "8",
            aspectRatio: "auto",
            task: "referenceToVideo",
            seed: -1.5,
          },
        },
      };
      const form = readGenerationRequest(VEO, odd);
      expect(form.inputs).toEqual([
        {
          type: "vendor",
          api: VEO,
          value: {
            image: { bytesBase64Encoded: G.PNG, gcsUri: "gs://b/a.png", mimeType: "image/png" },
          },
        },
        {
          type: "vendor",
          api: VEO,
          value: { video: { gcsUri: "https://example.com/v.mp4", mimeType: "video/mp4" } },
        },
        {
          type: "vendor",
          api: VEO,
          value: {
            referenceImages: [{ image: { gcsUri: "gs://b/s.png" }, referenceType: "subject" }],
          },
        },
        {
          type: "image",
          role: "reference",
          media: gcs("gs://b/a.png"),
          extensions: { [VEO]: { referenceId: 2 } },
        },
      ]);
      expect(form.count).toBeUndefined();
      expect(form.duration).toBeUndefined();
      expect(form.aspectRatio).toBeUndefined();
      expect(form.operation).toBeUndefined();
      expect(form.extensions?.[VEO]?.parameters).toEqual(
        (odd.body as Record<string, unknown>).parameters,
      );
      requestRoundTrip(VEO, odd);
    });

    test("bytes without a media type take the type their first bytes show", () => {
      const form = readGenerationRequest(VEO, {
        method: "POST",
        path: "/models/veo-3.1-generate-001:predictLongRunning",
        body: { instances: [{ image: { bytesBase64Encoded: G.PNG } }] },
      });
      expect(form.inputs).toEqual([{ type: "image", role: "first_frame", media: png() }]);
      expect(writeGenerationRequest(VEO, form).body).toEqual({
        instances: [{ image: { bytesBase64Encoded: G.PNG, mimeType: "image/png" } }],
      });
    });

    test("media it can't take, inputs without a field, and fields without one fail or drop", () => {
      const base: GenerationRequest = {
        output: "video",
        model: "veo-3.1-generate-001",
        prompt: "p",
      };
      const https = { type: "url" as const, url: "https://example.com/a.png" };
      for (const inputs of [
        [{ type: "image" as const, role: "first_frame", media: https }],
        [
          { type: "image" as const, role: "first_frame", media: png() },
          { type: "image" as const, role: "first_frame", media: png() },
        ],
        [{ type: "video" as const, role: "reference", media: gcs("gs://b/a.mp4") }],
        [{ type: "image" as const, role: "source", media: png() }],
        [{ type: "audio" as const, role: "mask", media: gcs("gs://b/a.wav") }],
        [
          {
            type: "image" as const,
            role: "reference",
            media: { type: "file" as const, id: "f", vendor: "google" },
          },
        ],
        [{ type: "vendor" as const, api: IMAGES, value: { text: "x" } }],
      ]) {
        expect(codeOf(() => writeGenerationRequest(VEO, { ...base, inputs }))).toBe("AI_UNMAPPED");
      }
      const { seen, fallback } = recorder();
      expect(
        codeOf(() =>
          writeGenerationRequest(
            VEO,
            {
              ...base,
              width: 1280,
              height: 720,
              format: "video/mp4",
              watermark: true,
              callbackUrl: "https://example.com/hook",
              quality: "high",
              userId: "user-42",
              aspectRatio: "auto",
            },
            { fallback },
          ),
        ),
      ).toBe("AI_UNMAPPED");
      expect(seen).toEqual([
        ["field", "aspectRatio", "fail"],
        ["field", "width", "fail"],
        ["field", "height", "fail"],
        ["field", "format", "fail"],
        ["field", "watermark", "fail"],
        ["field", "callbackUrl", "fail"],
        ["field", "quality", "drop"],
        ["field", "userId", "drop"],
      ]);
      expect(codeOf(() => writeGenerationRequest(VEO, { ...base, output: "image" }))).toBe(
        "AI_UNMAPPED",
      );
      expect(codeOf(() => writeGenerationRequest(VEO, { output: "video", prompt: "p" }))).toBe(
        "AI_UNMAPPED",
      );
      const replaced = writeGenerationRequest(
        VEO,
        { ...base, inputs: [{ type: "image", role: "first_frame", media: https }] },
        {
          fallback: (item) =>
            item.path === "inputs[0]"
              ? { replace: { type: "image", role: "first_frame", media: gcs("gs://b/a.png") } }
              : undefined,
        },
      );
      expect(replaced.body).toEqual({
        instances: [{ prompt: "p", image: { gcsUri: "gs://b/a.png" } }],
      });
    });

    test("its own vendor items and a fallback's raw fields go into the instance", () => {
      const written = writeGenerationRequest(
        VEO,
        {
          output: "video",
          model: "veo-3.1-generate-001",
          inputs: [
            {
              type: "vendor",
              api: VEO,
              value: {
                referenceImages: [{ image: { gcsUri: "gs://b/s.png" }, referenceType: "subject" }],
              },
            },
            { type: "image", role: "reference", media: gcs("gs://b/r.png") },
            { type: "audio", role: "reference", media: gcs("gs://b/voice.wav") },
          ],
        },
        {
          fallback: (item) =>
            item.path === "inputs[2]"
              ? { raw: { referenceAudio: { gcsUri: "gs://b/voice.wav" } } }
              : undefined,
        },
      );
      expect(written.body).toEqual({
        instances: [
          {
            referenceImages: [
              { image: { gcsUri: "gs://b/s.png" }, referenceType: "subject" },
              { image: { gcsUri: "gs://b/r.png" }, referenceType: "asset" },
            ],
            referenceAudio: { gcsUri: "gs://b/voice.wav" },
          },
        ],
      });
    });

    // @google/genai 3.7.0 sends the SDK's ASSET and STYLE unchanged, and Vertex's REST reference
    // names asset and style.
    // @doc docs/reference/ai.md#generation-normalizations
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#gemini-images-and-veo
    test("referenceType reads in any case, as Google's SDK sends ASSET and STYLE, and is written in lowercase, as the REST reference has it", () => {
      const sdk: AiHttpRequest = {
        method: "POST",
        path: "/models/veo-3.1-generate-001:predictLongRunning",
        body: {
          instances: [
            {
              prompt: "p",
              referenceImages: [
                {
                  image: { gcsUri: "gs://b/ref.png", mimeType: "image/png" },
                  referenceType: "ASSET",
                },
                {
                  image: { gcsUri: "gs://b/look.png", mimeType: "image/png" },
                  referenceType: "Style",
                },
                { image: { gcsUri: "gs://b/subject.png" }, referenceType: "SUBJECT" },
              ],
            },
          ],
        },
      };
      const form = readGenerationRequest(VEO, sdk);
      expect(form.inputs).toEqual([
        { type: "image", role: "reference", media: gcs("gs://b/ref.png", "image/png") },
        { type: "image", role: "style", media: gcs("gs://b/look.png", "image/png") },
        {
          type: "vendor",
          api: VEO,
          value: {
            referenceImages: [
              { image: { gcsUri: "gs://b/subject.png" }, referenceType: "SUBJECT" },
            ],
          },
        },
      ]);
      // Normalization: the types that map are written in lowercase, and a vendor item as it came.
      expect(writeGenerationRequest(VEO, form).body).toEqual({
        instances: [
          {
            prompt: "p",
            referenceImages: [
              {
                image: { gcsUri: "gs://b/ref.png", mimeType: "image/png" },
                referenceType: "asset",
              },
              {
                image: { gcsUri: "gs://b/look.png", mimeType: "image/png" },
                referenceType: "style",
              },
              { image: { gcsUri: "gs://b/subject.png" }, referenceType: "SUBJECT" },
            ],
          },
        ],
      });
    });
  });

  describe("tasks", () => {
    test("starts, polls, and results come back as they were", () => {
      for (const fixture of [
        G.start,
        G.running,
        G.succeeded,
        G.succeededBytes,
        G.filtered,
        G.failed,
      ]) {
        taskRoundTrip(VEO, fixture);
      }
    });

    test("the start's name is the id of a queued task, and done false is running", () => {
      expect(readGenerationTask(VEO, G.start)).toEqual({ id: G.OPERATION, status: "queued" });
      expect(readGenerationTask(VEO, G.running)).toEqual({ id: G.OPERATION, status: "running" });
    });

    test("a poll that reports more than the start without done is running, and is written with done false", () => {
      const poll: AiHttpResponse = {
        status: 200,
        body: {
          name: G.OPERATION,
          metadata: { "@type": "type.googleapis.com/x", progressPercent: 40 },
        },
      };
      const task = readGenerationTask(VEO, poll);
      expect(task.status).toBe("running");
      // Normalization: done false is written, which Veo treats as it treats no done.
      expect(writeGenerationTask(VEO, task)).toEqual({
        status: 200,
        body: { ...structuredClone(poll.body as Record<string, unknown>), done: false },
      });
    });

    test("done with a response is succeeded, its videos as outputs", () => {
      expect(readGenerationTask(VEO, G.succeeded)).toEqual({
        id: G.OPERATION,
        status: "succeeded",
        outputs: [
          {
            type: "video",
            media: gcs("gs://my-bucket/videos/1712345678/sample_0.mp4", "video/mp4"),
          },
        ],
        extensions: {
          [VEO]: {
            response: {
              raiMediaFilteredCount: 0,
              "@type": "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
            },
          },
        },
      });
      const inline = readGenerationTask(VEO, G.succeededBytes);
      expect(inline.outputs).toEqual([
        { type: "video", media: { type: "data", data: bytes(G.MP4), mediaType: "video/mp4" } },
        { type: "video", media: { type: "data", data: bytes(G.MP4), mediaType: "video/mp4" } },
      ]);
    });

    test("no videos and raiMediaFilteredCount above 0 fail with content_filter", () => {
      const task = readGenerationTask(VEO, G.filtered);
      expect(task.status).toBe("failed");
      expect(task.error).toEqual({
        message:
          "Your current safety filter threshold filtered out 1 generated video. Support codes: 58061214",
        type: "content_filter",
      });
      expect(task.outputs).toBeUndefined();
      const none = readGenerationTask(VEO, {
        status: 200,
        body: { name: G.OPERATION, done: true, response: { raiMediaFilteredCount: 0 } },
      });
      expect(none).toMatchObject({ status: "succeeded" });
    });

    test("done with an error is failed, its code read as Google's", () => {
      expect(readGenerationTask(VEO, G.failed)).toEqual({
        id: G.OPERATION,
        status: "failed",
        error: {
          message: "The video in instances[0].video is longer than 30 seconds.",
          type: "invalid_request",
          code: "INVALID_ARGUMENT",
        },
      });
    });

    test("a done that it doesn't know leaves the status out, and goes back unchanged", () => {
      const odd: AiHttpResponse = { status: 200, body: { name: G.OPERATION, done: "yes" } };
      const task = readGenerationTask(VEO, odd);
      expect(task).toEqual({ id: G.OPERATION, extensions: { [VEO]: { done: "yes" } } });
      expect(codeOf(() => writeGenerationTask(VEO, task))).toBe("AI_UNMAPPED");
      expect(writeGenerationTask(VEO, task, { fallback: () => "drop" })).toEqual(odd);
    });

    test("tasks of another API are written as operations", () => {
      expect(writeGenerationTask(VEO, { id: "op-1", status: "queued" })).toEqual({
        status: 200,
        body: { name: "op-1" },
      });
      expect(
        writeGenerationTask(VEO, { id: "op-1", status: "running" }, { answer: "start" }),
      ).toEqual({
        status: 200,
        body: { name: "op-1", done: false },
      });
      expect(
        writeGenerationTask(VEO, {
          id: "op-1",
          status: "succeeded",
          outputs: [{ type: "video", media: gcs("gs://b/v.mp4", "video/mp4"), duration: 8 }],
        }),
      ).toEqual({
        status: 200,
        body: {
          name: "op-1",
          done: true,
          response: {
            "@type": "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
            videos: [{ gcsUri: "gs://b/v.mp4", mimeType: "video/mp4" }],
          },
        },
      });
      expect(
        writeGenerationTask(VEO, {
          id: "op-1",
          status: "failed",
          error: { message: "Too many requests", type: "rate_limit", code: "429" },
        }),
      ).toEqual({
        status: 200,
        body: { name: "op-1", done: true, error: { code: 8, message: "Too many requests" } },
      });
      const moderated = writeGenerationTask(VEO, {
        id: "op-1",
        status: "failed",
        error: { message: "Content Moderated", type: "content_filter" },
      });
      expect(moderated.body).toEqual({
        name: "op-1",
        done: true,
        response: {
          "@type": "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
          raiMediaFilteredCount: 1,
          raiMediaFilteredReasons: ["Content Moderated"],
        },
      });
      expect(readGenerationTask(VEO, moderated)).toMatchObject({
        status: "failed",
        error: { type: "content_filter" },
      });
    });

    test("what an operation can't hold fails, and details it has no field for drop", () => {
      for (const task of [
        { status: "queued" },
        { id: "op-1" },
        { id: "op-1", status: "cancelled" },
        { id: "op-1", status: "succeeded", outputs: [{ type: "image" as const, media: png() }] },
        {
          id: "op-1",
          status: "succeeded",
          outputs: [
            {
              type: "video" as const,
              media: { type: "url" as const, url: "https://example.com/v.mp4" },
            },
          ],
        },
        {
          id: "op-1",
          status: "running",
          outputs: [{ type: "video" as const, media: gcs("gs://b/v.mp4") }],
        },
      ]) {
        expect(codeOf(() => writeGenerationTask(VEO, task))).toBe("AI_UNMAPPED");
      }
      const { seen, fallback } = recorder();
      writeGenerationTask(
        VEO,
        {
          id: "op-1",
          status: "succeeded",
          model: "gen4",
          progress: 1,
          createdAt: 1,
          usage: { totalTokens: 3 },
          outputs: [
            { type: "text", text: "done" },
            { type: "video", media: gcs("gs://b/v.mp4"), seed: 3 },
          ],
        },
        { fallback },
      );
      expect(seen).toEqual([
        ["field", "model", "drop"],
        ["field", "progress", "drop"],
        ["field", "createdAt", "drop"],
        ["field", "usage", "drop"],
        ["item", "outputs[0]", "drop"],
        ["field", "outputs[1].seed", "drop"],
      ]);
    });

    test("an answer of 400 or above, such as a 429 to a poll, isn't a task", () => {
      expect(codeOf(() => readGenerationTask(VEO, G.notFound))).toBe("AI_INVALID");
      expect(codeOf(() => readGenerationTask(VEO, G.rateLimit))).toBe("AI_INVALID");
      expect(codeOf(() => readGenerationTask(VEO, { status: 200, body: [] }))).toBe("AI_INVALID");
    });
  });

  describe("polls", () => {
    test("a poll posts the operation's name to its model's fetchPredictOperation", () => {
      expect(pollGeneration(VEO, readGenerationTask(VEO, G.start))).toEqual({
        method: "POST",
        path: "/models/veo-3.1-generate-001:fetchPredictOperation",
        body: { operationName: G.OPERATION },
      });
      const odd = "projects/p/locations/l/publishers/google/models/veo 3/operations/x";
      expect(pollGeneration(VEO, { id: odd })?.path).toBe("/models/veo%203:fetchPredictOperation");
    });

    test("a task without an operation's name doesn't poll", () => {
      expect(codeOf(() => pollGeneration(VEO, { status: "queued" }))).toBe("AI_INVALID");
      expect(codeOf(() => pollGeneration(VEO, { id: "operations/123" }))).toBe("AI_INVALID");
    });

    test("Veo has no cancel", () => {
      expect(cancelGeneration(VEO, { id: G.OPERATION, status: "queued" })).toBeUndefined();
      expect(cancelGeneration(VEO, { id: G.OPERATION, status: "running" })).toBeUndefined();
    });
  });

  describe("errors", () => {
    test("Vertex's error bodies read and write with their statuses", () => {
      const error = readError(VEO, G.notFound.body, 404);
      expect(error).toEqual({
        message: G.notFound.body.error.message,
        type: "not_found",
        code: "NOT_FOUND",
        status: 404,
      });
      expect(writeError(VEO, error)).toEqual({ status: 404, body: G.notFound.body });
      expect(readError(VEO, G.rateLimit.body, 429)).toMatchObject({ type: "rate_limit" });
      expect(writeError(VEO, { message: "filtered", type: "content_filter" })).toEqual({
        status: 400,
        body: { error: { code: 400, message: "filtered", status: "INVALID_ARGUMENT" } },
      });
    });
  });
});
