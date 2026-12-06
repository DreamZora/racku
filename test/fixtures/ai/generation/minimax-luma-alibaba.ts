/**
 * Fixtures of MiniMax's video generation, version 2 (`minimax.videos`), Luma's Agents API
 * (`luma.generations`), and Wan on Alibaba Cloud Model Studio (`alibaba.videos`), after their
 * API references and guides, as the decision's Evidence names them. The examples of those
 * documents are kept as they are, and fields of the vendors' own are added where they show what
 * the readers keep.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#tests
 */
import type { AiHttpRequest, AiHttpResponse } from "racku/ai";

/** A PNG of one pixel, as base64. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// --- MiniMax ----------------------------------------------------------------------------------

/** MiniMax's id of the task in its examples. */
export const MINIMAX_ID = "424010985738629";

/** The reference's example of a text-to-video request. */
export const minimaxText: AiHttpRequest = {
  method: "POST",
  prefix: "/v2",
  path: "/video_generation",
  body: {
    model: "MiniMax-H3",
    content: [{ type: "text", text: "A boy playing basketball by the sea" }],
    resolution: "2K",
    duration: 5,
    ratio: "16:9",
  },
};

/** The reference's example of a silent video. */
export const minimaxSilent: AiHttpRequest = {
  method: "POST",
  prefix: "/v2",
  path: "/video_generation",
  body: {
    model: "MiniMax-H3",
    content: [{ type: "text", text: "A small paper boat drifts across a calm pond." }],
    resolution: "768P",
    duration: 6,
    ratio: "4:3",
    generate_audio: false,
  },
};

/**
 * The reference's image-to-video example with a last frame as a data URL, a callback, the
 * watermark, the flat answers, and the prompt expansion of MiniMax's own.
 */
export const minimaxFrames: AiHttpRequest = {
  method: "POST",
  prefix: "/v2",
  path: "/video_generation",
  body: {
    model: "MiniMax-H3-Max",
    content: [
      {
        type: "text",
        text: "Pull focus to the people in the background and add more steam to the ramen bowl.",
      },
      {
        type: "image_url",
        image_url: { url: "https://cdn.hailuoai.com/prod/hailuo_demo/inputs/first.png" },
        role: "first_frame",
      },
      {
        type: "image_url",
        image_url: { url: `data:image/png;base64,${PNG}` },
        role: "last_frame",
      },
    ],
    resolution: "768P",
    duration: 6,
    ratio: "adaptive",
    generate_audio: true,
    aigc_watermark: true,
    callback_url: "https://example.com/minimax/callback",
    response_format: "flat",
    extra: { prompt_expansion_mode: "quality" },
  },
};

/**
 * The reference's reference-to-video example, with a reference image as a file of MiniMax's,
 * and an item's field that MiniMax may add.
 */
export const minimaxReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v2",
  path: "/video_generation",
  body: {
    model: "MiniMax-H3",
    content: [
      {
        type: "text",
        text: "Character speaks: Follow the wind, live free. Voice timbre follows reference audio 1.",
      },
      {
        type: "video_url",
        video_url: { url: "https://cdn.hailuoai.com/prod/hailuo_demo/inputs/video1.mp4" },
        role: "reference_video",
      },
      {
        type: "audio_url",
        audio_url: { url: "https://cdn.hailuoai.com/prod/hailuo_demo/inputs/audio1.mp3" },
        role: "reference_audio",
      },
      {
        type: "image_url",
        image_url: { url: "mm_file://304188934406242", detail: "high" },
        role: "reference_image",
        weight: 0.5,
      },
    ],
    resolution: "2K",
    duration: 5,
    ratio: "adaptive",
  },
};

/** An image without a role, which MiniMax reads as the first frame. */
export const minimaxBareImage: AiHttpRequest = {
  method: "POST",
  prefix: "/v2",
  path: "/video_generation",
  body: {
    model: "MiniMax-H3",
    content: [
      { type: "text", text: "The kite rises over the dunes" },
      { type: "image_url", image_url: { url: "https://example.com/kite.jpg" } },
    ],
    resolution: "768P",
    duration: 6,
  },
};

/** The start's answer. */
export const minimaxStart: AiHttpResponse = { status: 200, body: { task_id: MINIMAX_ID } };

/** The reference's example of a poll of a task that succeeded. */
export const minimaxSucceeded: AiHttpResponse = {
  status: 200,
  body: {
    task: {
      id: MINIMAX_ID,
      model: "MiniMax-H3",
      status: "succeeded",
      created_at: 1785125529,
      updated_at: 1785125946,
      content: {
        url: "https://video-product.cdn.minimax.io/inference_output/rollout/2026-07-27/6c68f487-4b33-48cb-8c92-1631f63f6682/output.mp4",
      },
      resolution: "2K",
      duration: 5,
      usage: {
        total_seconds: 5,
        input_seconds: 0,
        output_seconds: 5,
        input_image_count: 1,
        input_audio_seconds: 6,
        total_tokens: 273890,
        prompt_tokens: 13500,
        completion_tokens: 260390,
      },
      ratio: "16:9",
      task_type: "generation",
      modality: "video",
    },
  },
};

/** The reference's example of the same poll, flat. */
export const minimaxFlat: AiHttpResponse = {
  status: 200,
  body: {
    id: MINIMAX_ID,
    model: "MiniMax-H3",
    status: "succeeded",
    created_at: 1785125529,
    updated_at: 1785125946,
    content: { url: "https://cdn.hailuoai.com/prod/hailuo_demo/outputs/final.mp4" },
    resolution: "2K",
    duration: 5,
    usage: {
      total_seconds: 5,
      input_seconds: 0,
      output_seconds: 5,
      input_image_count: 1,
      input_audio_seconds: 6,
      total_tokens: 273890,
      prompt_tokens: 13500,
      completion_tokens: 260390,
    },
    ratio: "16:9",
    task_type: "generation",
    modality: "video",
  },
};

/** The reference's example of a task that failed, its description refused by moderation. */
export const minimaxFailed: AiHttpResponse = {
  status: 200,
  body: {
    task: {
      id: "424010985738630",
      model: "MiniMax-H3",
      status: "failed",
      error: { code: "1026", message: "video description contains sensitive content" },
      created_at: 1785125529,
      updated_at: 1785125700,
      resolution: "2K",
      duration: 5,
      usage: {},
      ratio: "16:9",
      task_type: "generation",
      modality: "video",
    },
  },
};

/**
 * A poll of a task in a status, nested in `task` or flat, after the reference's examples: the
 * video of a task that succeeded, and the error of one that failed.
 */
export function minimaxPoll(status: string, flat: boolean): AiHttpResponse {
  const task: Record<string, unknown> = {
    id: MINIMAX_ID,
    model: "MiniMax-H3",
    status,
    created_at: 1785125529,
    updated_at: 1785125600,
    resolution: "768P",
    duration: 6,
    ratio: "16:9",
    task_type: "generation",
    modality: "video",
  };
  if (status === "succeeded") task.content = { url: "https://example.com/minimax/out.mp4" };
  if (status === "failed") task.error = { code: "1000", message: "unknown error" };
  return { status: 200, body: flat ? task : { task } };
}

/** The reference's example of an invalid request. */
export const minimaxBadRequest = {
  status: 400,
  body: {
    type: "error",
    error: {
      type: "bad_request_error",
      message:
        "invalid params, content must include a non-empty text item (prompt is required) (2013)",
      http_code: "400",
    },
    request_id: "021785229015510a2c883cf675b9804d",
  },
};

/** The reference's example of sensitive content, which MiniMax answers with 422. */
export const minimaxSensitive = {
  status: 422,
  body: {
    type: "error",
    error: {
      type: "unprocessable_entity_error",
      message: "video description contains sensitive content (1026)",
      http_code: "422",
    },
    request_id: "021785229015510a2c883cf675b9804d",
  },
};

/** The reference's example of a rate limit. */
export const minimaxRateLimit = {
  status: 429,
  body: {
    type: "error",
    error: {
      type: "rate_limit_error",
      message: "rate limit, please retry later (1002)",
      http_code: "429",
    },
    request_id: "021785229015510a2c883cf675b9804d",
  },
};

// --- Luma -------------------------------------------------------------------------------------

/** Luma's id of the generation in its examples. */
export const LUMA_ID = "d290f1ee-6c54-4b01-90e6-d701748f0851";

/** The guide's example of a video. */
export const lumaVideo: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "ray-3.2",
    type: "video",
    prompt: "A slow dolly shot through a misty greenhouse at sunrise",
    aspect_ratio: "16:9",
    video: { resolution: "720p", duration: "5s" },
  },
};

/** A video between two frames, one a URL and one bytes, with an end user and fields of Luma's own. */
export const lumaFrames: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "ray-3.2",
    type: "video",
    prompt: "The paper crane unfolds into a map",
    aspect_ratio: "21:9",
    user_id: "user-42",
    video: {
      resolution: "1080p",
      duration: "5s",
      start_frame: { url: "https://example.com/crane.jpg" },
      end_frame: { data: PNG, media_type: "image/png" },
      hdr: false,
    },
    web_search: false,
  },
};

/** The editing guide's video edit of a hosted video. */
export const lumaEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "ray-3.2",
    type: "video_edit",
    prompt: "Transform the scene into moonlit 35mm film footage",
    source: { url: "https://example.com/source.mp4", media_type: "video/mp4" },
    video: { resolution: "720p", edit: { strength: "flex_2" } },
  },
};

/** The editing guide's video edit of an earlier generation, which no media holds. */
export const lumaEditOfGeneration: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "ray-3.2",
    type: "video_edit",
    prompt: "Transform the scene into moonlit 35mm film footage",
    source: { generation_id: LUMA_ID },
    video: { resolution: "720p", edit: { auto_controls: true } },
  },
};

/** The reframing of a video, a type that the form doesn't know. */
export const lumaReframe: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "ray-3.2",
    type: "video_reframe",
    prompt: "Keep the dancer centered",
    source: { url: "https://example.com/dance.mp4", media_type: "video/mp4" },
    aspect_ratio: "9:16",
    video: {
      resolution: "720p",
      source_position: { x_norm: 0, y_norm: 0.1, w_norm: 1, h_norm: 0.8 },
    },
  },
};

/** The error guide's example of an image, with the format and the style of Luma's own. */
export const lumaImage: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "uni-1",
    type: "image",
    prompt:
      "A glass of iced coffee on a marble countertop, morning light streaming through a window",
    aspect_ratio: "16:9",
    output_format: "png",
    style: "auto",
  },
};

/** An edit of an uploaded image, as its source, with a reference image that guides it. */
export const lumaImageEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    model: "uni-1",
    type: "image_edit",
    prompt: "Make the sky purple",
    source: { file_id: "a1b2c3d4-e5f6-7890-abcd-ef0123456789" },
    image_ref: [{ url: "https://example.com/style.jpg" }],
  },
};

/**
 * A new image from references, which guide it and make no edit, one by URL and one as bytes, in
 * the output format of Luma's that the form maps, and without a model, for Luma's default.
 */
export const lumaImageReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/generations",
  body: {
    type: "image",
    prompt: "The product on a beach at golden hour, lit as in the references",
    image_ref: [{ url: "https://example.com/product.jpg" }, { data: PNG, media_type: "image/png" }],
    output_format: "jpeg",
  },
};

/** The guide's answer to the start of a video. */
export const lumaStart: AiHttpResponse = {
  status: 201,
  body: {
    id: LUMA_ID,
    type: "video",
    state: "queued",
    model: "ray-3.2",
    created_at: "2026-05-26T12:00:00Z",
    output: [],
    failure_reason: null,
    failure_code: null,
  },
};

/** The error guide's poll of a generation that is processing. */
export const lumaProcessing: AiHttpResponse = {
  status: 200,
  body: {
    id: LUMA_ID,
    type: "image",
    state: "processing",
    model: "uni-1",
    created_at: "2026-04-08T12:00:00Z",
    output: [],
    failure_reason: null,
    failure_code: null,
  },
};

/** The guide's video, completed, with the usage, team, and end user that the reference lists. */
export const lumaCompleted: AiHttpResponse = {
  status: 200,
  body: {
    id: LUMA_ID,
    type: "video",
    state: "completed",
    model: "ray-3.2",
    created_at: "2019-12-27T18:11:19.117Z",
    output: [
      {
        type: "video",
        url: "https://storage.example.com/generations/d290f1ee/output.mp4?X-Amz-Expires=3600",
      },
    ],
    failure_reason: null,
    failure_code: null,
    usage: { credits_charged: 40 },
    team: { id: "182bd5e5-6e1a-4fe4-a799-aa6d9a6ab26e", name: "Studio" },
    user_id: null,
  },
};

/** The error guide's completed image, and an output of a type that the form doesn't know. */
export const lumaImageCompleted: AiHttpResponse = {
  status: 200,
  body: {
    id: LUMA_ID,
    type: "image",
    state: "completed",
    model: "uni-1",
    created_at: "2026-04-08T12:00:00Z",
    output: [
      {
        type: "image",
        url: "https://storage.example.com/generations/d290f1ee/output.png?X-Amz-Expires=3600",
      },
      { type: "exr", url: "https://storage.example.com/generations/d290f1ee/output.exr" },
    ],
    failure_reason: null,
    failure_code: null,
  },
};

/** The error guide's failed generation. */
export const lumaFailed: AiHttpResponse = {
  status: 200,
  body: {
    id: LUMA_ID,
    type: "image",
    state: "failed",
    model: "uni-1",
    created_at: "2026-04-08T12:00:00Z",
    output: [],
    failure_reason: "Description of what went wrong",
    failure_code: "generation_failed",
  },
};

/** A generation that Luma's moderation refused, with a reason that the error guide lists. */
export const lumaModerated: AiHttpResponse = {
  status: 200,
  body: {
    id: LUMA_ID,
    type: "image",
    state: "failed",
    model: "uni-1",
    created_at: "2026-04-08T12:00:00Z",
    output: [],
    failure_reason: "Generation output was flagged by our content moderation system.",
    failure_code: "content_moderated",
  },
};

/** The error guide's unknown model. */
export const lumaUnknownModel = { status: 400, body: { detail: "Unknown model: super-model-v9" } };

/** The error guide's input refused by moderation at dispatch. */
export const lumaArtifactModerated = {
  status: 422,
  body: {
    detail: "Input artifact was rejected by moderation: <input id>",
    error: {
      code: "USER.ARTIFACT.MODERATED",
      user_message: "Input artifact was rejected by moderation: <input id>",
      retry: false,
      reason: "Input artifact was rejected by moderation: <input id>",
    },
  },
};

/** The error guide's unavailable service. */
export const lumaUnavailable = {
  status: 503,
  body: {
    detail: "The service is temporarily unavailable. Please try again.",
    error: {
      code: "TRANSIENT.SERVICE.UNAVAILABLE",
      user_message: "The service is temporarily unavailable. Please try again.",
      retry: true,
      reason: "The service is temporarily unavailable. Please try again.",
    },
  },
};

// --- Alibaba ----------------------------------------------------------------------------------

/** The protocol header that every request of Model Studio's video synthesis has. */
const ASYNC = { "x-dashscope-async": "enable" };

/** The reference's example of Wan 2.7's text-to-video, with a negative prompt. */
export const wanText: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan2.7-t2v-2026-06-12",
    input: { prompt: "一只小猫在月光下奔跑", negative_prompt: "花朵" },
    parameters: { resolution: "720P", ratio: "16:9" },
  },
};

/**
 * After the reference's example of Wan 2.7's video edits, which swaps an outfit: the video to
 * edit, an item of the type `video`, and a reference image.
 */
export const wanEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan2.7-videoedit",
    input: {
      prompt: "将视频中女孩的衣服替换为图片中的衣服",
      media: [
        {
          type: "video",
          url: "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260403/nlspwm/T2VA_22.mp4",
        },
        {
          type: "reference_image",
          url: "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260402/fwjpqf/wan2.7-videoedit-change-clothes.png",
        },
      ],
    },
  },
};

/** Wan 3.0 with every parameter that the form maps, and the music of Wan 2.7's own. */
export const wanFull: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan3.0-video",
    input: {
      prompt: "A detective walks through a rainy street at night",
      audio_url: "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/song.mp3",
    },
    parameters: {
      resolution: "1080P",
      ratio: "adaptive",
      duration: 15,
      seed: 12345,
      audio: true,
      prompt_extend: true,
      watermark: false,
    },
  },
};

/** The reference's example of Wan 2.7's first and last frames. */
export const wanFrames: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan2.7-i2v-2026-04-25",
    input: {
      prompt:
        "写实风格,一只小黑猫好奇地仰望天空,镜头从平视角度逐渐升高,最后以俯视角度捕捉到它好奇的眼神。",
      media: [
        { type: "first_frame", url: "https://wanx.alicdn.com/material/20250318/first_frame.png" },
        { type: "last_frame", url: `data:image/png;base64,${PNG}` },
      ],
    },
    parameters: { resolution: "720P", duration: 10, prompt_extend: false, watermark: true },
  },
};

/** The reference's example of a first frame with the audio that drives it, a type of Wan's own. */
export const wanDriving: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan2.7-i2v-2026-04-25",
    input: {
      prompt: "A graffiti character comes to life and raps",
      media: [
        { type: "first_frame", url: "https://help-static-aliyun-doc.aliyuncs.com/rap.png" },
        { type: "driving_audio", url: "https://help-static-aliyun-doc.aliyuncs.com/rap.mp3" },
      ],
    },
    parameters: { resolution: "720P", duration: 10, prompt_extend: true, watermark: true },
  },
};

/** The reference's example of references with voices, and a reference audio of Wan 3.0's. */
export const wanReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan2.7-r2v-2026-06-12",
    input: {
      prompt: "Video 1 plays a folk song while Image 1 listens",
      media: [
        {
          type: "reference_image",
          url: "https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-object-girl.jpg",
          reference_voice: "https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-girl-voice.mp3",
        },
        {
          type: "reference_video",
          url: "https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-role2.mp4",
          reference_voice: "https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-boy-voice.mp3",
        },
        { type: "reference_audio", url: "https://help-static-aliyun-doc.aliyuncs.com/tune.wav" },
      ],
    },
    parameters: { resolution: "720P", ratio: "16:9", duration: 10, watermark: true },
  },
};

/** A request of the older protocol, whose fields stay in the extensions. */
export const wanLegacy: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: ASYNC,
  body: {
    model: "wan2.6-i2v",
    input: { prompt: "A cat runs in the moonlight", img_url: "https://example.com/cat.png" },
    parameters: { size: "1280*720", shot_type: "multi", duration: 5 },
  },
};

/** A first frame in Alibaba's temporary storage, which resolves only with its header. */
export const wanUploaded: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/services/aigc/video-generation/video-synthesis",
  headers: { ...ASYNC, "x-dashscope-ossresourceresolve": "enable" },
  body: {
    model: "wan2.7-i2v",
    input: {
      prompt: "The lantern flickers",
      media: [{ type: "first_frame", url: "oss://dashscope-instant/123/2026-11-28/lantern.png" }],
    },
  },
};

/** The reference's answer to a start. */
export const wanStart: AiHttpResponse = {
  status: 200,
  body: {
    output: { task_status: "PENDING", task_id: "0385dc79-5ff8-4d82-bcb6-xxxxxx" },
    request_id: "4909100c-7b5a-9f92-bfe5-xxxxxx",
  },
};

/** A task that is running. */
export const wanRunning: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "e5d70b02-ebd3-98ce-9fe8-759d7d7b1071",
    output: {
      task_id: "17ed7e50-00cf-4509-aea1-xxxxxx",
      task_status: "RUNNING",
      submit_time: "2026-08-06 10:01:35.452",
      scheduled_time: "2026-08-06 10:01:35.507",
    },
  },
};

/** The reference's example of a task of Wan 3.0 that succeeded. */
export const wanSucceeded: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "78c9b768-0285-996c-b682-xxxxxx",
    output: {
      task_id: "17ed7e50-00cf-4509-aea1-xxxxxx",
      task_status: "SUCCEEDED",
      submit_time: "2026-08-06 10:01:35.452",
      scheduled_time: "2026-08-06 10:01:35.507",
      end_time: "2026-08-06 10:13:33.838",
      orig_prompt:
        "A golden retriever running on a sunny beach, waves crashing in the background, cinematic lighting",
      video_url: "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/xxx/video.mp4",
    },
    usage: {
      served_model: "wan3.0-video",
      video_count: 1,
      duration: 5.0,
      SR: 480,
      output_video_duration: 5.0,
      input_video_duration: 0.0,
      fps: 30,
      ratio: "16:9",
    },
  },
};

/** A task that succeeded with the prompt as Wan rewrote it, which the image-to-video reference lists. */
export const wanRewritten: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "2ca1c497-f9e0-449d-9a3f-xxxxxx",
    output: {
      task_id: "af6efbc0-4bef-4194-8246-xxxxxx",
      task_status: "SUCCEEDED",
      submit_time: "2025-09-25 11:07:28.590",
      scheduled_time: "2025-09-25 11:07:35.349",
      end_time: "2025-09-25 11:17:11.650",
      orig_prompt: "A cat looks up",
      actual_prompt:
        "A small black cat looks up at the sky with curiosity, the camera rising slowly.",
      video_url: "https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/xxx.mp4?Expires=xxx",
    },
    usage: {
      duration: 5,
      input_video_duration: 0,
      output_video_duration: 5,
      video_count: 1,
      SR: 720,
    },
  },
};

/** The reference's example of a task that failed. */
export const wanFailed: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "e5d70b02-ebd3-98ce-9fe8-759d7d7b107d",
    output: {
      task_id: "86ecf553-d340-4e21-af6e-a0c6a421c010",
      task_status: "FAILED",
      code: "InvalidParameter",
      message: "The size is not match xxxxxx",
    },
  },
};

/** A task that Alibaba's moderation refused. */
export const wanInspected: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "e5d70b02-ebd3-98ce-9fe8-759d7d7b1072",
    output: {
      task_id: "86ecf553-d340-4e21-af6e-a0c6a421c011",
      task_status: "FAILED",
      code: "DataInspectionFailed",
      message: "Output data may contain inappropriate content.",
    },
  },
};

/** A task that was canceled. */
export const wanCanceled: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "e5d70b02-ebd3-98ce-9fe8-759d7d7b1073",
    output: {
      task_id: "73205176-xxxx-xxxx-xxxx-16bd5d902219",
      task_status: "CANCELED",
      submit_time: "2026-08-06 10:01:35.452",
      end_time: "2026-08-06 10:02:00.000",
    },
  },
};

/** The reference's example of a task that Alibaba no longer knows. */
export const wanUnknown: AiHttpResponse = {
  status: 200,
  body: {
    request_id: "a4de7c32-7057-9f82-8581-xxxxxx",
    output: { task_id: "502a00b1-19d9-4839-a82f-xxxxxx", task_status: "UNKNOWN" },
  },
};

/** The reference's example of an error answer. */
export const wanInvalidKey = {
  status: 401,
  body: {
    code: "InvalidApiKey",
    message: "No API-key provided.",
    request_id: "7438d53d-6eb8-4596-8835-xxxxxx",
  },
};

/** Moderation, which the error codes list with 400. */
export const wanInspection = {
  status: 400,
  body: {
    code: "DataInspectionFailed",
    message: "Input data may contain inappropriate content.",
    request_id: "7438d53d-6eb8-4596-8835-xxxxx1",
  },
};

/** A rate limit. */
export const wanThrottled = {
  status: 429,
  body: {
    code: "Throttling.RateQuota",
    message: "Requests rate limit exceeded, please try again later.",
    request_id: "7438d53d-6eb8-4596-8835-xxxxx2",
  },
};
