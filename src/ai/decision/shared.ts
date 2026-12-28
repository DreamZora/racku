/**
 * What the modules of the decision APIs share: the interface of a module, the names of questions
 * and answers, the order of answers by the questions they answer, the confidence that vendors
 * document, plain text, media, and the statuses of errors.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-form
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
 */
import type * as v from "valibot";
import {
  type AiError,
  type AiErrorType,
  check,
  type Extensions,
  fromBase64,
  invalid,
  isRecord,
  type Media,
  Output,
  required,
  toDataUrl,
  type VendorItem,
  type WriteOptions,
} from "../common.ts";
import { own } from "../generation/shared.ts";
import type { AiHttpRequest } from "../http.ts";
import type {
  DecisionAnswer,
  DecisionContent,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
} from "./form.ts";

/**
 * The state of one write of the decision form: an {@link Output} that also tells whether the
 * fallback itself left out the item it was asked about last, which a writer of answers that
 * carry meaning by their places, such as OpenAI's, turns into a failure.
 */
export class DecisionOutput extends Output {
  private readonly asked: { drop: boolean };

  /**
   * @param api The API being written.
   * @param options The writer's options.
   */
  constructor(api: string, options: WriteOptions = {}) {
    const asked = { drop: false };
    const fallback = options.fallback;
    super(
      api,
      fallback === undefined
        ? options
        : {
            ...options,
            fallback: (item) => {
              const answer = fallback(item);
              asked.drop = answer === "drop";
              return answer;
            },
          },
    );
    this.asked = asked;
  }

  /** Whether the fallback answered the item it was asked about last with `"drop"`. */
  get dropped(): boolean {
    return this.asked.drop;
  }
}

/** What a module of one decision API implements; `index.ts` validates and finishes around it. */
export interface DecisionModule {
  /**
   * The API's version prefix, such as `/v1`, which the descriptions of its requests carry; absent
   * for an API without one.
   *
   * @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
   */
  prefix?: string;
  /** Reads a request; the description's structure is checked already. */
  readRequest(http: AiHttpRequest): DecisionRequest;
  /** Writes a request that fits the form; unmapped items go through `out`. */
  writeRequest(request: DecisionRequest, out: DecisionOutput): AiHttpRequest;
  /** Reads the body of an answer. */
  readResponse(body: unknown): DecisionResponse;
  /** Writes a response that fits the form, in the order of `questions` when they are given. */
  writeResponse(
    response: DecisionResponse,
    out: DecisionOutput,
    questions: readonly (DecisionQuestion | VendorItem)[] | undefined,
  ): Record<string, unknown>;
  readError(body: unknown, status?: number): AiError;
  writeError(error: AiError): { status: number; body: Record<string, unknown> };
}

/** The APIs of the System One family, whose questions and answers are maps. */
export const SYSTEM_ONE_APIS: ReadonlySet<string> = new Set([
  "typesafe.systemone",
  "openrouter.decisions",
  "perplexity.decisions",
  "cloudflare.clef",
]);

/**
 * The extension fields of requests that fail for other APIs, since leaving them out changes what
 * the model sees: TypeSafe's and OpenRouter's `assets`, and Perplexity's `mode`.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#what-fails-without-a-fallback
 */
export const FOREIGN_FAILS: Readonly<Record<string, (key: string) => boolean>> = {
  "typesafe.systemone": (key) => key === "assets",
  "openrouter.decisions": (key) => key === "assets",
  "perplexity.decisions": (key) => key === "mode",
};

/** A vendor item of an API. */
export function vendor(api: string, value: unknown): VendorItem {
  return { type: "vendor", api, value };
}

/** The value of a table for a vendor's key, without the keys that every object inherits. */
export function lookup<T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined {
  return typeof key === "string" && Object.hasOwn(table, key) ? table[key] : undefined;
}

// --- Names and the order of answers -----------------------------------------------------------

/**
 * The name that a writer of a System One map gives a question or an answer without one.
 *
 * @param index Its position, from 0.
 * @returns `q1`, `q2`, and so on.
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-mappings
 */
export function generatedName(index: number): string {
  return `q${index + 1}`;
}

/**
 * The name of a question or an answer: its `name`, or for a vendor item, the key of a System One
 * map of one, or the `name` of an item of OpenAI's.
 *
 * @param item The question or the answer.
 * @returns The name, or `undefined` when it has none.
 */
export function nameOf(item: unknown): string | undefined {
  if (!isRecord(item)) return undefined;
  if (item.type === "vendor") {
    const value = item.value;
    if (typeof item.api !== "string" || !isRecord(value)) return undefined;
    if (SYSTEM_ONE_APIS.has(item.api)) {
      const keys = Object.keys(value);
      return keys.length === 1 ? keys[0] : undefined;
    }
    return typeof value.name === "string" ? value.name : undefined;
  }
  return typeof item.name === "string" ? item.name : undefined;
}

/** An answer in the place where a response writer writes it. */
export interface Slot {
  /** The answer, or `undefined` for a question without one. */
  answer: DecisionAnswer | VendorItem | undefined;
  /** The answer's place in the form; for a missing answer, the place it would have. */
  path: string;
  /** The position from which a writer of a System One map generates a missing name. */
  index: number;
  /** The name to write: the question's with `options.questions`, the answer's otherwise. */
  name: string | undefined;
  /** The question that the answer answers, with `options.questions`. */
  question?: DecisionQuestion | VendorItem;
}

/**
 * The slot of an answer that a fallback gives in the place of another one, or of a missing one,
 * whose name counts unless the question gives one.
 *
 * @param slot The slot.
 * @param answer The fallback's answer.
 * @returns The slot with it.
 */
export function withAnswer(slot: Slot, answer: DecisionAnswer | VendorItem): Slot {
  return { ...slot, answer, name: slot.question === undefined ? nameOf(answer) : slot.name };
}

/**
 * Puts the answers of a response in the order that a writer writes them: the form's order, or,
 * with the questions of the request, the questions' order, matching names, and positions for
 * questions without one. A question without a name first matches the name that a writer of a
 * System One map gave it, `q1`, `q2`, and so on, which a response from that map carries, so that
 * a map in another order can't move an answer onto another question.
 *
 * @param answers The response's answers.
 * @param questions The questions of `options.questions`, if given.
 * @returns The slots in order, and the answers that answer none of the questions.
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
 */
export function arrange(
  answers: readonly (DecisionAnswer | VendorItem)[],
  questions: readonly (DecisionQuestion | VendorItem)[] | undefined,
): { slots: Slot[]; others: Slot[] } {
  if (questions === undefined) {
    return {
      slots: answers.map((answer, index) => ({
        answer,
        path: `answers[${index}]`,
        index,
        name: nameOf(answer),
      })),
      others: [],
    };
  }
  const used = new Set<number>();
  const matched = new Map<number, number>();
  for (const [index, question] of questions.entries()) {
    const name = nameOf(question);
    if (name === undefined) continue;
    const found = answers.findIndex((answer, at) => !used.has(at) && nameOf(answer) === name);
    if (found !== -1) {
      used.add(found);
      matched.set(index, found);
    }
  }
  const take = (
    index: number,
    test: (answer: DecisionAnswer | VendorItem, at: number) => boolean,
  ) => {
    if (matched.has(index)) return;
    const found = answers.findIndex((answer, at) => !used.has(at) && test(answer, at));
    if (found === -1) return;
    used.add(found);
    matched.set(index, found);
  };
  const unnamed = [...questions.keys()].filter((index) => nameOf(questions[index]) === undefined);
  for (const index of unnamed) take(index, (answer) => nameOf(answer) === generatedName(index));
  for (const index of unnamed) take(index, (_, at) => at === index);
  const slots = questions.map((question, index): Slot => {
    const at = matched.get(index);
    return {
      answer: at === undefined ? undefined : answers[at],
      path: `answers[${at ?? index}]`,
      index,
      name: nameOf(question),
      question,
    };
  });
  const others: Slot[] = [];
  for (const [index, answer] of answers.entries()) {
    if (!used.has(index)) {
      others.push({ answer, path: `answers[${index}]`, index, name: nameOf(answer) });
    }
  }
  return { slots, others };
}

/**
 * The label of a level of a score question, which an answer's probability lacks.
 *
 * @param question The question that the answer answers, if known.
 * @param level The level's index.
 * @returns The label, or `undefined`.
 */
export function levelLabel(
  question: DecisionQuestion | VendorItem | undefined,
  level: number,
): string | undefined {
  if (question?.type !== "score") return undefined;
  return question.levels[level]?.label;
}

// --- Confidence -------------------------------------------------------------------------------

/** The most likely entry: the lowest index among ties. */
function mostLikely(probabilities: readonly number[]): number {
  let top = 0;
  for (let index = 1; index < probabilities.length; index++) {
    if ((probabilities[index] as number) > (probabilities[top] as number)) top = index;
  }
  return top;
}

/**
 * The confidence of a choice, as TypeSafe and Perplexity document it: (p_m − 1/n) / (1 − 1/n),
 * with n the number of entries and m the most likely one, the lowest among ties.
 *
 * @param probabilities The probabilities, in the answer's order.
 * @returns The confidence: 1 for a single entry, and `undefined` for none.
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-form
 */
export function choiceConfidence(probabilities: readonly number[]): number | undefined {
  const n = probabilities.length;
  if (n === 0) return undefined;
  if (n === 1) return 1;
  const top = probabilities[mostLikely(probabilities)] as number;
  return (top - 1 / n) / (1 - 1 / n);
}

/**
 * The confidence of a score: max(0, 1 − Σ p_i·|i − m| / D), with m the most likely level, the
 * lowest among ties, and D the average distance of the levels from the middle level, as TypeSafe
 * documents it, or from m, as Perplexity does.
 *
 * @param probabilities The probabilities of the levels 0 to n − 1, by level.
 * @param from `"middle"` for TypeSafe's D, `"top"` for Perplexity's.
 * @returns The confidence: 1 for a single level, and `undefined` for none.
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-form
 */
export function scoreConfidence(
  probabilities: readonly number[],
  from: "middle" | "top",
): number | undefined {
  const n = probabilities.length;
  if (n === 0) return undefined;
  if (n === 1) return 1;
  const top = mostLikely(probabilities);
  let spread = 0;
  for (const [index, probability] of probabilities.entries()) {
    spread += probability * Math.abs(index - top);
  }
  const centre = from === "middle" ? (n - 1) / 2 : top;
  let distance = 0;
  for (let index = 0; index < n; index++) distance += Math.abs(index - centre);
  return Math.max(0, 1 - spread / (distance / n));
}

/**
 * The probabilities of a score answer by level, when its levels are 0 to n − 1, each once: the
 * precondition of the formulas.
 *
 * @param entries The answer's probabilities.
 * @returns The probabilities by level, or `undefined` when the levels aren't 0 to n − 1.
 */
export function byLevel(
  entries: readonly { level: number; probability: number }[],
): number[] | undefined {
  const result: (number | undefined)[] = new Array(entries.length).fill(undefined);
  for (const entry of entries) {
    if (entry.level >= entries.length || result[entry.level] !== undefined) return undefined;
    result[entry.level] = entry.probability;
  }
  return result as number[];
}

// --- Content and media ------------------------------------------------------------------------

/**
 * The text of content that is plain text: a string, or a list of one text part without
 * extensions.
 *
 * @param content The content.
 * @returns The text, or `undefined` for other content.
 */
export function plainText(content: DecisionContent): string | undefined {
  if (typeof content === "string") return content;
  const only = content.length === 1 ? content[0] : undefined;
  if (only?.type === "text" && only.extensions === undefined) return only.text;
  return undefined;
}

/**
 * Decodes base64 that encodes its bytes the one way that writers write them back: the standard
 * alphabet with padding and no whitespace, so that a round trip gives the text back.
 *
 * @param text The base64 text.
 * @returns The bytes, or `undefined` for text that isn't such base64.
 */
export function canonicalBase64(text: string): Uint8Array | undefined {
  const bytes = fromBase64(text);
  if (bytes === undefined || bytes.byteLength === 0 || bytes.toBase64() !== text) return undefined;
  return bytes;
}

/**
 * Media from a URL: a base64 `data:` URL as its bytes, an `http` or `https` URL as a URL.
 *
 * @param url The URL.
 * @param urls Whether the API takes URLs that the vendor fetches.
 * @returns The media, or `undefined` for a URL that a writer couldn't give back as it was.
 */
export function mediaFromUrl(url: string, urls = true): Media | undefined {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    const head = comma === -1 ? "" : url.slice(5, comma);
    if (!head.endsWith(";base64") || head.length === 7) return undefined;
    const data = canonicalBase64(url.slice(comma + 1));
    return data === undefined ? undefined : { type: "data", data, mediaType: head.slice(0, -7) };
  }
  if (urls && /^https?:\/\//i.test(url)) return { type: "url", url };
  return undefined;
}

/**
 * The URL of media: its bytes as a base64 `data:` URL, or its URL where the API takes URLs.
 *
 * @param media The media.
 * @param urls Whether the API takes URLs that the vendor fetches.
 * @returns The URL, or `undefined` for media that the API can't take this way.
 */
export function urlOfMedia(media: Media, urls: boolean): string | undefined {
  if (media.type === "data") return toDataUrl(media.mediaType, media.data);
  if (media.type === "url" && urls) return media.url;
  return undefined;
}

/** The media type of image bytes: PNG, JPEG, GIF, or WebP, and `undefined` otherwise. */
export function sniffImage(bytes: Uint8Array): string | undefined {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  const webp = [0x57, 0x45, 0x42, 0x50].every((value, index) => bytes[8 + index] === value);
  if (starts(0x52, 0x49, 0x46, 0x46) && webp) return "image/webp";
  return undefined;
}

// --- Writing ----------------------------------------------------------------------------------

/**
 * What a writer writes for a field that an API requires and that it maps, such as content: for the
 * form's value, or for the one that a fallback gives in the place of a value that is missing or
 * leaves nothing to write.
 *
 * @param out The write.
 * @param path The field's place in the form.
 * @param value The form's value.
 * @param target The object being written, which `{ raw }` merges into.
 * @param schema The schema of the value that a fallback gives.
 * @param write Maps a value, or gives `undefined` when it leaves nothing to write.
 * @returns What `write` gives, or `undefined` when neither value leaves anything.
 * @throws RackError `AI_INVALID` for a fallback's value that doesn't fit the form.
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 */
export function requiredValue<T, R>(
  out: Output,
  path: string,
  value: T | undefined,
  target: Record<string, unknown>,
  schema: v.GenericSchema<T>,
  write: (value: T) => R | undefined,
): R | undefined {
  let written = value === undefined ? undefined : write(value);
  if (written === undefined) {
    required(out, path, target, (given) => {
      written = write(check(schema, given, `the fallback's replacement for ${path}`));
      return written !== undefined;
    });
  }
  return written;
}

/**
 * Settles the extensions of a form object that an API writes as a bare value, such as a text part
 * that System One writes as a string, which can't hold fields: what a fallback gives for those of
 * other APIs goes into the object that holds the value.
 *
 * @param out The write.
 * @param extensions The object's extensions.
 * @param path The object's place.
 * @param given What the fallback gives for the fields of the object that holds the value.
 * @throws RackError `AI_INVALID` for fields of the API's own, which would be lost.
 */
export function bareExtensions(
  out: Output,
  extensions: Extensions | undefined,
  path: string,
  given: Record<string, unknown>,
): void {
  out.extensions(extensions, path, given, { foreign: true });
  const fields = own(extensions, out.api);
  const keys = Object.keys(fields).filter((key) => fields[key] !== undefined);
  if (keys.length > 0) {
    throw invalid(
      `${path} is written as a bare value, which can't hold the fields ${keys.join(", ")}`,
      {
        path,
      },
    );
  }
}

// --- Errors -----------------------------------------------------------------------------------

/**
 * The status of an error that an API writes: the error's own status when the API answers with
 * that status for the error's type, so that a round trip keeps it, and otherwise the status that
 * the API gives the type; 500 for an error with neither.
 *
 * @param error The error form.
 * @param canonical The status of each type in the API.
 * @param read The type of each status that the API answers with, `undefined` for the others.
 * @returns The status.
 */
export function errorStatus(
  error: AiError,
  canonical: Readonly<Record<AiErrorType, number>>,
  read: (status: number) => AiErrorType | undefined,
): number {
  const own = error.status;
  if (
    own !== undefined &&
    Number.isSafeInteger(own) &&
    own >= 400 &&
    own <= 599 &&
    (error.type === undefined || read(own) === error.type)
  ) {
    return own;
  }
  return error.type === undefined ? 500 : canonical[error.type];
}
