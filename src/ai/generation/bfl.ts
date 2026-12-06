/**
 * Black Forest Labs' FLUX API, `bfl.flux`: requests to the endpoint of the model, with the fields
 * of that endpoint's schema, and the tasks they start, polled only at the `polling_url` that the
 * start answers with, once that URL is checked to be BFL's.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#http-requests-and-responses
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
 */
import { RackError } from "../../errors.ts";
import {
  type AiError,
  define,
  type Extensions,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  type Outcome,
  type Output,
  table,
  type Unmapped,
  type VendorItem,
} from "../common.ts";
import { type AiHttpRequest, type AiHttpResponse, allowedUrl } from "../http.ts";
import type {
  GenerationInput,
  GenerationMediaOutput,
  GenerationRequest,
  GenerationTask,
  GenerationWriteOptions,
} from "./form.ts";
import {
  answerBody,
  checkAnswer,
  Fields,
  fromRawBase64,
  type GenerationModule,
  jsonBody,
  mapValue,
  mediaOf,
  pathPart,
  type RequestField,
  readAspect,
  readTier,
  required,
  Statuses,
  segment,
  settle,
  statusOf,
  typeOfStatus,
  unmappedFields,
  urlOrBase64,
  writeAspect,
  writeTier,
} from "./shared.ts";

const API = "bfl.flux";

const FORMATS = new Map([
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);
const FORMAT_OF = new Map([...FORMATS].map(([name, type]) => [type, name]));

/** BFL's statuses; the first value of each of the form's statuses is the one the writer writes. */
const STATUSES = new Statuses([
  ["Pending", "queued"],
  ["Generating", "running"],
  ["Reasoning", "running"],
  // The answer to a start with webhook_url, which has no polling_url.
  ["processing", "running"],
  ["Ready", "succeeded"],
  ["Error", "failed"],
  ["Failed", "failed"],
  ["No Card Generated", "failed"],
  ["Content Moderated", "failed"],
  ["Request Moderated", "failed"],
  ["Task not found", "failed"],
]);
/** The statuses of a failed task by the type of its error, the one the writer writes first. */
const MODERATED = ["Content Moderated", "Request Moderated"] as const;
const NOT_FOUND = ["Task not found"] as const;
const FAILED = ["Error", "Failed", "No Card Generated"] as const;

/** The fields of references from `input_image` to `input_image_8`. */
const INPUT_IMAGES = [
  "input_image",
  ...Array.from({ length: 7 }, (_, index) => `input_image_${index + 2}`),
];

// --- Endpoints --------------------------------------------------------------------------------

/** A field of an endpoint's schema that the form maps. */
type Field =
  | "prompt"
  | "size"
  | "aspect_ratio"
  | "resolution"
  | "duration"
  | "seed"
  | "output_format"
  | "user"
  | "webhook_url"
  | "generate_audio";

/** The fields of the form that each field of a schema maps; `size` is `width` and `height`. */
const FORM_FIELDS: Readonly<Record<Field, readonly RequestField[]>> = {
  prompt: ["prompt"],
  size: ["width", "height"],
  aspect_ratio: ["aspectRatio"],
  resolution: ["resolution"],
  duration: ["duration"],
  seed: ["seed"],
  output_format: ["format"],
  user: ["userId"],
  webhook_url: ["callbackUrl"],
  generate_audio: ["audio"],
};

/** What an endpoint takes. */
interface Endpoint {
  /** What it generates. */
  readonly output: "image" | "video";
  /** The fields of its schema that the form maps. */
  readonly fields: readonly Field[];
  /** Its field of `enhancePrompt`: `disable_pup`, inverted, or `prompt_upsampling`. */
  readonly enhance?: "disable_pup" | "prompt_upsampling";
  /** The field of its references, and how many it takes. */
  readonly references?: {
    readonly field: "images" | "image" | "input_image" | "image_prompt";
    readonly most: number;
  };
  /** How many references it takes beside a mask, which it takes as `mask` of the mode `white`. */
  readonly mask?: number;
  /** Its values of `output_format`. */
  readonly formats?: readonly string[];
  /** Its values of `resolution`, in its case. */
  readonly tiers?: readonly string[];
  /** Whether it takes frames as `keyframes`, and so has a `mode` that follows its inputs. */
  readonly keyframes?: boolean;
  /** Its field of a source video. */
  readonly source?: "start_video" | "video" | "input_video";
}

/** The values of `OutputFormat` in BFL's `openapi.json`. */
const OUTPUT_FORMATS = ["jpeg", "png", "webp"];
/** The values of `output_format` of FLUX 3.1 Image and FLUX 3 Image [klein]. */
const FLUX3_FORMATS = ["jpeg", "png"];
const IMAGE = { field: "image", most: 1 } as const;
const IMAGE_PROMPT = { field: "image_prompt", most: 1 } as const;
const IMAGES = { field: "images", most: 10 } as const;
const FOUR = { field: "input_image", most: 4 } as const;
const EIGHT = { field: "input_image", most: 8 } as const;

/** The fields of the endpoints with dimensions, from FLUX.1 [dev] to FLUX.2. */
const SIZED: readonly Field[] = ["prompt", "size", "seed", "output_format", "user", "webhook_url"];
/** The fields of the endpoints with an aspect ratio in place of dimensions. */
const RATIOED: readonly Field[] = [
  "prompt",
  "aspect_ratio",
  "seed",
  "output_format",
  "user",
  "webhook_url",
];
/** The fields of the endpoints that edit an image in place. */
const EDITS: readonly Field[] = ["prompt", "seed", "output_format", "user", "webhook_url"];

const DEV: Endpoint = {
  output: "image",
  fields: SIZED,
  enhance: "prompt_upsampling",
  references: IMAGE_PROMPT,
  formats: OUTPUT_FORMATS,
};
const ULTRA: Endpoint = {
  output: "image",
  fields: RATIOED,
  enhance: "prompt_upsampling",
  references: IMAGE_PROMPT,
  formats: OUTPUT_FORMATS,
};
const KONTEXT: Endpoint = {
  output: "image",
  fields: RATIOED,
  enhance: "prompt_upsampling",
  references: FOUR,
  formats: OUTPUT_FORMATS,
};
const KLEIN: Endpoint = {
  output: "image",
  fields: SIZED,
  references: FOUR,
  formats: OUTPUT_FORMATS,
};
const FLUX2: Endpoint = {
  output: "image",
  fields: SIZED,
  enhance: "disable_pup",
  references: EIGHT,
  formats: OUTPUT_FORMATS,
};

/**
 * The endpoints by their path, after their schemas in BFL's `openapi.json` of 2026-12-05. An
 * endpoint that the table lacks takes what {@link byName} says.
 */
const ENDPOINTS = table<Endpoint>({
  "flux-3.1-image": {
    output: "image",
    fields: [
      "prompt",
      "size",
      "aspect_ratio",
      "resolution",
      "output_format",
      "user",
      "webhook_url",
    ],
    references: IMAGES,
    mask: 9,
    formats: FLUX3_FORMATS,
    tiers: [
      ...["1MP", "2MP", "4MP", "8MP", "12MP", "16MP", "1k", "2k", "4k"],
      ...["hd", "fhd", "qhd", "uhd", "match_first_image", "auto"],
    ],
  },
  "flux-3-image": {
    output: "image",
    fields: ["prompt", "size", "aspect_ratio", "resolution", "user"],
    references: IMAGES,
    tiers: ["768sq", "1k", "1.5k", "2k", "4k", "match_input"],
  },
  "flux-3-image-klein": {
    output: "image",
    fields: ["prompt", "size", "aspect_ratio", "resolution", "seed", "output_format", "user"],
    references: IMAGES,
    formats: FLUX3_FORMATS,
    tiers: ["768sq", "1k", "1.5k", "2k", "4k"],
  },
  "flux-3-video": {
    output: "video",
    fields: ["prompt", "aspect_ratio", "resolution", "duration", "user", "generate_audio"],
    tiers: ["hd", "fhd", "qhd", "uhd"],
    keyframes: true,
    source: "start_video",
  },
  "flux-tools/video-edit-v1": { output: "video", fields: ["prompt", "user"], source: "video" },
  "flux-tools/video-upscale-v1": {
    output: "video",
    fields: ["prompt", "user", "webhook_url"],
    source: "input_video",
  },
  "flux-tools/erase-v1": {
    output: "image",
    fields: ["seed", "output_format", "user", "webhook_url"],
    references: IMAGE,
    mask: 1,
    formats: OUTPUT_FORMATS,
  },
  "flux-tools/deblur-v1": {
    output: "image",
    fields: ["seed", "output_format", "user", "webhook_url"],
    references: IMAGE,
    formats: OUTPUT_FORMATS,
  },
  "flux-tools/outpainting-v1": {
    output: "image",
    fields: ["prompt", "size", "output_format", "user"],
    enhance: "disable_pup",
    references: { field: "input_image", most: 1 },
    formats: OUTPUT_FORMATS,
  },
  "flux-pro-1.0-fill": {
    output: "image",
    fields: EDITS,
    enhance: "prompt_upsampling",
    references: IMAGE,
    mask: 1,
    formats: OUTPUT_FORMATS,
  },
  "flux-pro-1.0-expand": {
    output: "image",
    fields: EDITS,
    enhance: "prompt_upsampling",
    references: IMAGE,
    formats: OUTPUT_FORMATS,
  },
  "flux-dev": DEV,
  "flux-pro-1.1": DEV,
  "flux-pro-1.1-ultra": ULTRA,
  "flux-pro-1.1-ultra-finetuned": ULTRA,
  "flux-kontext-pro": KONTEXT,
  "flux-kontext-max": KONTEXT,
  "flux-2-klein-4b": KLEIN,
  "flux-2-klein-9b": KLEIN,
  "flux-2-klein-9b-preview": KLEIN,
  "flux-2-pro": FLUX2,
  "flux-2-pro-preview": FLUX2,
  "flux-2-max": FLUX2,
  "flux-2-flex": { ...FLUX2, enhance: "prompt_upsampling" },
});

/**
 * What an endpoint that the table lacks takes, by the start of its name, as before the table:
 * BFL's answer says whether it takes the request.
 */
function byName(name: string): Endpoint {
  const flux3 = name.startsWith("flux-3-");
  const pup = name.startsWith("flux-2-pro") || name.startsWith("flux-2-max");
  const endpoint: Endpoint = {
    output: "image",
    // flux-3- models have no seed, output_format, or webhook_url.
    fields: flux3
      ? ["prompt", "size", "aspect_ratio", "resolution", "user"]
      : [
          "prompt",
          "size",
          "aspect_ratio",
          "resolution",
          "seed",
          "output_format",
          "user",
          "webhook_url",
        ],
    enhance: pup ? "disable_pup" : "prompt_upsampling",
    references: EIGHT,
    formats: OUTPUT_FORMATS,
  };
  if (flux3)
    return { ...endpoint, references: { field: "images", most: Number.POSITIVE_INFINITY } };
  if (name.startsWith("flux-pro-1.0-fill") || name.startsWith("flux-pro-1.0-expand")) {
    return { ...endpoint, references: IMAGE, mask: 1 };
  }
  if (name.startsWith("flux-pro-1.1")) return { ...endpoint, references: IMAGE_PROMPT };
  return endpoint;
}

function endpointOf(model: string | undefined): Endpoint {
  const name = model ?? "";
  return ENDPOINTS[name] ?? byName(name);
}

/** A tier in the case of the endpoint's values, and in lowercase where it has none of them. */
function tierOf(endpoint: Endpoint, tier: string): string {
  const lower = tier.toLowerCase();
  return endpoint.tiers?.find((value) => value.toLowerCase() === lower) ?? writeTier(tier, "lower");
}

/** Whether a model's name can be the path of an endpoint: no empty or dot segments. */
function isEndpoint(model: string): boolean {
  return model.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isPixels(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

// --- Requests ---------------------------------------------------------------------------------

/** A video from a URL or base64, which BFL takes as an MP4. */
function videoOf(text: string): Media | undefined {
  return mediaOf(text) ?? fromRawBase64(text, "video/mp4");
}

/** Media from a field that holds a URL or base64, which it marks as mapped. */
function mediaField(fields: Fields, key: string, video = false): Media | undefined {
  const value = fields.get(key);
  let media: Media | undefined;
  if (typeof value === "string") media = video ? videoOf(value) : mediaOf(value, true);
  if (media !== undefined) fields.take(key);
  return media;
}

function reference(media: Media): GenerationInput {
  return { type: "image", role: "reference", media };
}

/**
 * Reads flux-3-video's mode with its inputs: i2v's `keyframes` as a first frame, or as a first
 * and a last frame, and v2v's `start_video` as a source that the output extends. Keyframes of
 * another shape, such as `[seconds, image]` pairs, stay as they came, with the mode.
 */
function readMode(
  fields: Fields,
  inputs: (GenerationInput | VendorItem)[],
  request: GenerationRequest,
): void {
  const mode = fields.get("mode");
  if (mode === "t2v") fields.take("mode");
  else if (mode === "i2v") {
    const keyframes = fields.get("keyframes");
    let frames: unknown[] | undefined;
    if (typeof keyframes === "string") frames = [keyframes];
    else if (Array.isArray(keyframes) && keyframes.length === 2) frames = keyframes;
    const media = (frames ?? []).map((frame) =>
      typeof frame === "string" ? mediaOf(frame, true) : undefined,
    );
    if (media.length === 0 || media.some((item) => item === undefined)) return;
    fields.take("mode");
    fields.take("keyframes");
    for (const [index, item] of media.entries()) {
      const role = index === 0 ? "first_frame" : "last_frame";
      if (item !== undefined) inputs.push({ type: "image", role, media: item });
    }
  } else if (mode === "v2v") {
    const video = mediaField(fields, "start_video", true);
    if (video === undefined) return;
    fields.take("mode");
    inputs.push({ type: "video", role: "source", media: video });
    request.operation = "extend";
  }
}

function readInputs(fields: Fields, endpoint: Endpoint, request: GenerationRequest): void {
  const inputs: (GenerationInput | VendorItem)[] = [];
  const field = endpoint.references?.field;
  if (field === "images") {
    const images = fields.get("images");
    if (typeof images === "string") {
      const media = mediaField(fields, "images");
      if (media !== undefined) inputs.push(reference(media));
    } else if (Array.isArray(images) && images.length > 0) {
      fields.take("images");
      for (const [index, item] of images.entries()) {
        const media = typeof item === "string" ? mediaOf(item, true) : undefined;
        if (media !== undefined) inputs.push(reference(media));
        else {
          const value = { images: [keep(item, `body.images[${index}]`)] };
          inputs.push({ type: "vendor", api: API, value });
        }
      }
    }
  } else if (field === "image" || field === "image_prompt") {
    const image = mediaField(fields, field);
    if (image !== undefined) inputs.push(reference(image));
  } else if (field === "input_image") {
    // The numbered fields map up to the first one missing, so that the others keep their numbers.
    for (const key of INPUT_IMAGES.slice(0, endpoint.references?.most)) {
      const media = mediaField(fields, key);
      if (media === undefined) break;
      inputs.push(reference(media));
    }
  }
  if (endpoint.mask !== undefined) {
    const mask = mediaField(fields, "mask");
    if (mask !== undefined) {
      inputs.push({ type: "image", role: "mask", media: mask, maskMode: "white" });
    }
  }
  if (endpoint.keyframes === true) readMode(fields, inputs, request);
  else if (endpoint.source !== undefined) {
    const video = mediaField(fields, endpoint.source, true);
    if (video !== undefined) {
      inputs.push({ type: "video", role: "source", media: video });
      if (endpoint.source === "video") request.operation = "edit";
    }
  }
  if (inputs.length > 0) request.inputs = inputs;
}

function readRequest(http: AiHttpRequest): GenerationRequest {
  const model = http.method === "POST" ? pathPart(http.path, /^\/(.+)$/) : undefined;
  if (model === undefined || !isEndpoint(model)) {
    throw invalid(`${http.method} ${http.path} isn't a request of BFL's FLUX API`, {
      path: http.path,
    });
  }
  const fields = new Fields(jsonBody(http, API), "body");
  const endpoint = endpointOf(model);
  const takes = (field: Field): boolean => endpoint.fields.includes(field);
  const request: GenerationRequest = { output: endpoint.output, model };
  if (takes("prompt")) {
    const prompt = fields.string("prompt");
    if (prompt !== undefined) request.prompt = prompt;
  }
  if (takes("size")) {
    const width = fields.get("width");
    const height = fields.get("height");
    // FLUX.2 takes 0 for dimensions it chooses, which stays as it came.
    if (isPixels(width) && isPixels(height)) {
      fields.take("width");
      fields.take("height");
      request.width = width;
      request.height = height;
    }
  }
  if (takes("aspect_ratio")) {
    const ratio = fields.string("aspect_ratio");
    if (ratio !== undefined) request.aspectRatio = readAspect(ratio);
  }
  if (takes("resolution")) {
    const resolution = fields.string("resolution");
    if (resolution !== undefined) request.resolution = readTier(resolution);
  }
  if (takes("duration")) {
    // flux-3-video's "auto" stays as it came.
    const duration = fields.integer("duration");
    if (duration !== undefined) request.duration = duration;
  }
  if (takes("seed")) {
    const seed = fields.integer("seed");
    if (seed !== undefined) request.seed = seed;
  }
  if (takes("output_format")) {
    const format = fields.get("output_format");
    const type =
      typeof format === "string" && (endpoint.formats ?? []).includes(format)
        ? FORMATS.get(format)
        : undefined;
    if (type !== undefined) {
      fields.take("output_format");
      request.format = type;
    }
  }
  if (takes("webhook_url")) {
    const webhook = fields.string("webhook_url");
    if (webhook !== undefined) request.callbackUrl = webhook;
  }
  if (takes("user")) {
    const user = fields.string("user");
    if (user !== undefined) request.userId = user;
  }
  if (takes("generate_audio")) {
    const audio = fields.boolean("generate_audio");
    if (audio !== undefined) request.audio = audio;
  }
  if (endpoint.enhance === "disable_pup") {
    const disabled = fields.boolean("disable_pup");
    if (disabled !== undefined) request.enhancePrompt = !disabled;
  } else if (endpoint.enhance === "prompt_upsampling") {
    const upsampling = fields.boolean("prompt_upsampling");
    if (upsampling !== undefined) request.enhancePrompt = upsampling;
  }
  readInputs(fields, endpoint, request);
  extend(request, API, fields.rest());
  return request;
}

/**
 * The path of a model's endpoint, each segment percent-encoded, such as `/flux-tools/erase-v1`.
 *
 * @throws RackError `AI_INVALID` for a model with an empty or a dot segment, which would leave the
 *   endpoints of the API.
 */
function pathOf(model: string): string {
  if (!isEndpoint(model)) {
    throw invalid(`the model "${model}" of ${API} isn't the path of an endpoint`, {
      path: "model",
      model,
    });
  }
  return `/${model.split("/").map(segment).join("/")}`;
}

/** Whether an input is a frame of a role that an endpoint can write. */
function writableFrame(input: unknown, role: string): boolean {
  if (!isRecord(input)) return false;
  const known = input as unknown as GenerationInput;
  return known.type === "image" && known.role === role && urlOrBase64(known.media) !== undefined;
}

/** Whether an input is a mask that an endpoint takes, of the mode `white`. */
function writableMask(input: unknown, endpoint: Endpoint): boolean {
  if (endpoint.mask === undefined || !isRecord(input)) return false;
  const known = input as unknown as GenerationInput;
  return (
    known.type === "image" &&
    known.role === "mask" &&
    known.maskMode !== "alpha" &&
    urlOrBase64(known.media) !== undefined
  );
}

/**
 * Writes a request's inputs into the fields of the endpoint, and for flux-3-video its `mode`.
 *
 * @returns Whether it wrote a source video.
 */
function writeInputs(
  request: GenerationRequest,
  out: Output,
  body: Record<string, unknown>,
  endpoint: Endpoint,
): boolean {
  const inputs = request.inputs ?? [];
  const images: unknown[] = [];
  const used = new Set<string>();
  let references = 0;
  // flux-3.1-image takes one reference fewer beside a mask.
  const masked = inputs.some((input) => writableMask(input, endpoint));
  const most = (masked ? endpoint.mask : endpoint.references?.most) ?? 0;
  // flux-3-video's keyframes begin with the first frame: a last frame needs one, and its i2v
  // takes no source.
  const framed =
    endpoint.keyframes === true && inputs.some((input) => writableFrame(input, "first_frame"));
  const frames: string[] = [];
  let source: string | undefined;
  const placeOf = (input: GenerationInput): string | undefined => {
    const { role, type } = input;
    if (role === "mask") {
      const fits = type === "image" && endpoint.mask !== undefined && input.maskMode !== "alpha";
      return fits && !used.has("mask") ? "mask" : undefined;
    }
    if (role === "reference") {
      const field = endpoint.references?.field;
      if (type !== "image" || field === undefined || references >= most) return undefined;
      return field === "input_image" ? INPUT_IMAGES[references] : field;
    }
    if (role === "first_frame" || role === "last_frame") {
      return type === "image" && framed && !used.has(role) ? role : undefined;
    }
    if (role === "source") {
      const fits = type === "video" && endpoint.source !== undefined && !framed;
      return fits && !used.has("source") ? "source" : undefined;
    }
    return undefined;
  };
  const write = (input: unknown, at: string): void => {
    if (!isRecord(input)) return;
    if (input.type === "vendor") {
      if (input.api !== API || !isRecord(input.value)) {
        settleItem(out.unmapped("item", at, input, "fail"), at);
        return;
      }
      const value = input.value as Record<string, unknown>;
      const others: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        if (
          key === "images" &&
          endpoint.references?.field === "images" &&
          Array.isArray(value.images)
        ) {
          images.push(...value.images);
        } else define(others, key, value[key]);
      }
      mergeInto(body, others);
      return;
    }
    const known = input as unknown as GenerationInput;
    const media = known.type === "image" || known.type === "video" ? known.media : undefined;
    const text = media === undefined ? undefined : urlOrBase64(media);
    const place = text === undefined ? undefined : placeOf(known);
    if (text === undefined || place === undefined) {
      settleItem(out.unmapped("item", at, input, "fail"), at);
      return;
    }
    used.add(place);
    if (place === "first_frame") frames[0] = text;
    else if (place === "last_frame") frames[1] = text;
    else if (place === "source") source = text;
    else if (place === "images") {
      images.push(text);
      references++;
    } else {
      body[place] = text;
      if (place !== "mask") references++;
    }
    // A reference is a string in BFL's request, so its fields go into the request.
    out.extensions(known.extensions, at, body);
  };
  const settleItem = (outcome: Outcome, at: string): void => {
    if ("replace" in outcome) out.replacement(() => write(outcome.replace, at));
    else if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${at} must be an object of fields`, {
          path: at,
        });
      }
      mergeInto(body, outcome.raw);
    }
  };
  for (const [index, input] of inputs.entries()) write(input, `inputs[${index}]`);
  if (images.length > 0) body.images = images;
  if (endpoint.keyframes === true) {
    const [first, last] = frames;
    if (first !== undefined) {
      body.mode = "i2v";
      body.keyframes = last === undefined ? first : [first, last];
    } else if (source !== undefined) {
      body.mode = "v2v";
      body.start_video = source;
    } else body.mode = "t2v";
  } else if (source !== undefined && endpoint.source !== undefined) body[endpoint.source] = source;
  return source !== undefined;
}

function writeRequest(request: GenerationRequest, out: Output): AiHttpRequest {
  const body: Record<string, unknown> = {};
  const endpoint = endpointOf(request.model);
  if (request.output !== endpoint.output) settle(out, "output", request.output, "fail", body);
  let path = "/";
  if (request.model === undefined) required(out, "model", body);
  else path = pathOf(request.model);
  // A field of the form that the endpoint's schema lacks is unmapped, as for any API.
  const takes = (field: Field): boolean => endpoint.fields.includes(field);
  const mapped: RequestField[] = [
    "model",
    ...endpoint.fields.flatMap((field) => FORM_FIELDS[field]),
  ];
  if (endpoint.enhance !== undefined) mapped.push("enhancePrompt");
  if (endpoint.source === "start_video" || endpoint.source === "video") mapped.push("operation");
  if (takes("prompt") && request.prompt !== undefined) body.prompt = request.prompt;
  if (takes("size") && request.width !== undefined && request.height !== undefined) {
    body.width = request.width;
    body.height = request.height;
  }
  if (takes("aspect_ratio") && request.aspectRatio !== undefined) {
    body.aspect_ratio = writeAspect(request.aspectRatio);
  }
  if (takes("resolution") && request.resolution !== undefined) {
    body.resolution = tierOf(endpoint, request.resolution);
  }
  if (takes("duration") && request.duration !== undefined) body.duration = request.duration;
  if (takes("seed") && request.seed !== undefined) body.seed = request.seed;
  if (takes("output_format") && request.format !== undefined) {
    mapValue(out, "format", request.format, "fail", body, (type) => {
      const name = FORMAT_OF.get(type);
      if (name === undefined || !(endpoint.formats ?? []).includes(name)) return false;
      body.output_format = name;
      return true;
    });
  }
  if (takes("user") && request.userId !== undefined) body.user = request.userId;
  if (takes("webhook_url") && request.callbackUrl !== undefined) {
    body.webhook_url = request.callbackUrl;
  }
  if (takes("generate_audio") && request.audio !== undefined) body.generate_audio = request.audio;
  if (request.enhancePrompt !== undefined) {
    if (endpoint.enhance === "disable_pup") body.disable_pup = !request.enhancePrompt;
    else if (endpoint.enhance === "prompt_upsampling") {
      body.prompt_upsampling = request.enhancePrompt;
    }
  }
  const source = writeInputs(request, out, body, endpoint);
  if (request.operation !== undefined && mapped.includes("operation")) {
    // flux-3-video's v2v continues its source, and video-edit-v1 edits it.
    const fits =
      endpoint.source === "start_video"
        ? request.operation === "extend" && source
        : request.operation === "edit";
    if (!fits) settle(out, "operation", request.operation, "fail", body);
  }
  unmappedFields(out, request, mapped, body);
  out.extensions(request.extensions, "", body);
  return { method: "POST", path, body };
}

// --- Answers ----------------------------------------------------------------------------------

/** The error of a failed task, from its status and the reasons of BFL's moderation. */
function errorOf(status: string, details: unknown): AiError {
  const listed = isRecord(details) ? details["Moderation Reasons"] : undefined;
  const reasons = Array.isArray(listed) ? listed.filter((item) => typeof item === "string") : [];
  const error: AiError = {
    message: reasons.length > 0 ? `${status}: ${reasons.join(", ")}` : status,
    code: status,
  };
  if ((MODERATED as readonly string[]).includes(status)) error.type = "content_filter";
  else if ((NOT_FOUND as readonly string[]).includes(status)) error.type = "not_found";
  return error;
}

/** Whether a sample is a video's: its URL's path ends with `.mp4` or `.mov`. */
function isVideo(media: Media): boolean {
  if (media.type !== "url") return false;
  let path: string;
  try {
    path = new URL(media.url).pathname.toLowerCase();
  } catch {
    // A URL that doesn't parse names no file, so it isn't a video's.
    return false;
  }
  return path.endsWith(".mp4") || path.endsWith(".mov");
}

/** The image or video of a poll's `result`, with the result's other fields in its extensions. */
function readResult(fields: Fields): GenerationMediaOutput | undefined {
  if (fields.isNull("result")) return undefined;
  const result = fields.record("result");
  const sample = result?.sample;
  const media = typeof sample === "string" ? mediaOf(sample) : undefined;
  if (result === undefined || media === undefined) return undefined;
  fields.take("result");
  const inner = new Fields(result, "body.result");
  inner.take("sample");
  // The samples of BFL's video endpoints are MP4s.
  const output: GenerationMediaOutput = { type: isVideo(media) ? "video" : "image", media };
  extend(output, API, inner.rest());
  return output;
}

/**
 * Whether an answer of 400 or above is a task: BFL answers a poll of a task that failed with
 * `503` and the task as its body, with an `id` and a status of its table.
 */
function answersTask(http: AiHttpResponse): boolean {
  if (http.status !== 503 || !isRecord(http.body)) return false;
  return typeof http.body.id === "string" && STATUSES.parse(http.body.status).status !== undefined;
}

function readTask(http: AiHttpResponse): GenerationTask {
  // BFL's guide says to read the status of a 503's body before taking it for an outage.
  if (!answersTask(http)) checkAnswer(http, API);
  const fields = new Fields(answerBody(http, API), "body");
  const task: GenerationTask = {};
  const id = fields.string("id");
  if (id !== undefined) task.id = id;
  const status = fields.get("status");
  if (status === undefined) task.status = "queued";
  else {
    const read = STATUSES.parse(status);
    if (read.status !== undefined) task.status = read.status;
    if (!read.keep) fields.take("status");
    if (read.status === "failed" && typeof status === "string") {
      task.error = errorOf(status, fields.get("details"));
    }
  }
  const progress = fields.get("progress");
  if (typeof progress === "number" && progress >= 0 && progress <= 1) {
    fields.take("progress");
    task.progress = progress;
  } else fields.isNull("progress");
  const output = readResult(fields);
  if (output !== undefined) task.outputs = [output];
  // A poll answers with these as null until they hold something, which the writer gives back.
  fields.isNull("details");
  fields.isNull("preview");
  extend(task, API, fields.rest());
  return task;
}

const OUTPUT_DROPS = ["seed", "width", "height", "duration", "revisedPrompt"] as const;

/**
 * Writes the outputs of a task into the `result` of an answer, which holds the URL of one image
 * or video as `sample` when `holds`.
 *
 * @returns The result, or `undefined` for none.
 */
function writeResult(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  holds: boolean,
): Record<string, unknown> | undefined {
  let result: Record<string, unknown> | undefined;
  let sampled = false;
  const write = (output: unknown, at: string): void => {
    if (!isRecord(output)) return;
    if (holds && output.type === "vendor" && output.api === API && isRecord(output.value)) {
      result ??= {};
      mergeInto(result, output.value);
      return;
    }
    const item = output as unknown as GenerationMediaOutput;
    const media = item.type === "image" || item.type === "video" ? item.media : undefined;
    const url = media?.type === "url" ? media.url : undefined;
    if (!holds || sampled || url === undefined) {
      // Text and other vendors' outputs are commentary and details; media it can't hold fail.
      const otherwise = output.type === "text" || output.type === "vendor" ? "drop" : "fail";
      const outcome = out.unmapped("item", at, output, otherwise);
      if ("replace" in outcome) out.replacement(() => write(outcome.replace, at));
      else if ("raw" in outcome) {
        if (!isRecord(outcome.raw)) {
          throw invalid(`the fallback's raw value for ${at} must be an object of fields`, {
            path: at,
          });
        }
        result ??= {};
        mergeInto(result, outcome.raw);
      }
      return;
    }
    sampled = true;
    result ??= {};
    result.sample = url;
    for (const field of OUTPUT_DROPS) {
      if (item[field] !== undefined) settle(out, `${at}.${field}`, item[field], "drop", body);
    }
    out.extensions(item.extensions, at, result);
  };
  for (const [index, output] of (task.outputs ?? []).entries()) write(output, `outputs[${index}]`);
  return result;
}

/** The status of a failed task, by the type of its error; the vendor's own value if it fits. */
function failedStatus(error: AiError | undefined, own: unknown): string {
  const values: readonly string[] =
    error?.type === "content_filter" ? MODERATED : error?.type === "not_found" ? NOT_FOUND : FAILED;
  return typeof own === "string" && values.includes(own) ? own : (values[0] ?? "Error");
}

/** The answer to the request that started a task: its id, and the URL to poll or its status. */
function writeStart(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  own: Record<string, unknown> | undefined,
): void {
  const status = task.status;
  const open = status === "queued" || status === "running" ? status : undefined;
  if (status !== undefined && open === undefined) settle(out, "status", status, "fail", body);
  if (own?.webhook_url !== undefined) {
    // A request with a webhook_url is answered with its status in place of a polling_url.
    if (open !== undefined) body.status = STATUSES.value(open, own.status);
    else if (status === undefined && own.status === undefined) required(out, "status", body);
  } else if (own?.polling_url === undefined) {
    // Only the vendor, or a gateway's fallback, knows the URL that its clients poll.
    required(out, `extensions["${API}"].polling_url`, body);
  }
  const result = writeResult(task, out, body, false);
  if (result !== undefined) mergeInto(body, result);
  if (task.progress !== undefined) settle(out, "progress", task.progress, "drop", body);
}

/** The answer to a poll. */
function writeGet(
  task: GenerationTask,
  out: Output,
  body: Record<string, unknown>,
  own: Record<string, unknown> | undefined,
): void {
  const status = task.status;
  if (status === undefined) {
    if (own?.status === undefined) required(out, "status", body);
  } else {
    const value =
      status === "failed"
        ? failedStatus(task.error, own?.status)
        : STATUSES.value(status, own?.status);
    // BFL's tasks can't be cancelled, so no status says that one was.
    if (value === undefined) settle(out, "status", status, "fail", body);
    else body.status = value;
  }
  body.result = writeResult(task, out, body, status === "succeeded") ?? null;
  body.progress = task.progress ?? null;
  body.details = null;
  body.preview = null;
}

const TASK_DROPS = ["model", "createdAt", "updatedAt", "usage"] as const;

/** Extensions without the API's own `status` when the task has one, so that the task's wins. */
function fresh(task: GenerationTask): Extensions | undefined {
  const extensions = task.extensions;
  const own = extensions?.[API];
  if (extensions === undefined || own === undefined || task.status === undefined) return extensions;
  const result: Extensions = {};
  for (const api of Object.keys(extensions)) {
    const fields = extensions[api];
    if (fields === undefined) continue;
    if (api !== API) define(result, api, fields);
    else {
      const kept: Record<string, unknown> = {};
      for (const key of Object.keys(fields)) if (key !== "status") define(kept, key, fields[key]);
      define(result, api, kept);
    }
  }
  return result;
}

function writeTask(
  task: GenerationTask,
  out: Output,
  options: GenerationWriteOptions,
): AiHttpResponse {
  const body: Record<string, unknown> = {};
  const own = task.extensions?.[API];
  if (task.id === undefined) required(out, "id", body);
  else body.id = task.id;
  if (options.answer === "start") writeStart(task, out, body, own);
  else writeGet(task, out, body, own);
  for (const field of TASK_DROPS) {
    if (task[field] !== undefined) settle(out, field, task[field], "drop", body);
  }
  out.extensions(fresh(task), "", body);
  return { status: 200, body };
}

/**
 * The poll of a task, at its `polling_url` only, which points at the region that holds the task.
 *
 * @throws RackError `AI_INVALID` for a task without an id, or a `polling_url` that isn't on BFL's
 *   hosts; `AI_UNMAPPED` for a task without a `polling_url`, its one item of the kind `field` at
 *   the path `polling_url`.
 */
function poll(task: GenerationTask): AiHttpRequest {
  if (typeof task.id !== "string" || task.id === "") {
    throw invalid(`a task of ${API} without an id can't be polled`, { api: API });
  }
  const url = task.extensions?.[API]?.polling_url;
  if (url === undefined) {
    // BFL says not to build the URL of a poll: another host may answer "Task not found" for a
    // task that still runs, and the result of one started with webhook_url goes to the webhook.
    const item: Unmapped = {
      api: API,
      kind: "field",
      path: "polling_url",
      value: undefined,
      otherwise: "fail",
    };
    throw new RackError("AI_UNMAPPED", `a task of ${API} without a polling_url has no poll`, {
      api: API,
      items: [item],
    });
  }
  // A caller of get hands the provider the task's extensions: the URL must be BFL's before the
  // provider sends its key there.
  if (typeof url !== "string" || !allowedUrl(url)) {
    throw invalid(`the polling_url of a task of ${API} isn't on a host of BFL: ${String(url)}`, {
      path: `extensions["${API}"].polling_url`,
    });
  }
  return { method: "GET", path: url };
}

// --- Errors -----------------------------------------------------------------------------------

function readError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const detail = fields.get("detail");
  if (typeof detail === "string") {
    fields.take("detail");
    error.message = detail;
  } else if (Array.isArray(detail)) {
    // FastAPI's validation errors: the list stays as it came, for the writer to give back.
    const items = detail.filter(isRecord);
    error.message = items
      .map((item) => item.msg)
      .filter((message) => typeof message === "string" && message !== "")
      .join("; ");
    const first = items[0] ?? {};
    const loc: unknown[] = Array.isArray(first.loc) ? first.loc : [];
    const names = (loc[0] === "body" ? loc.slice(1) : loc).filter(
      (part) => typeof part === "string" || typeof part === "number",
    );
    if (names.length > 0) error.param = names.join(".");
    if (typeof first.type === "string") error.code = first.type;
  }
  const type = typeOfStatus(status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, API, fields.rest());
  return error;
}

function writeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const own = error.status;
  // The error's own status when it gives the error's type, so that a 422 stays one.
  const fits =
    own !== undefined &&
    Number.isSafeInteger(own) &&
    own >= 400 &&
    own <= 599 &&
    (error.type === undefined || typeOfStatus(own) === error.type);
  const body: Record<string, unknown> = { detail: error.message };
  const fields = error.extensions?.[API];
  if (fields !== undefined) mergeInto(body, fields);
  return { status: fits ? own : statusOf(error), body };
}

/** The module of `bfl.flux`. */
export const bfl: GenerationModule = {
  prefix: "/v1",
  readRequest,
  writeRequest,
  readTask,
  writeTask,
  answersTask,
  poll,
  // Polls answer without the polling_url, which a task that ran in a region needs.
  pollFields: ["polling_url"],
  cancel: () => undefined,
  readError,
  writeError,
};
