/**
 * The decision form of `racku/ai`: requests that ask questions about one piece of evidence, the
 * responses that answer them with probabilities, and their schemas.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-form
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
 */
import * as v from "valibot";
import {
  type Extensions,
  ExtensionsSchema,
  JsonSchema,
  type Media,
  MediaSchema,
  unknownTyped,
  type VendorItem,
  VendorItemSchema,
  type WriteOptions,
} from "../common.ts";

/** The ids of the decision APIs, in the order of the reference. */
export const DECISION_APIS = [
  "typesafe.systemone",
  "openai.decisions",
  "openrouter.decisions",
  "perplexity.decisions",
  "cloudflare.clef",
] as const;

/** The id of a decision API. */
export type DecisionApi = (typeof DECISION_APIS)[number];

/** Text. */
export interface DecisionTextPart {
  type: "text";
  text: string;
  extensions?: Extensions;
}

/** Structured evidence, as JSON. */
export interface DecisionJsonPart {
  type: "json";
  /** A JSON value. */
  data: unknown;
  extensions?: Extensions;
}

/** An image. */
export interface DecisionImagePart {
  type: "image";
  source: Media;
  /** How closely the model looks, such as OpenAI's `low`, `high`, `auto`, or `original`. */
  detail?: string;
  extensions?: Extensions;
}

/** Audio, a video, or a file, such as a PDF document. */
export interface DecisionMediaPart {
  type: "audio" | "video" | "file";
  source: Media;
  extensions?: Extensions;
}

/** A part of the content of a decision. */
export type DecisionPart =
  | DecisionTextPart
  | DecisionJsonPart
  | DecisionImagePart
  | DecisionMediaPart;

/** Content: text, or a list of parts, with vendor items in their places. */
export type DecisionContent = string | (DecisionPart | VendorItem)[];

/** A question that a model answers with the probability of yes. */
export interface DecisionBooleanQuestion {
  type: "boolean";
  /** The question's name, which its answer carries. */
  name?: string;
  instructions?: DecisionContent;
  /** What a yes means. */
  yes?: DecisionContent;
  /** What a no means. */
  no?: DecisionContent;
  extensions?: Extensions;
}

/** An option of a choice. */
export interface DecisionOption {
  /** The value that an answer gives when it chooses the option. */
  value: string | boolean;
  description?: DecisionContent;
  extensions?: Extensions;
}

/** A question that a model answers with one of its options. */
export interface DecisionChoiceQuestion {
  type: "choice";
  name?: string;
  instructions?: DecisionContent;
  options: DecisionOption[];
  extensions?: Extensions;
}

/** A level of a score. */
export interface DecisionLevel {
  label?: string;
  description?: DecisionContent;
  extensions?: Extensions;
}

/** A question that a model answers with a level on a scale. */
export interface DecisionScoreQuestion {
  type: "score";
  name?: string;
  instructions?: DecisionContent;
  /** The levels, lowest first. */
  levels: DecisionLevel[];
  extensions?: Extensions;
}

/** A question that a model answers with where something is in an image. */
export interface DecisionBoxQuestion {
  type: "box";
  name?: string;
  instructions?: DecisionContent;
  extensions?: Extensions;
}

/** A question of a decision. */
export type DecisionQuestion =
  | DecisionBooleanQuestion
  | DecisionChoiceQuestion
  | DecisionScoreQuestion
  | DecisionBoxQuestion;

/** A request that asks questions about one piece of evidence. */
export interface DecisionRequest {
  model?: string;
  /** The evidence that every question is about: System One's `state`, OpenAI's `input`. */
  input?: DecisionContent;
  questions: (DecisionQuestion | VendorItem)[];
  /** An opaque id of the end user. */
  userId?: string;
  extensions?: Extensions;
}

/** The answer to a yes-or-no question. */
export interface DecisionBooleanAnswer {
  type: "boolean";
  name?: string;
  /** The probability of yes. */
  probability: number;
  extensions?: Extensions;
}

/** The probability of one option of a choice. */
export interface DecisionChoiceProbability {
  value: string | boolean;
  probability: number;
}

/** The answer to a choice. */
export interface DecisionChoiceAnswer {
  type: "choice";
  name?: string;
  /** The value of the option chosen. */
  choice: string | boolean;
  probabilities?: DecisionChoiceProbability[];
  extensions?: Extensions;
}

/** The probability of one level of a score. */
export interface DecisionScoreProbability {
  /** The level's index, from 0 for the lowest. */
  level: number;
  label?: string;
  probability: number;
}

/** The answer to a score. */
export interface DecisionScoreAnswer {
  type: "score";
  name?: string;
  /** The expected level, which may fall between levels. */
  score: number;
  probabilities?: DecisionScoreProbability[];
  extensions?: Extensions;
}

/** Where something is in an image, as fractions of its height and width from the top and the left. */
export interface DecisionBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** The answer to a box question. */
export interface DecisionBoxAnswer {
  type: "box";
  name?: string;
  box: DecisionBox;
  extensions?: Extensions;
}

/** A question that the model declined to answer. */
export interface DecisionRefusalAnswer {
  type: "refusal";
  name?: string;
  extensions?: Extensions;
}

/** An answer of a decision. */
export type DecisionAnswer =
  | DecisionBooleanAnswer
  | DecisionChoiceAnswer
  | DecisionScoreAnswer
  | DecisionBoxAnswer
  | DecisionRefusalAnswer;

/** The usage that a vendor reports. */
export interface DecisionUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  extensions?: Extensions;
}

/** The answers of a decision. */
export interface DecisionResponse {
  model?: string;
  /** The answers, in the order that the vendor's body gives them, with their names. */
  answers: (DecisionAnswer | VendorItem)[];
  usage?: DecisionUsage;
  extensions?: Extensions;
}

/** Options of the decision writers. */
export interface DecisionWriteOptions extends WriteOptions {
  /**
   * For response writers: the questions of the request that the response answers. The writer
   * puts the answers in their order, matching names, and positions for questions without one;
   * takes the labels of score probabilities that lack them from the questions' levels; and fails
   * on a question without an answer.
   */
  questions?: (DecisionQuestion | VendorItem)[];
}

// --- Schemas ----------------------------------------------------------------------------------

const extensions = { extensions: v.optional(ExtensionsSchema) };
const Finite = v.pipe(v.number(), v.finite());
const Value = v.union([v.string(), v.boolean()]);

const PART_TYPES = ["text", "json", "image", "audio", "video", "file", "vendor"] as const;
const QUESTION_TYPES = ["boolean", "choice", "score", "box", "vendor"] as const;
const ANSWER_TYPES = ["boolean", "choice", "score", "box", "refusal", "vendor"] as const;

/** The schema of a {@link DecisionPart}, a vendor item, or a part of a type that a later version adds. */
export const DecisionPartSchema = v.union([
  v.variant("type", [
    v.object({ type: v.literal("text"), text: v.string(), ...extensions }),
    v.object({ type: v.literal("json"), data: JsonSchema, ...extensions }),
    v.object({
      type: v.literal("image"),
      source: MediaSchema,
      detail: v.optional(v.string()),
      ...extensions,
    }),
    v.object({ type: v.literal("audio"), source: MediaSchema, ...extensions }),
    v.object({ type: v.literal("video"), source: MediaSchema, ...extensions }),
    v.object({ type: v.literal("file"), source: MediaSchema, ...extensions }),
    VendorItemSchema,
  ]),
  unknownTyped(PART_TYPES),
]) as unknown as v.GenericSchema<DecisionPart | VendorItem>;

/** The schema of {@link DecisionContent}. */
export const DecisionContentSchema = v.union([v.string(), v.array(DecisionPartSchema)]);

/** The schema of a {@link DecisionOption}. */
export const DecisionOptionSchema = v.object({
  value: Value,
  description: v.optional(DecisionContentSchema),
  ...extensions,
}) as unknown as v.GenericSchema<DecisionOption>;

/** The schema of a {@link DecisionLevel}. */
export const DecisionLevelSchema = v.object({
  label: v.optional(v.string()),
  description: v.optional(DecisionContentSchema),
  ...extensions,
}) as unknown as v.GenericSchema<DecisionLevel>;

const asked = {
  name: v.optional(v.string()),
  instructions: v.optional(DecisionContentSchema),
};

/** The schema of a {@link DecisionQuestion}, a vendor item, or a question of a later type. */
export const DecisionQuestionSchema = v.union([
  v.variant("type", [
    v.object({
      type: v.literal("boolean"),
      ...asked,
      yes: v.optional(DecisionContentSchema),
      no: v.optional(DecisionContentSchema),
      ...extensions,
    }),
    v.object({
      type: v.literal("choice"),
      ...asked,
      options: v.array(DecisionOptionSchema),
      ...extensions,
    }),
    v.object({
      type: v.literal("score"),
      ...asked,
      levels: v.array(DecisionLevelSchema),
      ...extensions,
    }),
    v.object({ type: v.literal("box"), ...asked, ...extensions }),
    VendorItemSchema,
  ]),
  unknownTyped(QUESTION_TYPES),
]) as unknown as v.GenericSchema<DecisionQuestion | VendorItem>;

/** The schema of the questions of a request, which `options.questions` of a writer holds. */
export const DecisionQuestionsSchema = v.array(DecisionQuestionSchema);

/** The schema of a {@link DecisionRequest}. */
export const DecisionRequestSchema = v.object({
  model: v.optional(v.string()),
  input: v.optional(DecisionContentSchema),
  questions: DecisionQuestionsSchema,
  userId: v.optional(v.string()),
  ...extensions,
}) as unknown as v.GenericSchema<DecisionRequest>;

/** The schema of a {@link DecisionChoiceProbability}. */
export const DecisionChoiceProbabilitySchema = v.object({
  value: Value,
  probability: Finite,
}) as unknown as v.GenericSchema<DecisionChoiceProbability>;

/** The schema of the probabilities of a {@link DecisionChoiceAnswer}. */
export const DecisionChoiceProbabilitiesSchema = v.array(DecisionChoiceProbabilitySchema);

/** The schema of a {@link DecisionScoreProbability}. */
export const DecisionScoreProbabilitySchema = v.object({
  level: v.pipe(v.number(), v.integer(), v.minValue(0)),
  label: v.optional(v.string()),
  probability: Finite,
}) as unknown as v.GenericSchema<DecisionScoreProbability>;

/** The schema of the probabilities of a {@link DecisionScoreAnswer}. */
export const DecisionScoreProbabilitiesSchema = v.array(DecisionScoreProbabilitySchema);

const named = { name: v.optional(v.string()) };

/** The schema of a {@link DecisionAnswer}, a vendor item, or an answer of a later type. */
export const DecisionAnswerSchema = v.union([
  v.variant("type", [
    v.object({ type: v.literal("boolean"), ...named, probability: Finite, ...extensions }),
    v.object({
      type: v.literal("choice"),
      ...named,
      choice: Value,
      probabilities: v.optional(DecisionChoiceProbabilitiesSchema),
      ...extensions,
    }),
    v.object({
      type: v.literal("score"),
      ...named,
      score: Finite,
      probabilities: v.optional(DecisionScoreProbabilitiesSchema),
      ...extensions,
    }),
    v.object({
      type: v.literal("box"),
      ...named,
      box: v.object({ top: Finite, bottom: Finite, left: Finite, right: Finite }),
      ...extensions,
    }),
    v.object({ type: v.literal("refusal"), ...named, ...extensions }),
    VendorItemSchema,
  ]),
  unknownTyped(ANSWER_TYPES),
]) as unknown as v.GenericSchema<DecisionAnswer | VendorItem>;

/** The schema of a count of tokens. */
export const TokensSchema = Finite;

/** The schema of a {@link DecisionUsage}. */
export const DecisionUsageSchema = v.object({
  inputTokens: v.optional(TokensSchema),
  outputTokens: v.optional(TokensSchema),
  totalTokens: v.optional(TokensSchema),
  cacheReadTokens: v.optional(TokensSchema),
  ...extensions,
});

/** The schema of a {@link DecisionResponse}. */
export const DecisionResponseSchema = v.object({
  model: v.optional(v.string()),
  answers: v.array(DecisionAnswerSchema),
  usage: v.optional(DecisionUsageSchema),
  ...extensions,
}) as unknown as v.GenericSchema<DecisionResponse>;
