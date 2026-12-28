/**
 * The generation form of `racku/ai`: requests for images and videos, the tasks that answer them,
 * and their schemas.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-form
 */
import * as v from "valibot";
import {
  type AiError,
  AiErrorSchema,
  type Extensions,
  ExtensionsSchema,
  type Media,
  MediaSchema,
  unknownTyped,
  type VendorItem,
  VendorItemSchema,
  type WriteOptions,
} from "../common.ts";

/** The ids of the generation APIs. */
export const GENERATION_APIS = [
  "openai.images",
  "google.images",
  "stability.images",
  "bfl.flux",
  "xai.images",
  "ark.images",
  "google.veo",
  "runway.videos",
  "kling.videos",
  "minimax.videos",
  "luma.generations",
  "ark.videos",
  "alibaba.videos",
  "xai.videos",
] as const;

/** The id of a generation API. */
export type GenerationApi = (typeof GENERATION_APIS)[number];

/** The roles of the inputs that the form knows. */
export type GenerationRole =
  | "reference"
  | "first_frame"
  | "last_frame"
  | "source"
  | "mask"
  | "style";

/** Media given to a generation, with its role. */
export interface GenerationInput {
  type: "image" | "video" | "audio";
  /** What the media is for; a role that a later version adds is a string this version doesn't know. */
  role: GenerationRole | (string & {});
  media: Media;
  /** For a mask: `alpha` where transparent pixels mark the area to change, `white` where white ones do. */
  maskMode?: "alpha" | "white";
  extensions?: Extensions;
}

/** A request to generate images or a video. */
export interface GenerationRequest {
  /** What to generate. */
  output: "image" | "video" | (string & {});
  model?: string;
  prompt?: string;
  negativePrompt?: string;
  inputs?: (GenerationInput | VendorItem)[];
  /** What to do with the source input, where the API asks. */
  operation?: "edit" | "extend";
  /** How many outputs. */
  count?: number;
  /** Exact dimensions in pixels, both or neither. */
  width?: number;
  height?: number;
  /** Such as `"16:9"`, or `"auto"` for the model's choice. */
  aspectRatio?: string;
  /** A tier, in lowercase, such as `"1k"`, `"2k"`, `"720p"`, `"1080p"`, or `"4k"`. */
  resolution?: string;
  /** Seconds; with `operation: "extend"`, what the extension adds. */
  duration?: number;
  seed?: number;
  /** `"auto"`, `"low"`, `"medium"`, `"high"`, or a higher value of a vendor. */
  quality?: string;
  /** The media type of the outputs, such as `"image/png"` or `"video/mp4"`. */
  format?: string;
  background?: "auto" | "transparent" | "opaque";
  /** A soundtrack in a generated video. */
  audio?: boolean;
  /** A visible mark on the outputs. */
  watermark?: boolean;
  /** The vendor's rewriting of the prompt. */
  enhancePrompt?: boolean;
  /** An opaque id of the end user. */
  userId?: string;
  /** A webhook that the vendor calls when the task ends. */
  callbackUrl?: string;
  extensions?: Extensions;
}

/** The statuses of a task. */
export type GenerationStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** An image, video, or sound that a task generated. */
export interface GenerationMediaOutput {
  type: "image" | "video" | "audio";
  /** A URL, often signed and short-lived, or the bytes. */
  media: Media;
  width?: number;
  height?: number;
  duration?: number;
  seed?: number;
  /** The prompt as the vendor rewrote it. */
  revisedPrompt?: string;
  extensions?: Extensions;
}

/** Text that a model wrote along with its images. */
export interface GenerationTextOutput {
  type: "text";
  text: string;
  extensions?: Extensions;
}

/** An output of a task. */
export type GenerationOutput = GenerationMediaOutput | GenerationTextOutput;

/** The usage that a vendor reports. */
export interface GenerationUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  extensions?: Extensions;
}

/**
 * The state of a generation: every answer of a generation API with a status below 400, a result
 * that comes at once included.
 */
export interface GenerationTask {
  /** The id, or for Veo the operation's name, that polls it; absent for an API that answers at once. */
  id?: string;
  model?: string;
  /** Absent when the vendor reports a status that the reader doesn't know. */
  status?: GenerationStatus | (string & {});
  /** From 0 to 1. */
  progress?: number;
  outputs?: (GenerationOutput | VendorItem)[];
  /** Why it failed. */
  error?: AiError;
  /** Unix time in seconds, with a fraction for milliseconds. */
  createdAt?: number;
  updatedAt?: number;
  usage?: GenerationUsage;
  extensions?: Extensions;
}

/** Options of the generation writers. */
export interface GenerationWriteOptions extends WriteOptions {
  /**
   * For `writeGenerationTask`: `"get"`, the default, writes the API's answer to a poll; `"start"`
   * its answer to the request that started the task.
   */
  answer?: "get" | "start";
}

// --- Schemas ----------------------------------------------------------------------------------

const Count = v.pipe(v.number(), v.integer(), v.minValue(1));
const Pixels = v.pipe(v.number(), v.integer(), v.minValue(1));

/** The schema of a duration in seconds. */
export const SecondsSchema = v.pipe(v.number(), v.finite(), v.minValue(0));

/** The schema of the `operation` of a {@link GenerationRequest}. */
export const OperationSchema = v.picklist(["edit", "extend"]);

/** The schema of the `audio` of a {@link GenerationRequest}. */
export const AudioSchema = v.boolean();

/** The schema of a {@link GenerationInput}. */
export const GenerationInputSchema = v.object({
  type: v.picklist(["image", "video", "audio"]),
  role: v.string(),
  media: MediaSchema,
  maskMode: v.optional(v.picklist(["alpha", "white"])),
  extensions: v.optional(ExtensionsSchema),
});

/** The schema of an item of a request's `inputs`, one of a type that a later version adds too. */
export const GenerationInputItemSchema = v.union([
  GenerationInputSchema,
  VendorItemSchema,
  unknownTyped(["image", "video", "audio", "vendor"]),
]) as unknown as v.GenericSchema<GenerationInput | VendorItem>;

/** The schema of a {@link GenerationRequest}. */
export const GenerationRequestSchema = v.pipe(
  v.object({
    output: v.string(),
    model: v.optional(v.string()),
    prompt: v.optional(v.string()),
    negativePrompt: v.optional(v.string()),
    inputs: v.optional(v.array(GenerationInputItemSchema)),
    operation: v.optional(OperationSchema),
    count: v.optional(Count),
    width: v.optional(Pixels),
    height: v.optional(Pixels),
    aspectRatio: v.optional(v.string()),
    resolution: v.optional(v.string()),
    duration: v.optional(SecondsSchema),
    seed: v.optional(v.pipe(v.number(), v.integer())),
    quality: v.optional(v.string()),
    format: v.optional(v.string()),
    background: v.optional(v.picklist(["auto", "transparent", "opaque"])),
    audio: v.optional(AudioSchema),
    watermark: v.optional(v.boolean()),
    enhancePrompt: v.optional(v.boolean()),
    userId: v.optional(v.string()),
    callbackUrl: v.optional(v.string()),
    extensions: v.optional(ExtensionsSchema),
  }),
  v.check(
    (request) => (request.width === undefined) === (request.height === undefined),
    "width and height are given both or neither",
  ),
) as unknown as v.GenericSchema<GenerationRequest>;

const MediaOutputSchema = v.object({
  type: v.picklist(["image", "video", "audio"]),
  media: MediaSchema,
  width: v.optional(Pixels),
  height: v.optional(Pixels),
  duration: v.optional(SecondsSchema),
  seed: v.optional(v.pipe(v.number(), v.integer())),
  revisedPrompt: v.optional(v.string()),
  extensions: v.optional(ExtensionsSchema),
});

const TextOutputSchema = v.object({
  type: v.literal("text"),
  text: v.string(),
  extensions: v.optional(ExtensionsSchema),
});

/** The schema of an item of a task's `outputs`, one of a type that a later version adds too. */
export const GenerationOutputItemSchema = v.union([
  MediaOutputSchema,
  TextOutputSchema,
  VendorItemSchema,
  unknownTyped(["image", "video", "audio", "text", "vendor"]),
]) as unknown as v.GenericSchema<GenerationOutput | VendorItem>;

/** The schema of a {@link GenerationTask}. */
export const GenerationTaskSchema = v.object({
  id: v.optional(v.string()),
  model: v.optional(v.string()),
  status: v.optional(v.string()),
  progress: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  outputs: v.optional(v.array(GenerationOutputItemSchema)),
  error: v.optional(AiErrorSchema),
  createdAt: v.optional(v.pipe(v.number(), v.finite())),
  updatedAt: v.optional(v.pipe(v.number(), v.finite())),
  usage: v.optional(
    v.object({
      inputTokens: v.optional(v.number()),
      outputTokens: v.optional(v.number()),
      totalTokens: v.optional(v.number()),
      extensions: v.optional(ExtensionsSchema),
    }),
  ),
  extensions: v.optional(ExtensionsSchema),
}) as unknown as v.GenericSchema<GenerationTask>;
