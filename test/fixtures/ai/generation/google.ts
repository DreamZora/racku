/**
 * Fixtures of Google's generation APIs, after the documentation and `js-genai` that the decision's
 * Evidence names: Gemini's `generateContent` with image models, `google.images`, on the Gemini API
 * and on Vertex AI, and Veo on Vertex AI, `google.veo`. The examples of the documentation are
 * verbatim where it gives them, with concrete values for its placeholders; the others follow its
 * field lists.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 */
import type { AiHttpRequest, AiHttpResponse } from "racku/ai";

/** A PNG, a JPEG, and the start of an MP4, as base64. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
export const MP4 = "AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t";

// --- google.images: requests ------------------------------------------------------------------

/** The documentation's first example: text to an image, with images only. */
export const textToImage: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: [
      {
        parts: [
          {
            text: "Create a picture of a nano banana dish in a fancy restaurant with a Gemini theme",
          },
        ],
      },
    ],
    generationConfig: { responseModalities: ["Image"] },
  },
};

/** The documentation's example of thoughts, which asks for them back. */
export const thinking: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: [
      {
        parts: [{ text: "A futuristic city built inside a giant glass bottle floating in space" }],
      },
    ],
    generationConfig: {
      responseModalities: ["IMAGE"],
      thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
    },
  },
};

/** A request with every mapped field, references as bytes and as a file, and Gemini's own fields. */
export const fullRequest: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-3-pro-image:generateContent",
  body: {
    contents: [
      {
        role: "user",
        parts: [
          { text: "An office group photo of these people, they are making funny faces." },
          { inlineData: { mimeType: "image/png", data: PNG } },
          {
            fileData: {
              mimeType: "image/jpeg",
              fileUri: "gs://my-bucket/people/2.jpg",
              displayName: "person-2.jpg",
            },
            partMetadata: { source: "upload" },
          },
          { fileData: { mimeType: "video/mp4", fileUri: "gs://my-bucket/people/office.mp4" } },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: "5:4", imageSize: "2K" },
      seed: 42,
      candidateCount: 2,
      thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
    },
    safetySettings: [
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    ],
    tools: [{ google_search: {} }],
  },
};

/** The documentation's multi-turn edit: a conversation over three contents. */
export const multiTurn: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: [
      {
        role: "user",
        parts: [{ text: "Create a vibrant infographic that explains photosynthesis..." }],
      },
      {
        role: "model",
        parts: [{ inline_data: { mime_type: "image/png", data: PNG } }],
      },
      {
        role: "user",
        parts: [
          {
            text: "Update this infographic to be in Spanish. Do not change any other elements of the image.",
          },
        ],
      },
    ],
    tools: [{ google_search: {} }],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
    },
  },
};

/** One content with two text parts, which stays whole too. */
export const twoTexts: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-3.1-flash-image:generateContent",
  body: {
    contents: [{ parts: [{ text: "A lighthouse" }, { text: "at dusk, in watercolor" }] }],
  },
};

/** The documentation's edit, whose parts use the REST names inline_data and mime_type. */
export const snakeCaseEdit: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: [
      {
        parts: [
          {
            text: "Create a picture of my cat eating a nano-banana in a fancy restaurant under the Gemini constellation",
          },
          { inline_data: { mime_type: "image/jpeg", data: JPEG } },
        ],
      },
    ],
  },
};

/** The documentation's poster from a video, whose file comes before the text and has no type. */
export const videoPoster: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: [
      {
        parts: [
          {
            file_data: { file_uri: "https://www.youtube.com/watch?v=UTdfxFyOQTI" },
            video_metadata: { fps: 0.5 },
          },
          { text: "Generate a poster image that captures the key themes of this video." },
        ],
      },
    ],
    generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
  },
};

/** Vertex's example, which gives its one content as an object. */
export const vertexObject: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: {
      role: "USER",
      parts: [
        {
          text: "Create a tutorial explaining how to make a peanut butter and jelly sandwich in three easy steps.",
        },
      ],
    },
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: "16:9" },
    },
    safetySettings: {
      method: "PROBABILITY",
      category: "HARM_CATEGORY_DANGEROUS_CONTENT",
      threshold: "BLOCK_MEDIUM_AND_ABOVE",
    },
  },
};

/** Vertex's request that writes its images to Cloud Storage. */
export const vertexStorage: AiHttpRequest = {
  method: "POST",
  path: "/models/gemini-nano-banana-2.1:generateContent",
  body: {
    contents: [
      {
        role: "USER",
        parts: [
          {
            text: "Create an architectural rendering of a sustainable glass greenhouse in alpine snow.",
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ["TEXT", "IMAGE"],
      responseFormat: [{ image: { delivery: "URI" } }],
    },
    outputConfig: { outputUriPrefix: "gs://BUCKET_NAME/PREFIX/" },
  },
};

// --- google.images: answers -------------------------------------------------------------------

/** One candidate with a text and an image, each with its thought signature, and usage. */
export const answer: AiHttpResponse = {
  status: 200,
  body: {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            { text: "Here is your nano banana dish.", thoughtSignature: "c2lnbmF0dXJlLWE=" },
            {
              inlineData: { mimeType: "image/png", data: PNG },
              thoughtSignature: "c2lnbmF0dXJlLWI=",
            },
          ],
        },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: 18,
      candidatesTokenCount: 1129,
      totalTokenCount: 1147,
      promptTokensDetails: [{ modality: "TEXT", tokenCount: 18 }],
      candidatesTokensDetails: [
        { modality: "IMAGE", tokenCount: 1120 },
        { modality: "TEXT", tokenCount: 9 },
      ],
    },
    modelVersion: "gemini-nano-banana-2.1",
    responseId: "bm9uLWV4aXN0ZW50LWlk",
  },
};

/** Two candidates, each beginning with a thought, as the documentation's parts with thoughts do. */
export const twoCandidates: AiHttpResponse = {
  status: 200,
  body: {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            { inlineData: { data: PNG, mimeType: "image/png" }, thought: true },
            {
              text: "### Step 1: Piping the Batter\n\nPipe the batter onto a baking sheet.",
              thoughtSignature: "<Signature_A>",
            },
            { inlineData: { data: PNG, mimeType: "image/png" }, thoughtSignature: "<Signature_B>" },
          ],
        },
        finishReason: "STOP",
        index: 0,
      },
      {
        content: {
          role: "model",
          parts: [
            { text: "Composing a second take", thought: true },
            {
              inlineData: { data: JPEG, mimeType: "image/jpeg" },
              thoughtSignature: "<Signature_C>",
            },
          ],
        },
        finishReason: "STOP",
        index: 1,
        safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE" }],
      },
    ],
    usageMetadata: {
      promptTokenCount: 12,
      candidatesTokenCount: 2250,
      thoughtsTokenCount: 310,
      totalTokenCount: 2572,
    },
    modelVersion: "gemini-3-pro-image",
  },
};

/** A prompt that Gemini blocked: no candidates, and the reason in promptFeedback. */
export const blockedPrompt: AiHttpResponse = {
  status: 200,
  body: {
    promptFeedback: {
      blockReason: "PROHIBITED_CONTENT",
      safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH" }],
    },
    usageMetadata: { promptTokenCount: 9, totalTokenCount: 9 },
    modelVersion: "gemini-nano-banana-2.1",
  },
};

/** A candidate whose image Gemini's safety filter blocked. */
export const imageSafety: AiHttpResponse = {
  status: 200,
  body: {
    candidates: [
      {
        content: { role: "model" },
        finishReason: "IMAGE_SAFETY",
        finishMessage: "The generated image was blocked by the safety filter.",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 14, totalTokenCount: 14 },
    modelVersion: "gemini-3.1-flash-image",
  },
};

/** Vertex's answer that wrote its image to Cloud Storage, verbatim. */
export const vertexAnswer: AiHttpResponse = {
  status: 200,
  body: {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              fileData: {
                mimeType: "image/png",
                fileUri: "gs://my-bucket/outputs/image_1234567890.png",
              },
            },
          ],
        },
      },
    ],
  },
};

/** An answer with text only, which has succeeded with fewer outputs than asked for. */
export const textOnly: AiHttpResponse = {
  status: 200,
  body: {
    candidates: [
      {
        content: { role: "model", parts: [{ text: "I can describe it, but not draw it." }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
  },
};

// --- Google's errors --------------------------------------------------------------------------

/** The documentation's example of an error body. */
export const invalidKey = {
  status: 400,
  body: {
    error: {
      code: 400,
      message: "API key not valid. Please pass a valid API key.",
      status: "INVALID_ARGUMENT",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "API_KEY_INVALID",
          domain: "googleapis.com",
          metadata: { service: "generativelanguage.googleapis.com" },
        },
        {
          "@type": "type.googleapis.com/google.rpc.LocalizedMessage",
          locale: "en-US",
          message: "API key not valid. Please pass a valid API key.",
        },
      ],
    },
  },
};

/** A rate limit, which Google answers with 429 and RESOURCE_EXHAUSTED. */
export const rateLimit = {
  status: 429,
  body: {
    error: {
      code: 429,
      message: "Resource has been exhausted (e.g. check quota).",
      status: "RESOURCE_EXHAUSTED",
    },
  },
};

/** A model that doesn't exist, which Vertex answers with 404. */
export const notFound = {
  status: 404,
  body: {
    error: {
      code: 404,
      message:
        "Publisher Model `projects/my-project/locations/us-central1/publishers/google/models/veo-9` was not found.",
      status: "NOT_FOUND",
    },
  },
};

// --- google.veo: requests ---------------------------------------------------------------------

/** The name of an operation, as the start answers with it. */
export const OPERATION =
  "projects/my-project/locations/us-central1/publishers/google/models/veo-3.1-generate-001/operations/a1b07c8e-7b5a-4aba-bb34-3e1ccb8afcc8";

/** The documentation's text to video. */
export const textToVideo: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [{ prompt: "A fast-tracking shot through a bustling dystopian sprawl" }],
    parameters: { storageUri: "gs://my-bucket/videos/", sampleCount: 2 },
  },
};

/** The documentation's image to video, with the first frame as bytes. */
export const imageToVideo: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-fast-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "The cat slowly wakes up and stretches",
        image: { bytesBase64Encoded: PNG, mimeType: "image/png" },
      },
    ],
    parameters: { storageUri: "gs://my-bucket/videos/", sampleCount: 1, resizeMode: "crop" },
  },
};

/** The documentation's first and last frames, from Cloud Storage. */
export const frames: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "A flower blooms from a bud",
        image: { gcsUri: "gs://my-bucket/frames/bud.jpg", mimeType: "image/jpeg" },
        lastFrame: { gcsUri: "gs://my-bucket/frames/bloom.jpg", mimeType: "image/jpeg" },
      },
    ],
    parameters: { storageUri: "gs://my-bucket/videos/", sampleCount: 1 },
  },
};

/** The documentation's references, two assets. */
export const references: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "The woman walks her dog along the beach at sunset",
        referenceImages: [
          { image: { bytesBase64Encoded: PNG, mimeType: "image/png" }, referenceType: "asset" },
          {
            image: { gcsUri: "gs://my-bucket/refs/dog.jpg", mimeType: "image/jpeg" },
            referenceType: "asset",
          },
        ],
      },
    ],
    parameters: {
      aspectRatio: "16:9",
      durationSeconds: 8,
      storageUri: "gs://my-bucket/videos/",
      sampleCount: 1,
      resolution: "1080p",
    },
  },
};

/** One style image, as the instance's reference lists it. */
export const style: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "A paper boat drifts down a stream",
        referenceImages: [
          {
            image: { gcsUri: "gs://my-bucket/refs/origami.png", mimeType: "image/png" },
            referenceType: "style",
          },
        ],
      },
    ],
  },
};

/** The documentation's extension of a video, with the task stated. */
export const extend: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "The drone keeps flying over the canyon",
        video: { gcsUri: "gs://my-bucket/videos/canyon.mp4", mimeType: "video/mp4" },
      },
    ],
    parameters: { storageUri: "gs://my-bucket/videos/", sampleCount: 1, task: "extend" },
  },
};

/** An edit that inserts an object where a mask says. */
export const edit: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "A red kite flies in the sky",
        video: { gcsUri: "gs://my-bucket/videos/park.mp4", mimeType: "video/mp4" },
        mask: { gcsUri: "gs://my-bucket/masks/sky.png", mimeType: "image/png", maskMode: "insert" },
      },
    ],
    parameters: { task: "edit" },
  },
};

/** A request with every parameter, the camera's motion, and labels. */
export const fullVideo: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [
      {
        prompt: "A lighthouse in a storm, waves crashing",
        image: { bytesBase64Encoded: JPEG, mimeType: "image/jpeg" },
        cameraControl: "push_in",
      },
    ],
    parameters: {
      sampleCount: 4,
      durationSeconds: 6,
      aspectRatio: "9:16",
      resolution: "4k",
      seed: 1234,
      negativePrompt: "low quality, blurry",
      enhancePrompt: false,
      generateAudio: true,
      personGeneration: "allow_adult",
      compressionQuality: "lossless",
      fps: 24,
      storageUri: "gs://my-bucket/videos/",
      pubsubTopic: "projects/my-project/topics/veo",
    },
    labels: { team: "video" },
  },
};

/** Two instances, which stay whole in the extensions. */
export const twoInstances: AiHttpRequest = {
  method: "POST",
  path: "/models/veo-3.1-generate-001:predictLongRunning",
  body: {
    instances: [{ prompt: "A sunrise" }, { prompt: "A sunset" }],
    parameters: { sampleCount: 1 },
  },
};

// --- google.veo: answers ----------------------------------------------------------------------

/** The documentation's answer to the start: the operation's name. */
export const start: AiHttpResponse = { status: 200, body: { name: OPERATION } };

/** A poll of an operation that hasn't ended. */
export const running: AiHttpResponse = { status: 200, body: { name: OPERATION, done: false } };

/** The documentation's answer to a poll of an operation that has ended, verbatim but the names. */
export const succeeded: AiHttpResponse = {
  status: 200,
  body: {
    name: OPERATION,
    done: true,
    response: {
      raiMediaFilteredCount: 0,
      "@type": "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
      videos: [{ gcsUri: "gs://my-bucket/videos/1712345678/sample_0.mp4", mimeType: "video/mp4" }],
    },
  },
};

/** Two videos as bytes, as Veo answers without a storageUri. */
export const succeededBytes: AiHttpResponse = {
  status: 200,
  body: {
    name: OPERATION,
    done: true,
    response: {
      "@type": "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
      videos: [
        { bytesBase64Encoded: MP4, mimeType: "video/mp4" },
        { bytesBase64Encoded: MP4, mimeType: "video/mp4" },
      ],
    },
  },
};

/** An operation whose every video Veo's filter removed. */
export const filtered: AiHttpResponse = {
  status: 200,
  body: {
    name: OPERATION,
    done: true,
    response: {
      "@type": "type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse",
      raiMediaFilteredCount: 1,
      raiMediaFilteredReasons: [
        "Your current safety filter threshold filtered out 1 generated video. Support codes: 58061214",
      ],
    },
  },
};

/** An operation that failed, its error a google.rpc.Status. */
export const failed: AiHttpResponse = {
  status: 200,
  body: {
    name: OPERATION,
    done: true,
    error: { code: 3, message: "The video in instances[0].video is longer than 30 seconds." },
  },
};
