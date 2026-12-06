/**
 * Fixtures of Stability AI's Stable Image API, `stability.images`, and of Black Forest Labs' FLUX
 * API, `bfl.flux`, after Stability's API reference and BFL's `openapi.json` and guides of
 * 2026-11-28, as the decision's Evidence names them: their examples where the references give
 * them, and their documented fields otherwise. Images are real bytes of one pixel, so that their
 * types show.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 */
import type { AiHttpRequest, AiHttpResponse } from "racku/ai";

/** A PNG, a JPEG, and a WebP image of one pixel, as base64. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
export const WEBP = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";

// --- Stability AI -----------------------------------------------------------------------------

/** The reference's example of Stable Image Core, asking for JSON. */
export const core: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/generate/core",
  headers: { accept: "application/json" },
  multipart: [
    { name: "prompt", value: "Lighthouse on a cliff overlooking the ocean" },
    { name: "output_format", value: "webp" },
  ],
};

/** Stable Diffusion 3.5 with a model, every common field, and fields of Stability's own. */
export const sd3: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/generate/sd3",
  headers: { accept: "application/json" },
  multipart: [
    { name: "model", value: "sd3.5-large-turbo" },
    { name: "prompt", value: "Lighthouse on a cliff overlooking the ocean" },
    { name: "negative_prompt", value: "fog" },
    { name: "aspect_ratio", value: "16:9" },
    { name: "seed", value: "343940597" },
    { name: "output_format", value: "jpeg" },
    { name: "cfg_scale", value: "1.5" },
    { name: "style_preset", value: "cinematic" },
  ],
};

/** Stable Diffusion 3.5 from an image: its strength, and the mode that the image gives. */
export const sd3Image: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/generate/sd3",
  headers: { accept: "application/json" },
  multipart: [
    {
      name: "image",
      data: Uint8Array.fromBase64(PNG),
      mediaType: "image/png",
      filename: "lighthouse.png",
    },
    { name: "model", value: "sd3.5-large" },
    { name: "prompt", value: "The lighthouse at night" },
    { name: "output_format", value: "png" },
    { name: "mode", value: "image-to-image" },
    { name: "strength", value: "0.6" },
  ],
};

/** Stable Image Ultra from an image, with its strength. */
export const ultraImage: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/generate/ultra",
  headers: { accept: "application/json" },
  multipart: [
    { name: "image", data: Uint8Array.fromBase64(PNG), mediaType: "image/png" },
    { name: "prompt", value: "The lighthouse in winter" },
    { name: "strength", value: "0.35" },
  ],
};

/** The reference's example of Inpaint, with its image and its mask, and a field of its own. */
export const inpaint: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/edit/inpaint",
  headers: { accept: "application/json" },
  multipart: [
    {
      name: "image",
      data: Uint8Array.fromBase64(PNG),
      mediaType: "image/png",
      filename: "dog-wearing-vr-goggles.png",
    },
    {
      name: "mask",
      data: Uint8Array.fromBase64(PNG),
      mediaType: "image/png",
      filename: "mask.png",
    },
    { name: "prompt", value: "dog wearing black glasses" },
    { name: "output_format", value: "webp" },
    { name: "grow_mask", value: "5" },
  ],
};

/** Style Transfer: `init_image` keeps its name as a part, and `style_image` is a style. */
export const styleTransfer: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/control/style-transfer",
  headers: { accept: "application/json" },
  multipart: [
    { name: "init_image", data: Uint8Array.fromBase64(PNG), mediaType: "image/png" },
    {
      name: "style_image",
      data: Uint8Array.fromBase64(JPEG),
      mediaType: "image/jpeg",
      filename: "painting.jpg",
    },
    { name: "prompt", value: "A portrait in the style of the painting" },
    { name: "style_strength", value: "1" },
    { name: "composition_fidelity", value: "0.9" },
  ],
};

/** The reference's example of Replace Background and Relight, which answers later. */
export const relight: AiHttpRequest = {
  method: "POST",
  prefix: "/v2beta",
  path: "/stable-image/edit/replace-background-and-relight",
  headers: { accept: "application/json" },
  multipart: [
    {
      name: "subject_image",
      data: Uint8Array.fromBase64(PNG),
      mediaType: "image/png",
      filename: "husky-in-a-field.png",
    },
    { name: "output_format", value: "webp" },
    { name: "background_prompt", value: "cinematic lighting" },
  ],
};

/** A result as JSON, after the reference's schema and its example seed. */
export const jsonAnswer: AiHttpResponse = {
  status: 200,
  body: { image: PNG, finish_reason: "SUCCESS", seed: 343940597 },
};

/** A result as bytes, with the headers that the reference names. */
export const bytesAnswer: AiHttpResponse = {
  status: 200,
  headers: {
    "content-type": "image/webp",
    "finish-reason": "SUCCESS",
    seed: "343940597",
    "x-request-id": "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
  },
  body: Uint8Array.fromBase64(WEBP),
};

/** A result whose image moderation blurred. */
export const filteredAnswer: AiHttpResponse = {
  status: 200,
  body: { image: JPEG, finish_reason: "CONTENT_FILTERED", seed: 1229191 },
};

/** The id of a generation that answers later, the reference's example. */
export const GENERATION_ID = "a6dc6c6e20acda010fe14d71f180658f2896ed9b4ec25aa99a6ff06c796987c4";

/** The start of a generation that answers later. */
export const asyncStart: AiHttpResponse = { status: 200, body: { id: GENERATION_ID } };

/** A poll of it that hasn't ended. */
export const inProgress: AiHttpResponse = {
  status: 202,
  body: { id: GENERATION_ID, status: "in-progress" },
};

/** A poll of it that has. */
export const asyncResult: AiHttpResponse = {
  status: 200,
  body: { image: WEBP, finish_reason: "SUCCESS", seed: 2949571 },
};

/** The reference's moderation error. */
export const moderationError = {
  status: 403,
  body: {
    id: "ed14db44362126aab3cbd25cca51ffe3",
    name: "content_moderation",
    errors: [
      "Your request was flagged by our content moderation system, as a result your request was denied and you were not charged.",
    ],
  },
};

/** The reference's rate limit. */
export const rateLimitError = {
  status: 429,
  body: {
    id: "rate_limit_exceeded",
    name: "rate_limit_exceeded",
    errors: [
      "You have exceeded the rate limit of 150 requests within a 10 second period, and have been timed out for 60 seconds.",
    ],
  },
};

/** The reference's error of a result that doesn't exist or has expired. */
export const notFoundError = {
  status: 404,
  body: {
    id: "2bca35116bc5431d6dc4b4ea2ef3da2f",
    name: "generation_not_found",
    errors: ["id: the generation either does not exist or has expired."],
  },
};

/** The reference's error of a language that it doesn't support. */
export const languageError = {
  status: 422,
  body: {
    id: "ff54b236a3acdde1522cb1ba641c43ed",
    name: "invalid_language",
    errors: ["English is the only supported language for this service."],
  },
};

// --- Black Forest Labs ------------------------------------------------------------------------

/** FLUX.2 [pro] with two input images, a URL and base64, and fields of BFL's own. */
export const flux2: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-2-pro",
  body: {
    prompt: "Put the armchair of image 2 in the room of image 1",
    input_image: "https://example.com/your-image.jpg",
    input_image_2: PNG,
    seed: 42,
    width: 1440,
    height: 810,
    safety_tolerance: 2,
    output_format: "png",
    disable_pup: true,
    webhook_url: "https://hooks.example.com/bfl",
    webhook_secret: "whsec-1",
    user: "user-42",
  },
};

/** The reference's example of FLUX 3 Image from a prompt alone. */
export const flux3: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3-image",
  body: {
    prompt:
      "Ultra-wide cinematic shot of a fog-drenched coastal highway at dawn, cliffs on one side, turquoise sea on the other, a single vintage car with headlights on, soft golden rim light",
    aspect_ratio: "21:9",
  },
};

/** The references of the reference's example of FLUX 3 Image with two of them. */
export const FLUX3_IMAGES = [
  "https://cdn.sanity.io/images/2gpum2i6/production/ababcf5c9cf86074d71c92d6362ff63545d90661-1800x1201.webp",
  "https://cdn.sanity.io/images/2gpum2i6/production/dc642f5b01040c4afc46c1b4f8c4945152932683-1350x1800.webp",
];

/** That example, with fields of its schema. */
export const flux3References: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3-image",
  body: {
    prompt: "Turn Image 1 in the Style of Image 2",
    images: [...FLUX3_IMAGES],
    resolution: "2k",
    safety_tolerance: 2,
    grounding: false,
    user: "user-42",
  },
};

/** FLUX.1 Fill [pro], its image and its mask as base64. */
export const fill: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-pro-1.0-fill",
  body: {
    image: PNG,
    mask: PNG,
    prompt: "A red balloon",
    steps: 50,
    guidance: 60,
    prompt_upsampling: false,
    seed: 7,
    output_format: "jpeg",
    safety_tolerance: 2,
  },
};

/** FLUX1.1 [pro] Ultra with an image prompt. */
export const ultra: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-pro-1.1-ultra",
  body: {
    prompt: "A lighthouse in the style of the image",
    image_prompt: JPEG,
    image_prompt_strength: 0.1,
    aspect_ratio: "16:9",
    raw: false,
    prompt_upsampling: true,
  },
};

/** FLUX 3.1 Image's local edit of image 1 with a reference and a mask, with fields of its schema. */
export const flux31: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3.1-image",
  body: {
    prompt: "Put the lamp of image 2 on the table of image 1",
    images: ["https://example.com/room.png", "https://example.com/lamp.png"],
    mask: PNG,
    resolution: "4MP",
    output_format: "png",
    mode: "quality",
    grounding: "off",
    webhook_url: "https://hooks.example.com/bfl",
    user: "user-42",
  },
};

/** FLUX 3 Video from a prompt alone, after `Flux3VideoT2VInputs`. */
export const flux3Video: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3-video",
  body: {
    mode: "t2v",
    prompt: "A lighthouse at dawn, waves breaking below",
    duration: 8,
    aspect_ratio: "16:9",
    resolution: "fhd",
    generate_audio: false,
    safety_tolerance: 2,
    user: "user-42",
  },
};

/** FLUX 3 Video from a first and a last frame, after `Flux3VideoI2VInputs`. */
export const flux3Frames: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3-video",
  body: {
    mode: "i2v",
    prompt: "The door opens",
    keyframes: ["https://example.com/closed.png", "https://example.com/open.png"],
    duration: 5,
  },
};

/** FLUX 3 Video that continues a video, after `Flux3VideoV2VInputs`. */
export const flux3Extend: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3-video",
  body: {
    mode: "v2v",
    prompt: "The car drives on into the fog",
    start_video: "https://example.com/drive.mp4",
    duration: 6,
  },
};

/** FLUX 3 Video with its frames at the seconds that the request sets, and a duration of `auto`. */
export const flux3Timed: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-3-video",
  body: {
    mode: "i2v",
    prompt: "A flower opens",
    keyframes: [
      [0, "https://example.com/bud.png"],
      [3.5, "https://example.com/bloom.png"],
    ],
    duration: "auto",
  },
};

/** An edit of a video, after `Flux3VideoVE2VNamedInputs`. */
export const videoEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-tools/video-edit-v1",
  body: { prompt: "Make it snow", video: "https://example.com/street.mp4", safety_tolerance: 2 },
};

/** An upscale of a video, after `Flux3VideoUpscaleInputs`. */
export const videoUpscale: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/flux-tools/video-upscale-v1",
  body: {
    input_video: "https://example.com/clip.mp4",
    upscale_factor: 2,
    creativity: 0,
    webhook_url: "https://hooks.example.com/bfl",
  },
};

/** The id of a task, and the regional URL that BFL answers with for polling it. */
export const TASK_ID = "4c0f6c4b-7a7e-4b8e-9d3c-2f1e0a9b8c7d";
export const POLLING_URL = `https://api.eu2.bfl.ai/v1/get_result?id=${TASK_ID}`;

/** The start of a task, after `AsyncResponse`. */
export const start: AiHttpResponse = {
  status: 200,
  body: { id: TASK_ID, polling_url: POLLING_URL, cost: 3, input_mp: 0, output_mp: 1.17 },
};

/**
 * The start of a task with a webhook, after `AsyncWebhookResponse`, with the status that BFL's
 * page of FLUX 3.1 Image gives it: "submit returns `status: "processing"` without a
 * `polling_url`".
 */
export const webhookStart: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    status: "processing",
    webhook_url: "https://hooks.example.com/bfl",
    cost: 3,
  },
};

/** A poll's answer, after `ResultResponse`, in a status. */
function polled(status: string, fields: Record<string, unknown> = {}): AiHttpResponse {
  return {
    status: 200,
    body: {
      id: TASK_ID,
      status,
      result: null,
      progress: null,
      details: null,
      preview: null,
      ...fields,
    },
  };
}

export const pending = polled("Pending");
export const reasoning = polled("Reasoning", { progress: 0.1 });
export const generating = polled("Generating", { progress: 0.6 });
/** A task that is ready, its sample a signed URL on a delivery host, with its settled cost. */
export const ready = polled("Ready", {
  result: {
    sample: `https://delivery-eu2.bfl.ai/results/ab/${TASK_ID}/sample.png?se=2026-11-28T10%3A10%3A00Z&sig=abc`,
  },
  cost: 3,
});
/** The guide's example of a moderated request. */
export const requestModerated: AiHttpResponse = {
  status: 200,
  body: {
    id: "your-task-id",
    status: "Request Moderated",
    result: null,
    progress: null,
    details: { "Moderation Reasons": ["Violence", "Sexual Content", "Self Harm"] },
    preview: null,
  },
};
export const contentModerated = polled("Content Moderated", {
  details: { "Moderation Reasons": ["Sexual Content"] },
});
/** A video task that is ready, its sample an MP4, as BFL's video endpoints answer. */
export const readyVideo = polled("Ready", {
  result: {
    sample: `https://delivery-eu2.bfl.ai/results/ab/${TASK_ID}/sample.mp4?se=2026-12-05T10%3A10%3A00Z&sig=abc`,
  },
  cost: 12,
});
export const error = polled("Error");
/**
 * A poll of a task that failed, as BFL's FLUX 3 guide says: "A failed task can come back as HTTP
 * `503` with a normal JSON body."
 */
export const failedWith503: AiHttpResponse = { ...polled("Error"), status: 503 };
export const failed = polled("Failed");
export const noCard = polled("No Card Generated");
export const notFound = polled("Task not found");
/** A status that BFL may add, which the reader doesn't know. */
export const unknownStatus = polled("Upscaling", { progress: 0.9 });

/** A validation error, after `HTTPValidationError`. */
export const validationError = {
  status: 422,
  body: {
    detail: [
      { loc: ["body", "width"], msg: "Input should be a multiple of 16", type: "multiple_of" },
    ],
  },
};

/** An error of the shape `{ detail }` with text. */
export const creditsError = { status: 402, body: { detail: "Insufficient credits" } };
