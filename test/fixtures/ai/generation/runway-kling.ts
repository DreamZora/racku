/**
 * Fixtures of Runway's API, `runway.videos`, and of Kling AI's API, `kling.videos`, after their
 * documentation as the decision's Evidence names it: Runway's API reference and `sdk-node` 4.29.0,
 * and Kling's pages of Kling 4.0, its error codes, and its callbacks; and, for the mappings after
 * the vendor check, the schemas of Runway's OpenAPI document of the version 2024-11-06. The
 * examples marked as the documentation's are its own, with only their hosts' prefixes removed;
 * the others follow the field lists of the same pages.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#tests
 */
import type { AiHttpRequest, AiHttpResponse } from "racku/ai";

/** The bytes of a PNG, as base64. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const RUNWAY = { "x-runway-version": "2024-11-06" };

// --- Runway's requests ------------------------------------------------------------------------

/** The documentation's text-to-video example, with Seedance 2.5. */
export const runwayTextToVideo: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/text_to_video",
  headers: RUNWAY,
  body: {
    model: "seedance2_5",
    promptText: "A serene mountain landscape at sunrise with mist rolling through the valleys",
    ratio: "1280:720",
    duration: 5,
  },
};

/** Veo 3.1 through Runway, with every field of a partner model that the mapping names. */
export const runwayVeo: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/text_to_video",
  headers: RUNWAY,
  body: {
    model: "veo3.1",
    promptText: "A drone shot gliding over a coral reef at noon",
    negativePrompt: "blurry, low quality",
    ratio: "1920:1080",
    duration: 8,
    audio: true,
    seed: 4294967295,
  },
};

/** Gen-4.5 with Runway's own fields: an output format, and content moderation. */
export const runwayGen: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/text_to_video",
  headers: RUNWAY,
  body: {
    model: "gen4.5",
    promptText: "A paper boat drifting down a rain-soaked street",
    ratio: "720:1280",
    duration: 10,
    seed: 7,
    outputFormat: "mp4",
    contentModeration: { publicFigureThreshold: "low" },
  },
};

/**
 * Hailuo 3 through Runway, with references of three kinds, a resolution, and a ratio that is an
 * aspect ratio, not pixels.
 */
export const runwayReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/text_to_video",
  headers: RUNWAY,
  body: {
    model: "hailuo3",
    promptText: "The hero from the first image walks through the market from the video",
    ratio: "16:9",
    resolution: "768p",
    duration: 6,
    references: [{ uri: "https://example.com/hero.png" }, { uri: "runway://uploads/hero-back" }],
    referenceVideos: [{ type: "video", uri: "https://example.com/market.mp4" }],
    referenceAudio: [{ type: "audio", uri: "https://example.com/street.mp3" }],
  },
};

/** The documentation's image-to-video example, with a first frame as a string. */
export const runwayImageToVideo: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/image_to_video",
  headers: RUNWAY,
  body: {
    promptImage:
      "https://upload.wikimedia.org/wikipedia/commons/8/85/Tour_Eiffel_Wikimedia_Commons_(cropped).jpg",
    promptText: "A timelapse on a sunny day with clouds flying by",
    model: "seedance2_5",
    ratio: "1280:720",
    duration: 5,
  },
};

/** Veo 3.1 between a first and a last frame, the last one as a data URL. */
export const runwayFrames: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/image_to_video",
  headers: RUNWAY,
  body: {
    model: "veo3.1",
    promptImage: [
      { uri: "https://example.com/dawn.jpg", position: "first" },
      { uri: `data:image/png;base64,${PNG}`, position: "last" },
    ],
    promptText: "The city wakes up",
    ratio: "1280:720",
    duration: 8,
    audio: false,
  },
};

/** Seedance 2.0 with reference images in promptImage, which have no position. */
export const runwayImageReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/image_to_video",
  headers: RUNWAY,
  body: {
    model: "seedance2",
    promptImage: [{ uri: "https://example.com/cat.png" }, { uri: "https://example.com/sofa.png" }],
    promptText: "The cat jumps onto the sofa",
  },
};

/** Aleph 2 editing a source, with keyframes, a ProRes output, and a target aspect ratio. */
export const runwayAleph: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/video_to_video",
  headers: RUNWAY,
  body: {
    model: "aleph2",
    videoUri: "https://example.com/source.mp4",
    promptText: "Turn the afternoon into a snowy evening",
    seed: 99,
    keyframes: [
      { uri: "https://example.com/snow-1.png", seconds: 2 },
      { uri: "https://example.com/snow-2.png", at: 0.5 },
    ],
    outputFormat: "prores",
    proresProfile: "422 HQ",
    targetAspectRatio: "21:9",
    contentModeration: { publicFigureThreshold: "auto" },
  },
};

/**
 * Kling 4.0 Flash through Runway, editing a source that it takes as videoUri, with a reference
 * video of `{ uri }`, the fields of its schema in Runway's OpenAPI document.
 */
export const runwayKlingFlashEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/video_to_video",
  headers: RUNWAY,
  body: {
    model: "kling_4_flash",
    videoUri: "https://example.com/street.mp4",
    promptText: "Restyle the street with the camera motion of the reference",
    ratio: "1280:720",
    duration: 5,
    referenceVideos: [{ uri: "https://example.com/motion.mp4" }],
  },
};

/** Gemini Omni Flash 1.2 through Runway, with a reference video of `{ uri }`, as its schema has. */
export const runwayGeminiReferences: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/text_to_video",
  headers: RUNWAY,
  body: {
    model: "gemini_omni_flash_1.2",
    promptText: "A dancer moving as the one in the reference",
    ratio: "1920:1080",
    referenceVideos: [{ uri: "https://example.com/dance.mp4" }],
  },
};

/** Seedance 2.5 editing a video that it takes as promptVideo, with a reference and a mode. */
export const runwaySeedanceEdit: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/video_to_video",
  headers: RUNWAY,
  body: {
    model: "seedance2_5",
    promptVideo: "https://example.com/clip.mp4",
    promptText: "Replace the car with the one in the image",
    mode: "edit",
    outputFormat: "mov",
    duration: 5,
    ratio: "1280:720",
    references: [{ uri: "https://example.com/car.png" }],
  },
};

// --- Runway's answers -------------------------------------------------------------------------

/** The documentation's answer to a start. */
export const runwayStart: AiHttpResponse = {
  status: 200,
  body: { id: "17f20503-6c24-4c16-946b-35dbbce2af2f" },
};

/** The answer to a start with the estimated cost that `sdk-node` types. */
export const runwayStartWithCost: AiHttpResponse = {
  status: 200,
  body: { id: "17f20503-6c24-4c16-946b-35dbbce2af2f", estimatedCost: { credits: 40 } },
};

/** The documentation's answer to a poll of a pending task. */
export const runwayPending: AiHttpResponse = {
  status: 200,
  body: {
    id: "17f20503-6c24-4c16-946b-35dbbce2af2f",
    status: "PENDING",
    createdAt: "2024-06-27T19:49:32.334Z",
  },
};

/** A task queued behind the account's rate limit. */
export const runwayThrottled: AiHttpResponse = {
  status: 200,
  body: {
    id: "17f20503-6c24-4c16-946b-35dbbce2af2f",
    status: "THROTTLED",
    createdAt: "2024-06-27T19:49:32.334Z",
    estimatedCost: { credits: 40 },
  },
};

/** A running task, with its progress. */
export const runwayRunning: AiHttpResponse = {
  status: 200,
  body: {
    id: "17f20503-6c24-4c16-946b-35dbbce2af2f",
    status: "RUNNING",
    createdAt: "2024-06-27T19:49:32.334Z",
    estimatedCost: { credits: 40 },
    progress: 0.42,
  },
};

/** The documentation's answer for a task that succeeded. */
export const runwaySucceeded: AiHttpResponse = {
  status: 200,
  body: {
    id: "d2e3d1f4-1b3c-4b5c-8d46-1c1d7ee86892",
    status: "SUCCEEDED",
    createdAt: "2024-06-27T19:49:32.335Z",
    output: ["https://dnznrvs05pmza.cloudfront.net/output.mp4?_jwt=..."],
  },
};

/** A task that Runway's moderation failed, with the fields that `sdk-node` types. */
export const runwayModerated: AiHttpResponse = {
  status: 200,
  body: {
    id: "d2e3d1f4-1b3c-4b5c-8d46-1c1d7ee86892",
    status: "FAILED",
    createdAt: "2024-06-27T19:49:32.335Z",
    cost: { credits: 40 },
    failure: "The prompt was rejected by content moderation.",
    failureCode: "SAFETY.INPUT.TEXT",
  },
};

/** A task that failed inside Runway, whose code the documentation allows to be null. */
export const runwayFailed: AiHttpResponse = {
  status: 200,
  body: {
    id: "d2e3d1f4-1b3c-4b5c-8d46-1c1d7ee86892",
    status: "FAILED",
    createdAt: "2024-06-27T19:49:32.335Z",
    cost: { credits: 0 },
    failure: "An unexpected error occurred.",
    failureCode: null,
  },
};

/** A task that was cancelled. */
export const runwayCancelled: AiHttpResponse = {
  status: 200,
  body: {
    id: "17f20503-6c24-4c16-946b-35dbbce2af2f",
    status: "CANCELLED",
    createdAt: "2024-06-27T19:49:32.334Z",
    cost: { credits: 0 },
  },
};

/**
 * A `400` that Runway's moderation refused, with the `reason` and `docUrl` of the error that its
 * OpenAPI document gives a `400`.
 */
export const runwaySafetyError = {
  status: 400,
  body: {
    error: "The prompt was rejected by content moderation.",
    reason: "SAFETY.INPUT.TEXT",
    docUrl: "https://docs.dev.runwayml.com/api",
  },
};

/** A `400` for a model that has reached its sunset date, whose `reason` isn't moderation's. */
export const runwaySunsetError = {
  status: 400,
  body: {
    error: "The model has reached its sunset date.",
    reason: "DEPRECATED_MODEL",
    reasonCode: "sunset",
  },
};

/** The documentation's error for a body that fails validation. */
export const runwayError = {
  status: 400,
  body: {
    error: "Validation of body failed",
    docUrl: "https://docs.dev.runwayml.com/api",
    issues: [
      {
        code: "custom",
        path: ["promptImage"],
        message:
          'Assets must use an approved Content-Type response header. We received "application/octet-stream", which is not allowed.',
      },
    ],
  },
};

// --- Kling's requests -------------------------------------------------------------------------

/** The documentation's example of text to video with Kling 4.0. */
export const klingTextToVideo: AiHttpRequest = {
  method: "POST",
  path: "/text-to-video/kling-4.0",
  body: {
    prompt:
      "A girl sat on the train, looking out the window with a melancholic expression, her head swaying with the train.",
    settings: { duration: 10, resolution: "1080p", aspect_ratio: "16:9" },
    options: {
      callback_url: "https://xxx/callback",
      external_task_id: "",
      watermark_info: { enabled: false },
    },
  },
};

/** The documentation's example of image to video with Kling 4.0, from a first frame. */
export const klingImageToVideo: AiHttpRequest = {
  method: "POST",
  path: "/image-to-video/kling-4.0",
  body: {
    contents: [
      {
        type: "prompt",
        text: "A girl sat on the train, looking out the window with a melancholic expression, her head swaying with the train.",
      },
      {
        type: "first_frame",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release_note/image_25.png",
      },
    ],
    settings: { resolution: "1080p", duration: 10 },
    options: {
      callback_url: "https://xxx/callback",
      external_task_id: "",
      watermark_info: { enabled: false },
    },
  },
};

/** The documentation's example of a first, a middle, and a last frame, shortened in its prompt. */
export const klingKeyframes: AiHttpRequest = {
  method: "POST",
  path: "/image-to-video/kling-4.0",
  body: {
    contents: [
      {
        type: "prompt",
        text: "A cinematic, photorealistic fashion video. Begin with the female model in @image_1, transitioning smoothly into the pose shown in @image_2, toward the final pose shown in @image_3.",
      },
      {
        type: "first_frame",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-qa-test/file_size/person-ref-pad-2x3-2MB.jpg",
        id: "image_1",
      },
      {
        type: "middle_frame",
        url: "https://p4-kling.klingai.com/kcdn/cdn-kcdn112452/chrome-plugin-upload/2026-10-13/1791892036356.caca59ef0c55e171.png",
        id: "image_2",
      },
      {
        type: "last_frame",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/chrome-plugin-upload/2026-10-13/1791892087071.f32f7a727b1832bf.png",
        id: "image_3",
      },
    ],
    options: { external_task_id: "i2v_v4_three_frames_1013", watermark_info: { enabled: false } },
  },
};

/** Kling 2.6 between a first frame as base64 and a last frame, with sound. */
export const klingFrames: AiHttpRequest = {
  method: "POST",
  path: "/image-to-video/kling-2.6",
  body: {
    contents: [
      { type: "prompt", text: "The flower in @start opens into the bloom in @end" },
      { type: "first_frame", url: PNG, id: "start" },
      { type: "last_frame", url: "https://example.com/bloom.png", id: "end" },
    ],
    settings: { duration: 5, resolution: "1080p", audio: "native" },
  },
};

/** The documentation's example of omni video with a feature video and two reference images. */
export const klingOmni: AiHttpRequest = {
  method: "POST",
  path: "/omni-video/kling-4.0",
  body: {
    contents: [
      {
        type: "prompt",
        text: "Reference the camera path and pacing of @Video1. Replace the subject with the car in @Image1 and the background with @Image2.",
      },
      {
        type: "feature_video",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_3_camera_motion_source.mp4",
        id: "Video1",
      },
      {
        type: "refer_image",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_3_race_car_ref.png",
        id: "Image1",
      },
      {
        type: "refer_image",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_3_neon_arena_ref.png",
        id: "Image2",
      },
    ],
    settings: { resolution: "1080p", aspect_ratio: "adaptive" },
  },
};

/** The documentation's example of video editing, with a base video. */
export const klingEdit: AiHttpRequest = {
  method: "POST",
  path: "/omni-video/kling-4.0",
  body: {
    contents: [
      {
        type: "prompt",
        text: "Edit @Video1. Remove the foreground person from the video. Keep everything else unchanged.",
      },
      {
        type: "base_video",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_5_guitar_foreground_source.mp4",
        id: "Video1",
      },
    ],
    settings: { resolution: "4k", dynamic_range: "hdr", aspect_ratio: "adaptive" },
  },
};

/** The documentation's example of a voice reference, shortened in its prompt. */
export const klingVoice: AiHttpRequest = {
  method: "POST",
  path: "/omni-video/kling-4.0",
  body: {
    contents: [
      {
        type: "prompt",
        text: 'Use @image_1 as the character reference. She turns and politely says in English using @1: "Excuse me."',
      },
      {
        type: "refer_image",
        url: "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release_note/image_25.png",
        id: "image_1",
      },
      { type: "voice", voice_id: "829837252279803904", id: "1" },
    ],
    settings: { resolution: "1080p", duration: 5, aspect_ratio: "9:16" },
    options: { watermark_info: { enabled: false } },
  },
};

/** Kling 4.0's omni video that keeps the sound of its feature video, with an element. */
export const klingOriginalSound: AiHttpRequest = {
  method: "POST",
  path: "/omni-video/kling-4.0",
  body: {
    contents: [
      { type: "prompt", text: "@element_1 dances to the music of @video_1" },
      { type: "feature_video", url: "https://example.com/dance.mp4", id: "video_1" },
      { type: "element", element_id: "860417324120313871", id: "element_1" },
    ],
    settings: { audio: "original", multi_shot: true },
    options: { callback_url: "https://example.com/kling", watermark_info: { enabled: true } },
  },
};

// --- Kling's answers --------------------------------------------------------------------------

/** The documentation's answer to a start, from its guide to Kling 4.0. */
export const klingStart: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "1ceedbc3-55b4-4e3d-926f-6964422f5962",
    data: {
      id: "943539593730219878",
      status: "submitted",
      message: "",
      create_time: 1792993723982,
      update_time: 1792993723982,
    },
  },
};

/** A poll of a task that Kling has queued, in the shape of its callbacks' test body. */
export const klingSubmitted: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "5b0f4c55-0c1d-4b8e-9a64-2a1f6c1d7e11",
    data: [
      {
        id: "913827032734642185",
        status: "submitted",
        outputs: [],
        message: "",
        create_time: 1785901861504,
        update_time: 1785901861504,
      },
    ],
  },
};

/** The documentation's poll of a task that is processing, with only its key fields. */
export const klingProcessingKeyFields: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    data: [{ id: "943539593730219878", status: "processing", message: "" }],
  },
};

/** A poll of a task that is processing, with every field. */
export const klingProcessing: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "7a1c2f9e-4f7d-4e2b-8f44-0d8f5b2c6a90",
    data: [
      {
        id: "943539593730219878",
        status: "processing",
        message: "",
        create_time: 1792993723982,
        update_time: 1792993751022,
        external_id: "",
      },
    ],
  },
};

/** A poll of a task that succeeded, with the outputs, usage, and billing of the field lists. */
export const klingSucceeded: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "c0a8e7f2-6b1d-4f0e-9e5a-3c7d2b1a0f99",
    data: [
      {
        id: "943539593730219878",
        status: "succeeded",
        message: "",
        create_time: 1792993723982,
        update_time: 1792993801151,
        external_id: "i2v_v4_three_frames_1013",
        outputs: [
          {
            type: "video",
            id: "943539600010330112",
            url: "https://example.com/generated-video.mp4",
            watermark_url: "https://example.com/generated-video-watermarked.mp4",
            duration: "10.041",
          },
          {
            type: "image",
            url: "https://example.com/cover.png",
            watermark_url: "https://example.com/cover-watermarked.png",
            group_id: "g-1",
          },
        ],
        usage: { output_duration: "10" },
        billing: [{ charge_type: "unit", amount: "16", package_type: "video" }],
      },
    ],
  },
};

/** A poll of a sound that a task made, as MP3 and WAV, and of a voice, which is no media. */
export const klingSound: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "0e2f5d1a-9b7c-4d3e-8a6f-1b2c3d4e5f60",
    data: [
      {
        id: "943539593730219999",
        status: "succeeded",
        message: "",
        create_time: 1792993723982,
        update_time: 1792993801151,
        outputs: [
          {
            type: "audio",
            id: "943539600010330999",
            mp3_url: "https://example.com/sound.mp3",
            wav_url: "https://example.com/sound.wav",
            mp3_duration: "5.04",
            wav_duration: "5.04",
          },
          {
            type: "voice",
            id: "829837252279803904",
            name: "Narrator",
            url: "https://example.com/voice.mp3",
            owned_by: "kling",
            status: "succeeded",
          },
        ],
      },
    ],
  },
};

/** A poll of a task that failed, with its reason as the message. */
export const klingFailed: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "9d8c7b6a-5f4e-4d3c-2b1a-0f9e8d7c6b5a",
    data: [
      {
        id: "943539593730219878",
        status: "failed",
        message: "The input triggered the content risk control of the platform.",
        create_time: 1792993723982,
        update_time: 1792993730000,
        outputs: [],
      },
    ],
  },
};

/** A poll for a task that Kling doesn't know. */
export const klingNotFound: AiHttpResponse = {
  status: 200,
  body: {
    code: 0,
    message: "SUCCEED",
    request_id: "3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7",
    data: [],
  },
};

/** An error of too many tasks at once, with the explanation of Kling's table of codes. */
export const klingConcurrencyError = {
  status: 429,
  body: {
    code: 1303,
    message: "Concurrency or QPS exceeds the prepaid resource package limit",
    request_id: "4f5a6b7c-8d9e-4f0a-b1c2-d3e4f5a6b7c8",
  },
};

/** An error of Kling's content security, its moderation. */
export const klingContentError = {
  status: 400,
  body: {
    code: 1301,
    message: "Trigger the platform's content security policy",
    request_id: "5a6b7c8d-9e0f-4a1b-c2d3-e4f5a6b7c8d9",
  },
};
