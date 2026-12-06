/**
 * Fixtures of OpenAI's Images API, `openai.images`, after its OpenAPI specification and
 * `openai-node`'s types, as the decision's Evidence names them.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 */
import type { AiHttpRequest, AiHttpResponse } from "racku/ai";

/** The first bytes of a PNG and of a JPEG, as base64. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

/** The specification's example of a generation. */
export const generation: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: { model: "gpt-image-2.6-flare", prompt: "A cute baby sea otter", n: 1, size: "1024x1024" },
};

/** A generation with every common field, and fields of OpenAI's own. */
export const fullGeneration: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: {
    model: "gpt-image-2.6-sunburst",
    prompt: "A lighthouse on a cliff at dusk",
    n: 2,
    size: "1536x1024",
    quality: "high",
    output_format: "webp",
    output_compression: 80,
    background: "opaque",
    moderation: "low",
    complexity: "high",
    safety_identifier: "user-42",
  },
};

/** A generation with `user`, which OpenAI uses when `safety_identifier` is absent. */
export const legacyUser: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: { model: "gpt-image-2.6-flare", prompt: "A cute baby sea otter", user: "user-7" },
};

/** A generation with both `safety_identifier` and `user`. */
export const bothUsers: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: {
    model: "gpt-image-2.6-flare",
    prompt: "A cute baby sea otter",
    safety_identifier: "user-42",
    user: "user-7",
  },
};

/** An edit with a mask and no images, which OpenAI's edits refuse, since they require images. */
export const maskOnlyEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/edits",
  body: { model: "gpt-image-2.6-flare", prompt: "Fill the pool", mask: { file_id: "file-mask" } },
};

/** An edit as JSON: a URL, a file, and a mask as a data URL. */
export const jsonEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/edits",
  body: {
    model: "gpt-image-2.6-sunburst",
    prompt: "Put the otter in a teacup",
    images: [{ image_url: "https://example.com/otter.png" }, { file_id: "file-abc123" }],
    mask: { image_url: `data:image/png;base64,${PNG}` },
    size: "1024x1024",
    input_fidelity: "high",
  },
};

/** The same kind of edit as multipart, as OpenAI's SDK sends it. */
export const multipartEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/edits",
  multipart: [
    { name: "model", value: "gpt-image-2.6-sunburst" },
    { name: "prompt", value: "Put the otter in a teacup" },
    { name: "n", value: "2" },
    { name: "svg[model]", value: "gpt-svg-1" },
    {
      name: "image[]",
      data: Uint8Array.fromBase64(PNG),
      mediaType: "image/png",
      filename: "otter.png",
    },
    {
      name: "image[]",
      data: Uint8Array.fromBase64(JPEG),
      mediaType: "image/jpeg",
      filename: "cup.jpg",
    },
    {
      name: "mask",
      data: Uint8Array.fromBase64(PNG),
      mediaType: "image/png",
      filename: "mask.png",
    },
  ],
};

/** The specification's example of an answer. */
export const answer: AiHttpResponse = {
  status: 200,
  body: {
    created: 1713833628,
    data: [{ b64_json: PNG }],
    usage: {
      total_tokens: 100,
      input_tokens: 50,
      output_tokens: 50,
      input_tokens_details: { text_tokens: 10, image_tokens: 40 },
    },
  },
};

/** An answer with the fields that a GPT image model gives. */
export const fullAnswer: AiHttpResponse = {
  status: 200,
  body: {
    created: 1789000000,
    data: [{ b64_json: PNG }, { b64_json: PNG }],
    background: "opaque",
    output_format: "png",
    quality: "high",
    size: "1536x1024",
    usage: {
      input_tokens: 60,
      input_tokens_details: { image_tokens: 0, text_tokens: 60 },
      output_tokens: 4000,
      output_tokens_details: { image_tokens: 4000, text_tokens: 0 },
      total_tokens: 4060,
    },
    safety_identifier: "user-42",
  },
};

/** A moderation block, which OpenAI answers with 400. */
export const moderationError = {
  status: 400,
  body: {
    error: {
      message: "Your request was rejected by the safety system.",
      type: "image_generation_user_error",
      param: null,
      code: "moderation_blocked",
      moderation_details: { moderation_stage: "input", categories: ["harassment"] },
    },
  },
};
