/**
 * Fixtures of the decision APIs of racku/ai: requests, answers, and errors of TypeSafe's System
 * One API, OpenAI's Decisions API, OpenRouter's, Perplexity's, and Cloudflare's Clef, after their
 * first-party documentation, OpenAPI documents, and SDK types, as the decision's Evidence names
 * them. Where a vendor's example leaves out what a whole request or answer has, such as the usage
 * of an answer, or cuts its base64 short, the fixture fills it in and says so.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#tests
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#tests
 */
import type { AiHttpRequest } from "racku/ai";

/** A PNG, from TypeSafe's example of a box question. */
export const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAHElEQVR4nGP4TyJgoKcGBgbsaFQDfTUQB4aDBgDAen2fpitsVAAAAABJRU5ErkJggg==";
/** The start of a JPEG. */
export const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==";
/** The start of a WAV file. */
export const WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEA";
/** The start of an MP4 file. */
export const MP4 = "AAAAIGZ0eXBpc29tAAACAGlzb21pc28y";
/** The start of a PDF document. */
export const PDF = "JVBERi0xLjQK";
/** A WebP image, which TypeSafe doesn't take. */
export const WEBP = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
/** A GIF image of one pixel, which Perplexity and Clef don't take. */
export const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** A JPEG whose bytes differ from {@link JPEG} and from each other's by `n`. */
export function jpeg(n: number): string {
  const bytes = Uint8Array.fromBase64(JPEG);
  bytes[20] = n;
  return bytes.toBase64();
}

function post(
  prefix: string,
  path: string,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): AiHttpRequest {
  return headers === undefined
    ? { method: "POST", prefix, path, body }
    : { method: "POST", prefix, path, headers, body };
}

// --- TypeSafe's System One --------------------------------------------------------------------

const charged =
  "I was charged twice for my subscription this month. Please refund the extra charge.";
const usage = { input_tokens: 120, output_tokens: 12 };

/** The OpenAPI document's example of a noul question. */
export const typesafeNoul = post("/v1", "/systemone", {
  model: "jev-latest",
  state: charged,
  questions: { billing: { type: "noul", instructions: "Is this message about billing?" } },
});
/** Its answer. */
export const typesafeNoulAnswer = {
  model: "jev-latest",
  answers: { billing: { type: "noul", noul: 0.98 } },
  usage,
};

/** The OpenAPI document's example of a choice. */
export const typesafeChoice = post("/v1", "/systemone", {
  model: "jev-latest",
  state: charged,
  questions: {
    tone: {
      type: "choice",
      instructions: "What is the tone of this message?",
      criteria: {
        angry: "An upset or hostile message",
        calm: "A neutral or polite message",
        excited: "An enthusiastic or eager message",
      },
    },
  },
});
/** Its answer, whose confidence of 0.7 is TypeSafe's formula for 0.15, 0.8, and 0.05. */
export const typesafeChoiceAnswer = {
  model: "jev-latest",
  answers: {
    tone: {
      type: "choice",
      choice: "calm",
      confidence: 0.7,
      probabilities: { angry: 0.15, calm: 0.8, excited: 0.05 },
    },
  },
  usage,
};

/** The OpenAPI document's example of a score. */
export const typesafeScore = post("/v1", "/systemone", {
  model: "jev-latest",
  state: charged,
  questions: {
    urgency: {
      type: "score",
      instructions: "How urgent is this message?",
      criteria: ["Can wait", "Needs attention this week", "Needs attention today"],
    },
  },
});
/** Its answer, whose confidence of 0.55 is TypeSafe's formula for 0.1, 0.1, and 0.8. */
export const typesafeScoreAnswer = {
  model: "jev-latest",
  answers: {
    urgency: {
      type: "score",
      score: 1.7,
      confidence: 0.55,
      legend: { "0": "Can wait", "1": "Needs attention this week", "2": "Needs attention today" },
      probabilities: { "0": 0.1, "1": 0.1, "2": 0.8 },
    },
  },
  usage,
};

/** The OpenAPI document's example of a box question, with the header that its summary names. */
export const typesafeBox = post(
  "/v1",
  "/systemone",
  {
    model: "jev-preview",
    state: "photo",
    questions: { red_rectangle: { type: "box", instructions: "Locate the red rectangle." } },
    assets: { photo: { type: "image", format: "png", data_base64: PNG } },
  },
  { "typesafe-danger-zone-images": "true" },
);
/** Its answer. */
export const typesafeBoxAnswer = {
  model: "jev-preview",
  answers: {
    red_rectangle: {
      type: "box",
      box: { top: 0.2, bottom: 0.66, left: 0.19, right: 0.68 },
      confidence: null,
    },
  },
  usage: { input_tokens: 285, output_tokens: 20 },
};

/** The images guide's multipart request, with the JPEG of a doorbell camera. */
export const typesafeMultipart: AiHttpRequest = {
  method: "POST",
  prefix: "/v1",
  path: "/systemone",
  headers: { "typesafe-danger-zone-images": "true" },
  multipart: [
    {
      name: "request",
      value: JSON.stringify({
        model: "jev-latest",
        state: { door: "a3f1c2e8-door" },
        assets: { "a3f1c2e8-door": { type: "image", part: "door-photo" } },
        questions: {
          person_present: { type: "noul", instructions: "Is there a person in `door`?" },
        },
      }),
    },
    {
      name: "door-photo",
      data: Uint8Array.fromBase64(JPEG),
      mediaType: "image/jpeg",
      filename: "door-camera.jpg",
    },
  ],
};

/** The assets of {@link typesafePictures}, each of its own bytes. */
export const pictureAssets = {
  "e48a6f30-cam": { type: "image", format: "png", data_base64: PNG },
  "0b6c51aa-thumb": { type: "image", format: "jpg", data_base64: jpeg(1) },
  "4fd2e7b9-palm1": { type: "image", format: "jpg", data_base64: jpeg(2) },
  "c83a0e15-palm2": { type: "image", format: "jpg", data_base64: jpeg(3) },
  "a7e94d02-fist": { type: "image", format: "jpg", data_base64: jpeg(4) },
  "9a21c7d3-badge": { type: "image", format: "jpg", data_base64: jpeg(5) },
};

/**
 * The images guide's examples of references: options defined by pictures, a picture in the
 * text of instructions, and levels defined by pictures, with the assets that the guide leaves
 * out.
 */
export const typesafePictures = post(
  "/v1",
  "/systemone",
  {
    model: "jev-latest",
    state: { camera: "e48a6f30-cam" },
    questions: {
      gesture: {
        type: "choice",
        instructions: "Which gesture is the hand in `camera` making?",
        criteria: {
          thumbs_up: "0b6c51aa-thumb",
          open_palm: {
            description: "A hand held up with the palm facing the camera.",
            examples: ["4fd2e7b9-palm1", "c83a0e15-palm2"],
          },
          fist: "a7e94d02-fist",
          none: "No hand, or a hand that matches none of the examples.",
        },
      },
      is_badge_holder: {
        type: "noul",
        instructions:
          "Is the person in `camera` the same person as in this badge photo: 9a21c7d3-badge?",
        criteria: {
          true: { description: "Correctly matched", examples: ["9a21c7d3-badge"] },
          false: "A different person.",
        },
      },
      openness: {
        type: "score",
        instructions: "How open is the hand in `camera`?",
        criteria: ["a7e94d02-fist", "Half open", "4fd2e7b9-palm1"],
      },
    },
    assets: pictureAssets,
  },
  { "typesafe-danger-zone-images": "true" },
);

/** A request with the long-context header, and a state that is a list of JSON. */
export const typesafeLongContext = post(
  "/v1",
  "/systemone",
  {
    model: "jev-1.14.0",
    state: [
      { seconds_ago: 2, event: "door opened" },
      { seconds_ago: 0, event: "door closed" },
    ],
    questions: { closed: { type: "noul", instructions: null, criteria: { true: "It is shut." } } },
  },
  { "typesafe-danger-zone-long-context": "true" },
);

/** The OpenAPI document's example of a validation error, and a body that breaks a rule. */
export const typesafeErrors = {
  validation: {
    status: 422,
    body: { detail: [{ loc: ["body", "state"], msg: "Field required", type: "missing" }] },
  },
  rule: { status: 400, body: { detail: "max_tokens_exceeded: the request is too long" } },
  overloaded: { status: 529, body: { detail: "Overloaded" } },
};

// --- OpenAI's Decisions API -------------------------------------------------------------------

const openaiUsage = {
  input_tokens: 42,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: 0,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 42,
};

/** The API reference's example. */
export const openaiPredicate = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: "The package arrived with a broken screen.",
  questions: [
    {
      type: "predicate",
      name: "damaged",
      instructions: "Does the customer report a damaged item?",
    },
  ],
});
/** Its answer. */
export const openaiPredicateAnswer = {
  model: "gpt-6-luna",
  answers: [{ type: "predicate", name: "damaged", probability: 0.95 }],
  usage: openaiUsage,
};

/** The guide's choice, which routes a complaint. */
export const openaiChoice = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: "I was charged twice for my order.",
  questions: [
    {
      type: "choice",
      name: "department",
      instructions: "Which department should handle this complaint?",
      choices: [
        { value: "billing", description: "Payments, invoices, and refunds." },
        { value: "technical", description: "Problems using the product." },
        { value: "shipping", description: "Delivery and tracking." },
        { value: "other", description: "Requests outside these categories." },
      ],
    },
  ],
});
/** The guide's answer to it, with the model and usage that the guide leaves out. */
export const openaiChoiceAnswer = {
  model: "gpt-6-luna",
  answers: [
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
  ],
  usage: openaiUsage,
};

/** The guide's score of a severity. */
export const openaiScore = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: "Export fails in Safari but works in Chrome.",
  questions: [
    {
      type: "score",
      name: "severity",
      instructions: "How severe is this issue?",
      levels: [
        { label: "Cosmetic", description: "Appearance only; no lost functionality." },
        { label: "Workaround available", description: "A task fails, but another way works." },
        { label: "Fully blocked", description: "A task fails with no workaround." },
      ],
    },
  ],
});
/** The guide's illustrative answer to it, with the model and usage that it leaves out. */
export const openaiScoreAnswer = {
  model: "gpt-6-luna",
  answers: [
    {
      type: "score",
      name: "severity",
      score: 1.1,
      probabilities: [
        { value: 0, label: "Cosmetic", probability: 0.1 },
        { value: 1, label: "Workaround available", probability: 0.7 },
        { value: 2, label: "Fully blocked", probability: 0.2 },
      ],
      confidence: 0.55,
    },
  ],
  usage: openaiUsage,
};

/** The guide's JSON evidence. */
export const openaiJson = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: [
    {
      role: "user",
      content: [
        { type: "input_text", text: "Evaluate the ticket using the order evidence." },
        {
          type: "input_json",
          data: {
            ticket: { body: "Please refund the duplicate charge." },
            order: { charges: [49, 49] },
          },
        },
      ],
    },
  ],
  questions: [
    {
      type: "predicate",
      name: "duplicate_charge",
      instructions: "Does the ticket describe a duplicate charge supported by the order?",
    },
  ],
});

/** The guide's check of a photo, with TypeSafe's PNG for the guide's `$IMAGE_BASE64`. */
export const openaiImage = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: [
    {
      role: "user",
      content: [
        { type: "input_text", text: "Inspect the product in this photo." },
        { type: "input_image", image_url: `data:image/png;base64,${PNG}`, detail: "high" },
      ],
    },
  ],
  questions: [
    {
      type: "predicate",
      name: "visible_damage",
      instructions:
        "Does the product have visible damage, such as a crack, tear, or dent? Ignore shadows and damage to the packaging.",
    },
  ],
});

/** The guide's images in the instructions of a question. */
export const openaiInstructionImages = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: [
    {
      role: "user",
      content: [
        { type: "input_text", text: "The shared image is reference image A." },
        { type: "input_image", image_url: "https://example.com/reference.jpg" },
      ],
    },
  ],
  questions: [
    {
      type: "predicate",
      name: "candidate_matches_reference",
      instructions: [
        {
          type: "input_text",
          text: "Is candidate image B a derivative or variant of reference image A, including recompression or resizing?",
        },
        { type: "input_image", image_url: "https://example.com/candidate.jpg" },
      ],
    },
  ],
});

/**
 * A conversation after the SDK's types: a developer message, user messages one after another, a
 * tool call and its output, and an assistant's message, with the other fields of a request and
 * an unnamed choice of boolean values.
 */
export const openaiConversation = post("/v1", "/decisions", {
  model: "gpt-6-luna",
  input: [
    { role: "developer", content: "Judge only what the customer says." },
    { type: "message", role: "user", content: "My order hasn't arrived." },
    {
      role: "user",
      content: [
        {
          type: "input_text",
          text: "Order 1042, shipped on Monday.",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    },
    { type: "function_call", call_id: "call_1", name: "track_order", arguments: '{"order":1042}' },
    { type: "function_call_output", call_id: "call_1", output: "In transit, delayed." },
    {
      role: "assistant",
      content: [{ type: "output_text", text: "Your order is delayed." }],
      phase: "final_answer",
    },
  ],
  questions: [
    { type: "predicate", name: "late", instructions: "Is the order late?" },
    {
      type: "choice",
      instructions: "Should the agent apologize?",
      choices: [{ value: true }, { value: false, description: "No apology is due." }],
    },
  ],
  prompt_cache_key: "support-1042",
  prompt_cache_options: { mode: "explicit", ttl: "30m" },
  safety_identifier: "user-42",
});
/** An answer to it, after the SDK's types, with a refusal for the unnamed question. */
export const openaiConversationAnswer = {
  model: "gpt-6-luna",
  answers: [
    { type: "predicate", name: "late", probability: 0.88 },
    { type: "refusal", name: null },
  ],
  usage: {
    input_tokens: 2048,
    input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
    output_tokens: 0,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2048,
  },
};

/** An error in OpenAI's error object, after the SDK's `ErrorObject`. */
export const openaiError = {
  status: 400,
  body: {
    error: {
      message: "Invalid value for 'questions': at least 1 question is required.",
      type: "invalid_request_error",
      param: "questions",
      code: null,
    },
  },
};

// --- OpenRouter's Decisions API ---------------------------------------------------------------

/** The OpenAPI document's example. */
export const openrouterRequest = post("/alpha", "/decisions", {
  model: "typesafe/jev-1.13",
  questions: {
    is_bug: {
      criteria: {
        false: "The customer is asking a question or requesting a feature.",
        true: "The customer describes broken or unexpected product behavior.",
      },
      instructions: "Is the customer reporting a software defect?",
      type: "noul",
    },
    team: {
      criteria: {
        account: "Login, permissions, or profile issues.",
        frontend: "Rendering, layout, or browser compatibility issues.",
        payments: "Checkout, billing, or payment processing issues.",
      },
      instructions: "Which team should own this ticket?",
      type: "choice",
    },
    urgency: {
      criteria: [
        "Can wait for the next release",
        "Should be fixed this week",
        "Blocking revenue right now",
      ],
      instructions: "How urgent is this ticket?",
      type: "score",
    },
  },
  state: {
    customer_tier: "enterprise",
    ticket: "My checkout page shows a blank screen after I click Pay. I have tried two browsers.",
  },
});
/** Its answer. */
export const openrouterAnswer = {
  answers: {
    is_bug: { noul: 0.96, type: "noul" },
    team: {
      choice: "payments",
      confidence: 0.75,
      probabilities: { account: 0, frontend: 0.16, payments: 0.84 },
      type: "choice",
    },
    urgency: {
      confidence: 0.99,
      legend: {
        "0": "Can wait for the next release",
        "1": "Should be fixed this week",
        "2": "Blocking revenue right now",
      },
      probabilities: { "0": 0, "1": 0.01, "2": 0.99 },
      score: 1.99,
      type: "score",
    },
  },
  id: "gen-dec-1789738314-X5e5eKGQdvR9rblyX250",
  model: "typesafe/jev-1.13-20260917",
  provider: "TypeSafe",
  usage: { cost: 1.9992e-5, input_tokens: 476, output_tokens: 70 },
};

/** The multimodal guide's quickstart, with TypeSafe's PNG for its `$IMAGE`. */
export const openrouterImage = post("/alpha", "/decisions", {
  model: "cloudflare/clef-flash",
  state: [
    "Listing title: Red square sticker",
    { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
  ],
  questions: {
    matches_title: { type: "noul", instructions: "The photo shows the item in the title." },
    color: {
      type: "choice",
      instructions: "What color is the item?",
      criteria: { red: null, green: null, blue: null },
    },
  },
});
/** Its answer. */
export const openrouterImageAnswer = {
  model: "cloudflare/clef-flash",
  answers: {
    matches_title: { type: "noul", noul: 0.8607 },
    color: {
      type: "choice",
      choice: "red",
      probabilities: { red: 0.9844, green: 0.008, blue: 0.0076 },
      confidence: 0.9536,
    },
  },
  usage: { input_tokens: 289, output_tokens: 0, cost: 0.00002601 },
  id: "gen-dec-1791209504-cXRBLHSCBmsjQX93jkWe",
  provider: "Cloudflare",
};

/**
 * The multimodal guide's parts of audio, video, documents, and images, in one state, with the
 * fields of a request that route it.
 */
export const openrouterMedia = post("/alpha", "/decisions", {
  model: "google/gemini-decision-1",
  state: [
    "A support call, its screen recording, and the invoice.",
    { type: "input_audio", input_audio: { data: WAV, format: "wav" } },
    { type: "input_audio", input_audio: { data: WAV, format: "mpeg" } },
    { type: "video_url", video_url: { url: `data:video/mp4;base64,${MP4}` } },
    {
      type: "file",
      file: { file_data: `data:application/pdf;base64,${PDF}`, filename: "invoice.pdf" },
    },
    { type: "image_url", image_url: { url: "https://example.com/screen.png", detail: "high" } },
  ],
  questions: {
    refund: { type: "noul", instructions: "Does the caller ask for a refund?" },
  },
  provider: { order: ["google-ai-studio"], allow_fallbacks: false },
  session_id: "session-1234",
  trace: { trace_id: "trace-1" },
  user: "user-42",
});

/** The multimodal guide's assets, as TypeSafe's SDK writes them, with distinct bytes. */
export const openrouterAssets = post("/alpha", "/decisions", {
  model: "typesafe/jev-1.14",
  state: { photo: "a3f1c2e8-found" },
  assets: {
    "a3f1c2e8-found": { type: "image", format: "jpg", data_base64: jpeg(6) },
    "77b0d4a1-poster": { type: "image", format: "jpg", data_base64: jpeg(7) },
  },
  questions: {
    same_dog: {
      type: "noul",
      instructions: "Is the dog in `photo` the same dog as in this picture: 77b0d4a1-poster?",
    },
  },
});

/** The guide's box question, with TypeSafe's PNG for its cut base64. */
export const openrouterBox = post("/alpha", "/decisions", {
  model: "typesafe/jev-1.14",
  state: [
    "Photo from vehicle inspection:",
    { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
  ],
  questions: {
    damage_area: {
      type: "box",
      instructions: "Locate the dent on the front bumper in the vehicle photo.",
    },
  },
});
/** The guide's answer to it, with the model and usage that it leaves out. */
export const openrouterBoxAnswer = {
  model: "typesafe/jev-1.14-20261014",
  answers: {
    damage_area: {
      type: "box",
      box: { top: 0.42, bottom: 0.68, left: 0.15, right: 0.48 },
      confidence: 0.941,
    },
  },
  usage: { input_tokens: 300, output_tokens: 20, input_tokens_details: { cached_tokens: 128 } },
};

/** The guide's refusal, with the model and usage that it leaves out. */
export const openrouterRefusal = {
  model: "openai/gpt-6-luna-decisions",
  answers: {
    safe_question: { type: "noul", noul: 0.92, confidence: 0.92 },
    flagged_question: { type: "refusal" },
  },
  usage: { input_tokens: 50, output_tokens: 0 },
};

/** The OpenAPI document's examples of errors. */
export const openrouterErrors = {
  badRequest: {
    status: 400,
    body: { error: { code: 400, message: "Invalid request parameters" } },
  },
  badGateway: { status: 502, body: { error: { code: 502, message: "Provider returned error" } } },
  timeout: {
    status: 524,
    body: { error: { code: 524, message: "Request timed out. Please try again later." } },
  },
  overloaded: { status: 529, body: { error: { code: 529, message: "Provider returned error" } } },
};

// --- Perplexity's Decisions API ---------------------------------------------------------------

/** The documentation's example. */
export const perplexityRequest = post("/v1", "/decisions", {
  model: "pplx-decider-latest",
  state: {
    title: "Battery died after two weeks",
    review: "The headphones sound great, but the battery stopped charging after two weeks.",
  },
  questions: {
    defect: { type: "noul", instructions: "Does the review report a product defect?" },
    sentiment: {
      type: "choice",
      instructions: "What is the overall sentiment of the review?",
      criteria: {
        positive: "Mostly satisfied",
        mixed: "Praise and complaints in one review",
        negative: "Mostly dissatisfied",
      },
    },
    severity: {
      type: "score",
      instructions: "How severe is the reported problem?",
      criteria: ["Cosmetic", "Inconvenient", "Product unusable"],
    },
  },
});
/** Its answer, whose confidences are Perplexity's formulas. */
export const perplexityAnswer = {
  model: "pplx-decider-latest",
  answers: {
    defect: { type: "noul", noul: 0.9424522889347015 },
    sentiment: {
      type: "choice",
      choice: "mixed",
      confidence: 0.9255246944002182,
      probabilities: {
        positive: 0.020649883775315993,
        mixed: 0.9503497962668123,
        negative: 0.02900031995787183,
      },
    },
    severity: {
      type: "score",
      score: 1.7838686319784252,
      confidence: 0.7838686319784252,
      legend: { "0": "Cosmetic", "1": "Inconvenient", "2": "Product unusable" },
      probabilities: {
        "0": 0.008423954913615923,
        "1": 0.199283458194343,
        "2": 0.7922925868920411,
      },
    },
  },
  usage: { input_tokens: 367, output_tokens: 3 },
};

/** The documentation's image as an item of state, with TypeSafe's PNG for its cut base64. */
export const perplexityImage = post("/v1", "/decisions", {
  model: "pplx-decider-latest",
  state: [
    "Which color is the square?",
    { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
  ],
  questions: { color: { type: "choice", criteria: { red: null, blue: "Any shade of blue" } } },
});

/** An image as an object value of state, which the documentation allows at any depth. */
export const perplexityNested = post("/v1", "/decisions", {
  model: "pplx-decider-latest",
  state: {
    listing: "Red square sticker",
    photo: { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
  },
  questions: { matches: { type: "noul", instructions: "Does the photo show the listing?" } },
});

const aeropress =
  "The AeroPress arrived with a cracked filter cap. I emailed help@brewco.example on Monday and nobody replied.";

/** The documentation's locate question, with a noul question next to it. */
export const perplexityLocate = post("/v1", "/decisions", {
  model: "pplx-decider-v1.3",
  state: aeropress,
  questions: {
    email: { type: "locate", instructions: "email address" },
    unhappy: { type: "noul", instructions: "Is the customer unhappy?" },
  },
});
/** The documentation's locate answer, with a noul answer and the usage that it leaves out. */
export const perplexityLocateAnswer = {
  model: "pplx-decider-v1.3",
  answers: {
    email: {
      type: "locate",
      spans: [{ start: 59, end: 78, text: "help@brewco.example", score: 0.999974250793457 }],
    },
    unhappy: { type: "noul", noul: 0.97 },
  },
  usage: { input_tokens: 64, output_tokens: 2 },
};

/** The documentation's web grounding. */
export const perplexityGrounding = post("/v1", "/decisions", {
  model: "pplx-decider-latest",
  mode: "web_grounding",
  state: "Claim: The James Webb Space Telescope launched in December 2021.",
  questions: { supported: { type: "noul", instructions: "Is the claim true?" } },
});
/** Its answer, with one of its five search results. */
export const perplexityGroundingAnswer = {
  model: "pplx-decider-latest",
  answers: { supported: { type: "noul", noul: 0.9983307784830786 } },
  usage: {
    input_tokens: 1663,
    output_tokens: 1,
    tool_calls_details: { search_web: { invocation: 1 } },
  },
  search_results: [
    {
      title: "NASA - NSSDCA - Spacecraft - Details",
      url: "https://nssdc.gsfc.nasa.gov/nmc/spacecraft/display.action?id=2021-130A",
      snippet: "... JWST launched on 25 December 2021 ...",
      last_updated: "2026-11-04",
    },
  ],
};

/** The OpenAPI document's examples of errors. */
export const perplexityErrors = {
  badRequest: {
    status: 400,
    body: {
      error: {
        message:
          "Invalid model 'pplx-decidr-latest'. Permitted models can be found in the documentation at https://docs.perplexity.ai/docs/getting-started/models.",
        type: "invalid_request_error",
        param: null,
        code: null,
      },
    },
  },
  unauthorized: {
    status: 401,
    body: {
      error: {
        message:
          "Invalid API key provided. You can find your API key at https://console.perplexity.ai.",
        type: "invalid_api_key",
        code: 401,
      },
    },
  },
  tooLarge: {
    status: 413,
    body: {
      error: {
        code: null,
        message: "request body exceeds the maximum allowed size of 33554432 bytes",
        param: null,
        type: "invalid_request_error",
      },
    },
  },
  tooMany: {
    status: 429,
    body: {
      error: {
        code: null,
        message: "Request rate limit exceeded, please try again later.",
        param: null,
        type: "too_many_requests",
      },
    },
  },
};

// --- Cloudflare's Clef ------------------------------------------------------------------------

/** The model page's example. */
export const clefRequest: AiHttpRequest = {
  method: "POST",
  path: "/run/@cf/cloudflare/clef-flash",
  body: {
    model: "clef-flash",
    state: "Checkout has been failing for every customer for the last hour.",
    questions: {
      urgent: { type: "noul", instructions: "Is this support request urgent?" },
      team: {
        type: "choice",
        instructions: "Which team should handle this request?",
        criteria: {
          billing: "Payments, invoices, and refunds",
          technical: "Outages, errors, and configuration",
          sales: "Plans and upgrades",
        },
      },
      severity: {
        type: "score",
        instructions: "How severe is the customer impact?",
        criteria: ["No impact", "Minor", "Major", "Critical"],
      },
    },
  },
};
/**
 * An answer to it in the REST envelope. Cloudflare publishes no captured answer: the result
 * follows the model's output schema.
 */
export const clefAnswer = {
  result: {
    model: "clef-flash",
    answers: {
      urgent: { type: "noul", noul: 0.97 },
      team: {
        type: "choice",
        choice: "technical",
        probabilities: { billing: 0.02, technical: 0.95, sales: 0.03 },
        confidence: 0.9,
      },
      severity: {
        type: "score",
        score: 2.59,
        legend: { "0": "No impact", "1": "Minor", "2": "Major", "3": "Critical" },
        probabilities: { "0": 0.01, "1": 0.04, "2": 0.3, "3": 0.65 },
        confidence: 0.65,
      },
    },
    usage: { input_tokens: 212, output_tokens: 0 },
  },
  success: true,
  errors: [],
  messages: [],
};

/** Clef Omni's lists of media, after its input schema. */
export const clefOmni: AiHttpRequest = {
  method: "POST",
  path: "/run/@cf/cloudflare/clef-omni",
  body: {
    model: "clef-omni",
    state: "A doorbell camera's clip, its sound, and two stills from it.",
    questions: { person: { type: "noul", instructions: "Is a person at the door?" } },
    images: [`data:image/png;base64,${PNG}`, `data:image/jpeg;base64,${JPEG}`],
    audio: [`data:audio/wav;base64,${WAV}`],
    videos: [`data:video/mp4;base64,${MP4}`],
  },
};

/** The OpenAPI document's error of a model's endpoint, and one with an internal code. */
export const clefErrors = {
  badRequest: {
    status: 400,
    body: { errors: [{ message: "Bad input: questions is required" }], result: {}, success: false },
  },
  coded: {
    status: 404,
    body: { errors: [{ code: 3042, message: "Invalid model ID" }], result: {}, success: false },
  },
};
