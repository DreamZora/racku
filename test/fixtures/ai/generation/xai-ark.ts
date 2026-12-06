/**
 * Fixtures of xAI's images and videos, `xai.images` and `xai.videos`, and of Seedream and Seedance
 * on Volcengine Ark and BytePlus ModelArk, `ark.images` and `ark.videos`: the verbatim examples of
 * the vendors' references and guides where they give them, completed where they elide values, and
 * their documented fields otherwise. xAI's HTTP error bodies take its own shape, `{ code, error }`,
 * as xAI's SDK `@grok/sdk` 0.2.13 reads them, or OpenAI's; Seedance's are unverified, and take the
 * shape of OpenAI's, as the decision says.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
 */
import type { AiHttpRequest, AiHttpResponse } from "racku/ai";

/** A PNG of one pixel and a WAV without samples, as base64. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

// --- xai.images -------------------------------------------------------------------------------

/** The reference's example of a generation. */
export const xaiGeneration: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: {
    model: "grok-imagine-image-2.0",
    prompt: "A collage of London landmarks in a stenciled street‑art style",
  },
};

/** A generation with every field that maps, and fields of xAI's own. */
export const xaiFullGeneration: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: {
    model: "grok-imagine-image-2.0",
    prompt: "A futuristic city skyline at night",
    n: 4,
    aspect_ratio: "19.5:9",
    resolution: "2k",
    quality: "low",
    response_format: "b64_json",
    user: "user-42",
    storage_options: { filename: "skyline.jpg", expires_after: 86400 },
  },
};

/** The reference's example of an edit with one image. */
export const xaiEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/edits",
  body: {
    model: "grok-imagine-image-2.0",
    prompt: "Render this as a pencil sketch with detailed shading",
    image: {
      url: "https://docs.x.ai/assets/api-examples/images/style-realistic.png",
      type: "image_url",
    },
  },
};

/** An edit with several images, which the prompt cites by position: a URL, bytes, and a file. */
export const xaiMultiEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/edits",
  body: {
    model: "grok-imagine-image-2.0",
    prompt: "Put the cat from <IMAGE_0> on the sofa from <IMAGE_1>, in the style of <IMAGE_2>",
    images: [
      { url: "https://example.com/cat.jpg" },
      { url: `data:image/png;base64,${PNG}` },
      { file_id: "file-8f2c1d" },
    ],
    aspect_ratio: "1:1",
    n: 2,
  },
};

/** The guide's deferred generation. */
export const xaiDeferred: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/images/generations",
  body: { model: "grok-imagine-image-2.0", prompt: "A serene Japanese garden", deferred: true },
};

/** An answer that comes at once, with URLs as the reference's example has them, and usage. */
export const xaiAnswer: AiHttpResponse = {
  status: 200,
  body: {
    data: [
      { url: "https://imgen.x.ai/xai-imgen/xai-tmp-imgen-1.jpeg", mime_type: "image/jpeg" },
      { url: "https://imgen.x.ai/xai-imgen/xai-tmp-imgen-2.jpeg", mime_type: "image/jpeg" },
    ],
    usage: {
      cost_in_usd_ticks: 800000000,
      input_tokens: 14,
      input_tokens_details: { cached_tokens: 0, image_tokens: 0, text_tokens: 14 },
      output_tokens: 2210,
      output_tokens_details: { image_tokens: 2048, reasoning_tokens: 96, text_tokens: 66 },
      total_tokens: 2224,
    },
  },
};

/** An answer with base64, and the file it was stored as. */
export const xaiBase64Answer: AiHttpResponse = {
  status: 200,
  body: {
    data: [
      {
        b64_json: PNG,
        mime_type: "image/png",
        file_output: { file_id: "file-77aa", filename: "garden.png" },
      },
    ],
    usage: { cost_in_usd_ticks: 400000000 },
  },
};

const REQUEST_ID = "e5b1b4d4-7b6a-4a0e-9c0d-7f3c7d8a1b2c";

/** The start of a deferred request, which reports `pending`, as the decision has it. */
export const xaiDeferredStart: AiHttpResponse = {
  status: 200,
  body: { request_id: REQUEST_ID, status: "pending" },
};

/** The guide's start of a deferred request, which reports its id alone. */
export const xaiDeferredId: AiHttpResponse = { status: 200, body: { request_id: REQUEST_ID } };

/** The guide's poll of a request that is still generating, which xAI answers with 202. */
export const xaiPending: AiHttpResponse = {
  status: 202,
  body: { request_id: REQUEST_ID, status: "pending" },
};

/** The reference's example of a poll that is done, with the guide's mime type. */
export const xaiDone: AiHttpResponse = {
  status: 200,
  body: {
    request_id: REQUEST_ID,
    status: "done",
    data: [{ url: "https://imgen.x.ai/xai-imgen/xai-tmp-imgen-3.jpeg", mime_type: "image/jpeg" }],
    usage: { total_tokens: 0, image_cost: 2000000 },
  },
};

/** A poll of a request that failed, which is a body, not an HTTP error. */
export const xaiFailed: AiHttpResponse = {
  status: 200,
  body: {
    request_id: REQUEST_ID,
    status: "failed",
    error: {
      code: "failed_precondition",
      message: "Image editing is not available for the selected model.",
    },
  },
};

/** A poll of a request that expired. */
export const xaiExpired: AiHttpResponse = {
  status: 200,
  body: { request_id: REQUEST_ID, status: "expired" },
};

// --- xai.videos -------------------------------------------------------------------------------

/** The reference's example of a generation. */
export const xaiVideoGeneration: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/videos/generations",
  body: {
    model: "grok-imagine-video-1.5",
    prompt: "A serene lake at sunrise with mist rolling over the water",
  },
};

/** A generation with a first and a last frame, keyframes between them, and fields of xAI's own. */
export const xaiVideoFrames: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/videos/generations",
  body: {
    model: "grok-imagine-video-1.5",
    prompt: "The flower blooms, then closes again",
    image: { url: "https://example.com/bud.jpg" },
    last_frame: { file_id: "file-closed-bud" },
    keyframes: [{ image: { url: "https://example.com/bloom.jpg" }, timestamp_s: 3 }],
    duration: 6,
    aspect_ratio: "16:9",
    resolution: "1080p",
    generate_audio: false,
    user: "user-42",
    output: { upload_url: "https://storage.example.com/bloom.mp4?sig=abc" },
  },
};

/** The guide's reference-to-video, with images, a clip of audio, and a preset voice. */
export const xaiVideoReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/videos/generations",
  body: {
    model: "grok-imagine-video-1.5",
    prompt:
      "<IMAGE_0> walks into the cafe from <IMAGE_1> and greets <AUDIO_1> in the voice of <AUDIO_0>",
    reference_images: [{ url: "https://example.com/hero.png" }, { file_id: "file-cafe" }],
    reference_audios: [{ url: `data:audio/wav;base64,${WAV}` }, { voice_id: "eve" }],
    duration: 10,
    resolution: "720p",
  },
};

/** The reference's example of an edit. */
export const xaiVideoEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/videos/edits",
  body: {
    model: "grok-imagine-video",
    prompt: "Give the woman a silver necklace",
    video: { url: "https://example.com/portrait.mp4" },
  },
};

/** The reference's example of an extension. */
export const xaiVideoExtension: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/videos/extensions",
  body: {
    prompt: "The camera slowly zooms out to reveal the city skyline",
    video: { url: "https://example.com/video.mp4" },
    model: "grok-imagine-video",
    duration: 6,
  },
};

/** The reference's example of the answer to a start. */
export const xaiVideoStart: AiHttpResponse = {
  status: 200,
  body: { request_id: "a3d1008e-4544-40d4-d075-11527e794e4a" },
};

/** A poll of a video that is being generated. */
export const xaiVideoPending: AiHttpResponse = {
  status: 200,
  body: { status: "pending", progress: 45, model: "grok-imagine-video-1.5" },
};

/** The reference's example of a poll that is done. */
export const xaiVideoDone: AiHttpResponse = {
  status: 200,
  body: {
    status: "done",
    video: {
      url: "https://vidgen.x.ai/xai-vidgen-bucket/xai-video-a3d1008e-4544-40d4-d075-11527e794e4a.mp4",
      duration: 6,
      respect_moderation: true,
    },
    model: "grok-imagine-video",
  },
};

/** A poll that is done, with its progress and usage. */
export const xaiVideoDoneFull: AiHttpResponse = {
  status: 200,
  body: {
    status: "done",
    progress: 100,
    model: "grok-imagine-video-1.5",
    video: {
      url: "https://vidgen.x.ai/xai-vidgen-bucket/xai-video-d97415a1.mp4",
      duration: 8,
      respect_moderation: true,
      file_output: { file_id: "file-video-1", filename: "lake.mp4" },
    },
    usage: { cost_in_usd_ticks: 6400000000, input_tokens: 21, output_tokens: 0, total_tokens: 21 },
  },
};

/** The guide's example of a poll that failed. */
export const xaiVideoFailed: AiHttpResponse = {
  status: 200,
  body: {
    status: "failed",
    error: {
      code: "invalid_argument",
      message: "Prompt cannot be empty. Please provide a prompt.",
    },
  },
};

/** A poll of a request that expired, which the guides' polling loops expect. */
export const xaiVideoExpired: AiHttpResponse = { status: 200, body: { status: "expired" } };

/** A poll of a video that xAI's moderation withheld: done, without its URL. */
export const xaiVideoWithheld: AiHttpResponse = {
  status: 200,
  body: {
    status: "done",
    progress: 100,
    model: "grok-imagine-video-1.5",
    video: { url: "", duration: 8, respect_moderation: false },
  },
};

// --- ark.images (Seedream) --------------------------------------------------------------------

/** Volcengine's example of a layer decomposition, with a tier for its size. */
export const seedreamTier: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: "/images/generations",
  body: {
    model: "doubao-seedream-5-5-261028",
    prompt:
      "将图片进行精确图层分离，需分离的文字坐标为<bbox>180 64 812 198</bbox>；鹦鹉的坐标为<bbox>347 305 642 997</bbox>。",
    image:
      "https://arkdocs.tos-cn-beijing.volces.com/images/image-generation/seedream_50_pro_layer_input.png",
    layer_decomposition: true,
    size: "2K",
    output_format: "jpeg",
    response_format: "url",
    watermark: true,
  },
};

/** A generation from two references, with exact dimensions and every other field that maps. */
export const seedreamPixels: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: "/images/generations",
  body: {
    model: "dola-seedream-5-5-261028",
    prompt: "Put the product from Image 1 on the table from Image 2",
    image: ["https://example.com/product.png", `data:image/png;base64,${PNG}`],
    size: "2880x1440",
    output_format: "png",
    background: "transparent",
    watermark: false,
    safety_identifier: "user-42",
    response_format: "b64_json",
    optimize_prompt_options: { mode: "standard" },
  },
};

/** BytePlus's example of a sequential generation, with the values it elides filled in. */
export const seedreamSequential: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: "/images/generations",
  body: {
    model: "seedream-5-0-260128",
    prompt: "Four storyboard frames of the fox from the image crossing a snowy forest",
    image: "https://example.com/fox.png",
    sequential_image_generation: "auto",
    sequential_image_generation_options: { max_images: 4 },
    size: "2K",
    stream: true,
    output_format: "png",
    watermark: true,
  },
};

/** Volcengine's example of the answer to a layer decomposition. */
export const seedreamLayers: AiHttpResponse = {
  status: 200,
  body: {
    model: "doubao-seedream-5-5-261028",
    created: 1784696685,
    data: [
      { url: "https://...", size: "2048x2048", output_format: "jpeg", z_index: 0 },
      {
        url: "https://...",
        size: "1273x265",
        output_format: "png",
        z_index: 1,
        bounding_box: { absolute: [383, 120, 1655, 384], normalized: [187, 59, 808, 188] },
        name: "Seedream标题文字",
        description: "黄色大号衬线字体的Seedream标题文字",
      },
    ],
    usage: { input_images: 1, generated_images: 8, output_tokens: 23107, total_tokens: 23107 },
  },
};

/** The answer to a sequential generation in which one image failed moderation alone. */
export const seedreamSequentialAnswer: AiHttpResponse = {
  status: 200,
  body: {
    model: "seedream-5-0-260128",
    created: 1757396757,
    data: [
      { url: "https://ark-content.example.com/fox-1.png", size: "2496x1664" },
      {
        error: {
          code: "OutputImageSensitiveContentDetected",
          message: "The request failed because the output image may contain sensitive information.",
        },
      },
      { b64_json: PNG, size: "2496x1664" },
    ],
    usage: { generated_images: 2, output_tokens: 32448, total_tokens: 32448 },
  },
};

/** An answer without images, with the error at the top level. */
export const seedreamFailed: AiHttpResponse = {
  status: 200,
  body: {
    model: "dola-seedream-5-5-261028",
    created: 1784696700,
    error: {
      code: "OutputImageSensitiveContentDetected",
      message: "The request failed because the output image may contain sensitive information.",
    },
  },
};

// --- ark.videos (Seedance) --------------------------------------------------------------------

const TASKS = "/contents/generations/tasks";

/** BytePlus's example of an image to video, whose image has no role. */
export const seedanceFirstFrame: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: TASKS,
  body: {
    model: "dreamina-seedance-2-5-260628",
    content: [
      {
        type: "text",
        text: "A girl holding a fox, the girl opens her eyes and gently looks at the camera, the fox is held gently, the camera slowly pulls back, the wind blows through the hair of the girl, and the sound of the wind can be heard.",
      },
      {
        type: "image_url",
        image_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/i2v_foxrgirl.png",
        },
      },
    ],
    generate_audio: true,
    ratio: "adaptive",
    duration: 5,
    watermark: true,
  },
};

/** BytePlus's example of a first and a last frame. */
export const seedanceFrames: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: TASKS,
  body: {
    model: "dreamina-seedance-2-5-260628",
    content: [
      {
        type: "text",
        text: "The girl in the frame says “Cheese” to the camera, with a 360-degree orbiting camera shot",
      },
      {
        type: "image_url",
        image_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/seepro_first_frame.jpeg",
        },
        role: "first_frame",
      },
      {
        type: "image_url",
        image_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/seepro_last_frame.jpeg",
        },
        role: "last_frame",
      },
    ],
    generate_audio: true,
    ratio: "adaptive",
    duration: 5,
    watermark: true,
  },
};

/** BytePlus's example of references, two images, a video, and audio, with its prompt shortened. */
export const seedanceReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: TASKS,
  body: {
    model: "dreamina-seedance-2-0-260128",
    content: [
      {
        type: "text",
        text: "Use the first-person POV framing from Video 1 throughout, and use Audio 1 as the background music throughout. The opening frame is Image 1, and the final frame freezes on Image 2.",
      },
      {
        type: "image_url",
        image_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/r2v_tea_pic1.jpg",
        },
        role: "reference_image",
      },
      {
        type: "image_url",
        image_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/r2v_tea_pic2.jpg",
        },
        role: "reference_image",
      },
      {
        type: "video_url",
        video_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/videos/video-generation/r2v_tea_video1.mp4",
        },
        role: "reference_video",
      },
      {
        type: "audio_url",
        audio_url: {
          url: "https://arkdocs-en.tos-ap-southeast-1.volces.com/audio/video-generation/r2v_tea_audio1.mp3",
        },
        role: "reference_audio",
      },
    ],
    generate_audio: true,
    ratio: "16:9",
    duration: 11,
    watermark: true,
  },
};

/** An extension of a video from Ark's assets, with every field that maps, and fields of its own. */
export const seedanceExtend: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: TASKS,
  body: {
    model: "dreamina-seedance-2-5-260628",
    content: [
      { type: "text", text: "Extend Video 1 forward: the train leaves the station at dusk" },
      {
        type: "video_url",
        video_url: { url: "asset://asset-20261128-train" },
        role: "reference_video",
      },
      {
        type: "image_url",
        image_url: { url: `data:image/png;base64,${PNG}` },
        role: "reference_image",
      },
      {
        type: "audio_url",
        audio_url: { url: `data:audio/wav;base64,${WAV}` },
        role: "reference_audio",
      },
    ],
    omni_reference_task_type: "extend",
    resolution: "1080p",
    ratio: "adaptive",
    duration: 8,
    seed: 11,
    generate_audio: false,
    watermark: false,
    output_format: "mov",
    callback_url: "https://hooks.example.com/seedance",
    safety_identifier: "user-42",
    return_last_frame: true,
    execution_expires_after: 3600,
    priority: 5,
  },
};

/** An edit, whose duration is the model's choice, -1, which the form has no value for. */
export const seedanceEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: TASKS,
  body: {
    model: "dreamina-seedance-2-5-260628",
    content: [
      { type: "text", text: "Replace the red car in Video 1 with a blue bicycle" },
      {
        type: "video_url",
        video_url: { url: "https://example.com/street.mp4" },
        role: "reference_video",
      },
    ],
    omni_reference_task_type: "edit",
    ratio: "adaptive",
    duration: -1,
  },
};

/** A final video from a draft, whose content item the form has no type for. */
export const seedanceDraft: AiHttpRequest = {
  method: "POST",
  prefix: "/v3",
  path: TASKS,
  body: {
    model: "dreamina-seedance-2-5-260628",
    content: [{ type: "draft_task", draft_task: { id: "cgt-20261127-draft" } }],
    resolution: "1080p",
    watermark: false,
  },
};

const TASK_ID = "cgt-20261128093015-7xq2z";

/** The answer to a start, its id alone. */
export const seedanceStart: AiHttpResponse = { status: 200, body: { id: TASK_ID } };

/** A poll of a task in the queue. */
export const seedanceQueued: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    model: "dreamina-seedance-2-5-260628",
    status: "queued",
    created_at: 1795080615,
    updated_at: 1795080615,
    resolution: "720p",
    ratio: "adaptive",
    duration: 5,
    framespersecond: 24,
    service_tier: "default",
    execution_expires_after: 172800,
  },
};

/** A poll of a task that runs. */
export const seedanceRunning: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    model: "dreamina-seedance-2-5-260628",
    status: "running",
    created_at: 1795080615,
    updated_at: 1795080640,
    resolution: "720p",
    ratio: "adaptive",
    duration: 5,
  },
};

/** BytePlus's example of a poll of a task that succeeded. */
export const seedanceSucceeded: AiHttpResponse = {
  status: 200,
  body: {
    id: "cgt-2025****",
    model: "dreamina-seedance-2-5-260628",
    status: "succeeded",
    content: {
      video_url: "https://ark-content-generation-ap-southeast-1.tos-ap-southeast-1.volces.com/****",
    },
    usage: { completion_tokens: 246840, total_tokens: 246840 },
    created_at: 1765510475,
    updated_at: 1765510559,
    seed: 58944,
    resolution: "1080p",
    ratio: "16:9",
    duration: 5,
    framespersecond: 24,
    service_tier: "default",
    execution_expires_after: 172800,
  },
};

/** A poll of a task that succeeded, with the last frame it was asked for. */
export const seedanceLastFrame: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    model: "dreamina-seedance-2-5-260628",
    status: "succeeded",
    content: {
      video_url: "https://ark-content.example.com/train.mov",
      last_frame_url: "https://ark-content.example.com/train-last.jpeg",
    },
    error: null,
    usage: { completion_tokens: 410400, total_tokens: 410400 },
    created_at: 1795080615,
    updated_at: 1795080790,
    duration: 8,
    framespersecond: 24,
    resolution: "1080p",
    ratio: "16:9",
    generate_audio: false,
    output_format: "mov",
    safety_identifier: "user-42",
  },
};

/** A poll of a task that moderation failed. */
export const seedanceFailed: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    model: "dreamina-seedance-2-5-260628",
    status: "failed",
    error: {
      code: "OutputVideoSensitiveContentDetected",
      message: "The request failed because the output video may contain sensitive information.",
    },
    created_at: 1795080615,
    updated_at: 1795080700,
  },
};

/** A poll of a task that was cancelled in the queue. */
export const seedanceCancelled: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    model: "dreamina-seedance-2-5-260628",
    status: "cancelled",
    created_at: 1795080615,
    updated_at: 1795080620,
  },
};

/** A poll of a task that didn't end within its `execution_expires_after`. */
export const seedanceExpired: AiHttpResponse = {
  status: 200,
  body: {
    id: TASK_ID,
    model: "dreamina-seedance-2-5-260628",
    status: "expired",
    created_at: 1795080615,
    updated_at: 1795084215,
    execution_expires_after: 3600,
  },
};

// --- Errors -----------------------------------------------------------------------------------

/**
 * An error of xAI in its own shape: the message in `error`, beside its `code`, as xAI's SDK reads
 * them. The values are the fixture's own, since xAI's reference shows no error body.
 */
export const xaiError = {
  status: 400,
  body: {
    code: "Client specified an invalid argument",
    error: "Unsupported aspect ratio 7:3",
  },
};

/** An error of xAI in OpenAI's shape, which xAI's SDK reads too. */
export const xaiOpenAiError = {
  status: 400,
  body: {
    error: {
      message: "Unsupported aspect ratio 7:3",
      type: "invalid_request_error",
      param: "aspect_ratio",
      code: "invalid_argument",
    },
  },
};

/** xAI's overload, `529`, in its own shape; the values are the fixture's own. */
export const xaiOverloaded = {
  status: 529,
  body: { code: "Service overloaded", error: "The service is overloaded, try again later" },
};

/** Ark's moderation of a prompt, in OpenAI's shape with Ark's type and code. */
export const arkModerationError = {
  status: 400,
  body: {
    error: {
      code: "InputTextSensitiveContentDetected",
      message:
        "The request failed because the input text may contain sensitive information.Request ID: 021795080615",
      param: "",
      type: "BadRequest",
    },
  },
};

/** Ark's limit of requests per minute. */
export const arkRateLimitError = {
  status: 429,
  body: {
    error: {
      code: "RateLimitExceeded.EndpointRPMExceeded",
      message:
        "The Requests Per Minute (RPM) limit of the associated endpoint for your account has been exceeded. Request ID: 021795080616",
      param: "",
      type: "TooManyRequests",
    },
  },
};
