/**
 * OpenAI's Decisions API, `openai.decisions`: evidence as a string or as a list of messages and
 * tool calls, questions in a list with optional names, answers by position, and OpenAI's errors.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-mappings
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#fields-that-an-api-requires
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#normalizations
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
 */
import { readOpenAiError, writeOpenAiError } from "../chat/openai-errors.ts";
import {
  check,
  extend,
  invalid,
  isRecord,
  keep,
  required,
  settle,
  settleItem,
  type VendorItem,
} from "../common.ts";
import { Fields, jsonBody, structure } from "../generation/shared.ts";
import type { AiHttpRequest } from "../http.ts";
import {
  type DecisionAnswer,
  DecisionAnswerSchema,
  type DecisionChoiceProbability,
  type DecisionChoiceQuestion,
  type DecisionContent,
  type DecisionImagePart,
  type DecisionLevel,
  type DecisionOption,
  type DecisionPart,
  DecisionPartSchema,
  type DecisionQuestion,
  DecisionQuestionSchema,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionScoreProbability,
  type DecisionScoreQuestion,
  type DecisionUsage,
} from "./form.ts";
import {
  arrange,
  type DecisionModule,
  type DecisionOutput,
  FOREIGN_FAILS,
  levelLabel,
  mediaFromUrl,
  plainText,
  type Slot,
  urlOfMedia,
  vendor,
} from "./shared.ts";

const API = "openai.decisions";
const PATH = "/decisions";

// --- Reading requests -------------------------------------------------------------------------

/** Reads a part of a user message or of instructions, or `undefined` when it can't be mapped. */
function readPart(value: unknown, path: string): DecisionPart | undefined {
  if (!isRecord(value)) return undefined;
  const fields = new Fields(value, path);
  let part: DecisionPart;
  if (value.type === "input_text") {
    const text = fields.string("text");
    if (text === undefined) return undefined;
    part = { type: "text", text };
  } else if (value.type === "input_image") {
    const url = fields.get("image_url");
    const source = typeof url === "string" ? mediaFromUrl(url) : undefined;
    if (source === undefined) return undefined;
    fields.take("image_url");
    const image: DecisionImagePart = { type: "image", source };
    const detail = fields.string("detail");
    if (detail !== undefined) image.detail = detail;
    part = image;
  } else if (value.type === "input_json") {
    const data = fields.get("data");
    if (data === undefined) return undefined;
    fields.take("data");
    part = { type: "json", data: keep(data, `${path}.data`) };
  } else {
    return undefined;
  }
  fields.take("type");
  extend(part, API, fields.rest());
  return part;
}

/**
 * The parts of a user message, or `undefined` for any other item, and for a user message with
 * fields or parts that the form can't hold, which stays whole as a vendor item.
 */
function userParts(item: unknown, path: string): DecisionPart[] | undefined {
  if (!isRecord(item) || item.role !== "user") return undefined;
  for (const key of Object.keys(item)) {
    if (key === "role" || key === "content" || item[key] === undefined) continue;
    if (key === "type" && item.type === "message") continue;
    return undefined;
  }
  const content = item.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  // An empty message has no parts to read into, and stays as it is.
  if (!Array.isArray(content) || content.length === 0) return undefined;
  const parts: DecisionPart[] = [];
  for (const [index, value] of content.entries()) {
    const part = readPart(value, `${path}.content[${index}]`);
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return parts;
}

function readInput(value: unknown, path: string): DecisionContent | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const content: (DecisionPart | VendorItem)[] = [];
  for (const [index, item] of value.entries()) {
    const at = `${path}[${index}]`;
    const parts = userParts(item, at);
    if (parts === undefined) content.push(vendor(API, keep(item, at)));
    else content.push(...parts);
  }
  return content;
}

function readInstructions(value: unknown, path: string): DecisionContent | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  return value.map((item, index) => {
    const at = `${path}[${index}]`;
    return readPart(item, at) ?? vendor(API, keep(item, at));
  });
}

function readOption(value: unknown, path: string): DecisionOption | undefined {
  if (!isRecord(value)) return undefined;
  const fields = new Fields(value, path);
  const choice = fields.get("value");
  if (typeof choice !== "string" && typeof choice !== "boolean") return undefined;
  fields.take("value");
  const option: DecisionOption = { value: choice };
  const description = fields.string("description");
  if (description !== undefined) option.description = description;
  extend(option, API, fields.rest());
  return option;
}

function readLevel(value: unknown, path: string): DecisionLevel | undefined {
  if (!isRecord(value)) return undefined;
  const fields = new Fields(value, path);
  const level: DecisionLevel = {};
  const label = fields.string("label");
  if (label !== undefined) level.label = label;
  const description = fields.string("description");
  if (description !== undefined) level.description = description;
  extend(level, API, fields.rest());
  return level;
}

/** Reads every item of a list, or gives `undefined` when the list or one of its items can't be. */
function readAll<T>(
  list: unknown[] | undefined,
  path: string,
  read: (value: unknown, path: string) => T | undefined,
): T[] | undefined {
  if (list === undefined) return undefined;
  const result: T[] = [];
  for (const [index, item] of list.entries()) {
    const value = read(item, `${path}[${index}]`);
    if (value === undefined) return undefined;
    result.push(value);
  }
  return result;
}

function readQuestion(value: unknown, path: string): DecisionQuestion | VendorItem {
  if (!isRecord(value)) return vendor(API, keep(value, path));
  const fields = new Fields(value, path);
  let question: DecisionQuestion;
  if (value.type === "predicate") {
    question = { type: "boolean" };
  } else if (value.type === "choice") {
    const options = readAll(fields.list("choices"), `${path}.choices`, readOption);
    if (options === undefined) return vendor(API, keep(value, path));
    fields.take("choices");
    question = { type: "choice", options };
  } else if (value.type === "score") {
    const levels = readAll(fields.list("levels"), `${path}.levels`, readLevel);
    if (levels === undefined) return vendor(API, keep(value, path));
    fields.take("levels");
    question = { type: "score", levels };
  } else {
    return vendor(API, keep(value, path));
  }
  fields.take("type");
  const name = fields.string("name");
  if (name !== undefined) question.name = name;
  const instructions = readInstructions(fields.get("instructions"), `${path}.instructions`);
  if (instructions !== undefined) {
    fields.take("instructions");
    question.instructions = instructions;
  }
  extend(question, API, fields.rest());
  return question;
}

function readRequest(http: AiHttpRequest): DecisionRequest {
  const fields = new Fields(jsonBody(http, API), "body");
  const list = fields.list("questions");
  if (list === undefined) {
    throw invalid(`a request of ${API} has a list of questions`, { path: "body.questions" });
  }
  fields.take("questions");
  const request: DecisionRequest = { questions: [] };
  const model = fields.string("model");
  if (model !== undefined) request.model = model;
  const input = readInput(fields.get("input"), "body.input");
  if (input !== undefined) {
    fields.take("input");
    request.input = input;
  }
  request.questions = list.map((question, index) =>
    readQuestion(question, `body.questions[${index}]`),
  );
  const user = fields.string("safety_identifier");
  if (user !== undefined) request.userId = user;
  extend(request, API, fields.rest());
  return request;
}

// --- Writing requests -------------------------------------------------------------------------

/** JSON that `input_json` holds: an object, or a list of objects. */
function isObjects(data: unknown): boolean {
  return isRecord(data) || (Array.isArray(data) && data.every(isRecord));
}

/** The URL of an image that OpenAI takes: bytes as a data URL, or an `http` or `https` URL. */
function imageUrl(image: DecisionImagePart): string | undefined {
  const url = urlOfMedia(image.source, true);
  return url === undefined || /^(data:|https?:\/\/)/i.test(url) ? url : undefined;
}

/** Where a written item of `input` goes: into the run of a user message, or between messages. */
type Entry = { part: unknown } | { item: unknown };

class RequestWriter {
  constructor(readonly out: DecisionOutput) {}

  /** A part of the form as OpenAI's part, or `undefined` when it has no equivalent. */
  private known(
    part: DecisionPart | VendorItem,
    path: string,
  ): Record<string, unknown> | undefined {
    let written: Record<string, unknown>;
    if (part.type === "text") {
      written = { type: "input_text", text: part.text };
    } else if (part.type === "image") {
      const url = imageUrl(part);
      if (url === undefined) return undefined;
      written = { type: "input_image", image_url: url };
      if (part.detail !== undefined) written.detail = part.detail;
    } else if (part.type === "json") {
      if (!isObjects(part.data)) return undefined;
      written = { type: "input_json", data: part.data };
    } else {
      // Audio, video, files, other vendors' items, and parts of types that this version lacks.
      return undefined;
    }
    this.out.extensions(part.extensions, path, written, { fail: FOREIGN_FAILS });
    return written;
  }

  /** A part of the instructions of a question; `undefined` when it is left out. */
  part(part: DecisionPart | VendorItem, path: string): unknown {
    if (part.type === "vendor" && part.api === API) return part.value;
    const written = this.known(part, path);
    if (written !== undefined) return written;
    return settleItem(this.out, path, part, "fail", DecisionPartSchema, (replacement) =>
      this.part(replacement, path),
    );
  }

  /** An item of `input`; `undefined` when it is left out. */
  private entry(item: DecisionPart | VendorItem, path: string): Entry | undefined {
    if (item.type === "vendor" && item.api === API) return { item: item.value };
    const written = this.known(item, path);
    if (written !== undefined) return { part: written };
    const outcome = this.out.unmapped("item", path, item, "fail");
    // The vendor's item for a vendor item is an item of input; for a part, a part of a message.
    if ("raw" in outcome)
      return item.type === "vendor" ? { item: outcome.raw } : { part: outcome.raw };
    if ("replace" in outcome) {
      const replacement = check(
        DecisionPartSchema,
        outcome.replace,
        `the fallback's replacement for ${path}`,
      );
      return this.out.replacement(() => this.entry(replacement, path));
    }
    return undefined;
  }

  /**
   * `input`: a string as it is; parts as user messages, one for each run of parts between vendor
   * items, and OpenAI's vendor items in their places.
   */
  input(content: DecisionContent, path: string): unknown {
    if (typeof content === "string") return content;
    const items: unknown[] = [];
    let run: unknown[] | undefined;
    for (const [index, item] of content.entries()) {
      const entry = this.entry(item, `${path}[${index}]`);
      if (entry === undefined) continue;
      if ("part" in entry) {
        if (run === undefined) {
          run = [];
          items.push({ role: "user", content: run });
        }
        run.push(entry.part);
      } else {
        run = undefined;
        items.push(entry.item);
      }
    }
    return items;
  }

  /** Instructions: a string as it is, and parts as OpenAI's parts. */
  instructions(content: DecisionContent, path: string): unknown {
    if (typeof content === "string") return content;
    const parts: unknown[] = [];
    for (const [index, part] of content.entries()) {
      const written = this.part(part, `${path}[${index}]`);
      if (written !== undefined) parts.push(written);
    }
    return parts;
  }

  /** A description, which OpenAI takes as plain text only. */
  private description(
    content: DecisionContent | undefined,
    path: string,
    target: Record<string, unknown>,
  ): void {
    if (content === undefined) return;
    const text = plainText(content);
    if (text === undefined) settle(this.out, path, content, "fail", target);
    else target.description = text;
  }

  private choices(question: DecisionChoiceQuestion, path: string): unknown[] {
    return question.options.map((option, index) => {
      const at = `${path}.options[${index}]`;
      const written: Record<string, unknown> = { value: option.value };
      this.description(option.description, `${at}.description`, written);
      this.out.extensions(option.extensions, at, written);
      return written;
    });
  }

  private levels(question: DecisionScoreQuestion, path: string): unknown[] {
    return question.levels.map((level, index) => {
      const at = `${path}.levels[${index}]`;
      const written: Record<string, unknown> = {};
      if (level.label === undefined) required(this.out, `${at}.label`, written);
      else written.label = level.label;
      this.description(level.description, `${at}.description`, written);
      this.out.extensions(level.extensions, at, written);
      return written;
    });
  }

  /** A question of the form as OpenAI's, or `undefined` when it has no equivalent. */
  private knownQuestion(
    question: DecisionQuestion | VendorItem,
    path: string,
  ): Record<string, unknown> | undefined {
    let written: Record<string, unknown>;
    if (question.type === "boolean") written = { type: "predicate" };
    else if (question.type === "choice") written = { type: "choice" };
    else if (question.type === "score") written = { type: "score" };
    // Boxes, other vendors' questions, and questions of types that this version lacks.
    else return undefined;
    if (question.name !== undefined) written.name = question.name;
    const instructions =
      question.instructions === undefined
        ? undefined
        : this.instructions(question.instructions, `${path}.instructions`);
    // OpenAI requires a question's instructions, with one part at least, so a list that is empty,
    // or that the fallback emptied, is none.
    // @decision .agents/decisions/261128_064409-ai-decision-formats.md#fields-that-an-api-requires
    if (instructions === undefined || (Array.isArray(instructions) && instructions.length === 0)) {
      required(this.out, `${path}.instructions`, written);
    } else written.instructions = instructions;
    if (question.type === "boolean") {
      // A predicate has no description of its outcomes; a fallback may fold them into the instructions.
      if (question.yes !== undefined)
        settle(this.out, `${path}.yes`, question.yes, "fail", written);
      if (question.no !== undefined) settle(this.out, `${path}.no`, question.no, "fail", written);
    } else if (question.type === "choice") {
      written.choices = this.choices(question, path);
    } else {
      written.levels = this.levels(question, path);
    }
    this.out.extensions(question.extensions, path, written);
    return written;
  }

  /** A question; `undefined` when it is left out. */
  question(question: DecisionQuestion | VendorItem, path: string): unknown {
    if (question.type === "vendor" && question.api === API) return question.value;
    const written = this.knownQuestion(question, path);
    if (written !== undefined) return written;
    return settleItem(this.out, path, question, "fail", DecisionQuestionSchema, (replacement) =>
      this.question(replacement, path),
    );
  }
}

function writeRequest(request: DecisionRequest, out: DecisionOutput): AiHttpRequest {
  const writer = new RequestWriter(out);
  const body: Record<string, unknown> = {};
  if (request.model === undefined) required(out, "model", body);
  else body.model = request.model;
  if (request.input === undefined) required(out, "input", body);
  else body.input = writer.input(request.input, "input");
  const questions: unknown[] = [];
  for (const [index, question] of request.questions.entries()) {
    const written = writer.question(question, `questions[${index}]`);
    if (written !== undefined) questions.push(written);
  }
  body.questions = questions;
  if (request.userId !== undefined) body.safety_identifier = request.userId;
  out.extensions(request.extensions, "", body, { fail: FOREIGN_FAILS });
  return { method: "POST", path: PATH, body };
}

// --- Reading answers --------------------------------------------------------------------------

/** Reports whether an object has exactly the given keys. */
function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).filter((key) => value[key] !== undefined);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function choiceProbabilities(value: unknown): DecisionChoiceProbability[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: DecisionChoiceProbability[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !hasKeys(entry, ["value", "probability"])) return undefined;
    const { value: choice, probability } = entry;
    if (typeof choice !== "string" && typeof choice !== "boolean") return undefined;
    if (typeof probability !== "number" || !Number.isFinite(probability)) return undefined;
    result.push({ value: choice, probability });
  }
  return result;
}

function scoreProbabilities(value: unknown): DecisionScoreProbability[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: DecisionScoreProbability[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const labeled = typeof entry.label === "string";
    if (!hasKeys(entry, labeled ? ["label", "value", "probability"] : ["value", "probability"])) {
      return undefined;
    }
    const { value: level, probability } = entry;
    if (!Number.isSafeInteger(level) || (level as number) < 0) return undefined;
    if (typeof probability !== "number" || !Number.isFinite(probability)) return undefined;
    const read: DecisionScoreProbability = { level: level as number, probability };
    if (labeled) read.label = entry.label as string;
    result.push(read);
  }
  return result;
}

function readAnswer(value: unknown, path: string): DecisionAnswer | VendorItem {
  if (!isRecord(value)) return vendor(API, keep(value, path));
  const fields = new Fields(value, path);
  let answer: DecisionAnswer;
  if (value.type === "predicate") {
    const probability = fields.number("probability");
    if (probability === undefined) return vendor(API, keep(value, path));
    answer = { type: "boolean", probability };
  } else if (value.type === "choice") {
    const choice = fields.get("choice");
    if (typeof choice !== "string" && typeof choice !== "boolean") {
      return vendor(API, keep(value, path));
    }
    fields.take("choice");
    answer = { type: "choice", choice };
    const probabilities = choiceProbabilities(fields.get("probabilities"));
    if (probabilities !== undefined) {
      fields.take("probabilities");
      answer.probabilities = probabilities;
    }
  } else if (value.type === "score") {
    const score = fields.number("score");
    if (score === undefined) return vendor(API, keep(value, path));
    answer = { type: "score", score };
    const probabilities = scoreProbabilities(fields.get("probabilities"));
    if (probabilities !== undefined) {
      fields.take("probabilities");
      answer.probabilities = probabilities;
    }
  } else if (value.type === "refusal") {
    answer = { type: "refusal" };
  } else {
    return vendor(API, keep(value, path));
  }
  fields.take("type");
  const name = fields.string("name");
  if (name !== undefined) answer.name = name;
  else fields.isNull("name");
  extend(answer, API, fields.rest());
  return answer;
}

function readUsage(value: Record<string, unknown>): DecisionUsage {
  const fields = new Fields(value, "body.usage");
  const usage: DecisionUsage = {};
  const input = fields.number("input_tokens");
  if (input !== undefined) usage.inputTokens = input;
  const output = fields.number("output_tokens");
  if (output !== undefined) usage.outputTokens = output;
  const total = fields.number("total_tokens");
  if (total !== undefined) usage.totalTokens = total;
  const cached = fields.number("input_tokens_details", "cached_tokens");
  if (cached !== undefined) usage.cacheReadTokens = cached;
  extend(usage, API, fields.rest());
  return usage;
}

function readResponse(body: unknown): DecisionResponse {
  const fields = new Fields(structure(body, "body"), "body");
  const list = fields.list("answers");
  if (list === undefined) {
    throw invalid(`an answer of ${API} has a list of answers`, { path: "body.answers" });
  }
  fields.take("answers");
  const response: DecisionResponse = { answers: [] };
  const model = fields.string("model");
  if (model !== undefined) response.model = model;
  response.answers = list.map((answer, index) => readAnswer(answer, `body.answers[${index}]`));
  const usage = fields.record("usage");
  if (usage !== undefined) {
    fields.take("usage");
    response.usage = readUsage(usage);
  }
  extend(response, API, fields.rest());
  return response;
}

// --- Writing answers --------------------------------------------------------------------------

class ResponseWriter {
  constructor(readonly out: DecisionOutput) {}

  /** `confidence`, which OpenAI requires and documents no formula for: its own value, or fails. */
  private confidence(answer: DecisionAnswer, path: string, written: Record<string, unknown>): void {
    if (Object.hasOwn(answer.extensions?.[API] ?? {}, "confidence")) return;
    required(this.out, `${path}.confidence`, written);
  }

  /** An answer of the form as OpenAI's, or `undefined` when it has no equivalent. */
  private known(
    answer: DecisionAnswer | VendorItem,
    slot: Slot,
  ): Record<string, unknown> | undefined {
    const name = slot.name ?? null;
    const path = slot.path;
    let written: Record<string, unknown>;
    if (answer.type === "boolean") {
      written = { type: "predicate", name, probability: answer.probability };
    } else if (answer.type === "choice") {
      written = { type: "choice", name, choice: answer.choice };
      if (answer.probabilities === undefined) required(this.out, `${path}.probabilities`, written);
      else {
        written.probabilities = answer.probabilities.map((entry) => ({
          value: entry.value,
          probability: entry.probability,
        }));
      }
      this.confidence(answer, path, written);
    } else if (answer.type === "score") {
      written = { type: "score", name, score: answer.score };
      if (answer.probabilities === undefined) required(this.out, `${path}.probabilities`, written);
      else {
        const entries: Record<string, unknown>[] = [];
        const unlabeled: number[] = [];
        for (const [index, entry] of answer.probabilities.entries()) {
          const label = entry.label ?? levelLabel(slot.question, entry.level);
          const item: Record<string, unknown> = {
            value: entry.level,
            probability: entry.probability,
          };
          if (label === undefined) unlabeled.push(index);
          else item.label = label;
          entries.push(item);
        }
        written.probabilities = entries;
        for (const index of unlabeled) {
          required(this.out, `${path}.probabilities[${index}].label`, entries[index] ?? {});
        }
      }
      this.confidence(answer, path, written);
    } else if (answer.type === "refusal") {
      written = { type: "refusal", name };
    } else {
      // Boxes, other vendors' answers, and answers of types that this version lacks.
      return undefined;
    }
    this.out.extensions(answer.extensions, path, written);
    return written;
  }

  /** The answer of a slot; `undefined` when it is left out. */
  answer(slot: Slot): unknown {
    const answer = slot.answer;
    if (answer === undefined) {
      // A question without an answer.
      const outcome = this.out.unmapped("required", slot.path, undefined, "fail");
      if ("raw" in outcome) return outcome.raw;
      if ("replace" in outcome) {
        const replacement = check(
          DecisionAnswerSchema,
          outcome.replace,
          `the fallback's replacement for ${slot.path}`,
        );
        return this.out.replacement(() => this.answer({ ...slot, answer: replacement }));
      }
      return undefined;
    }
    if (answer.type === "vendor" && answer.api === API) return answer.value;
    const written = this.known(answer, slot);
    if (written !== undefined) return written;
    return settleItem(this.out, slot.path, answer, "fail", DecisionAnswerSchema, (replacement) =>
      this.answer({ ...slot, answer: replacement }),
    );
  }
}

function writeUsage(
  usage: DecisionUsage | undefined,
  out: DecisionOutput,
  body: Record<string, unknown>,
): void {
  if (usage === undefined) {
    required(out, "usage", body);
    return;
  }
  const written: Record<string, unknown> = {};
  if (usage.inputTokens === undefined) required(out, "usage.inputTokens", written);
  else written.input_tokens = usage.inputTokens;
  if (usage.outputTokens === undefined) required(out, "usage.outputTokens", written);
  else written.output_tokens = usage.outputTokens;
  const total =
    usage.totalTokens ??
    (usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens
      : undefined);
  if (total !== undefined) written.total_tokens = total;
  // OpenAI's reference requires both details. A count that neither the form nor the extensions
  // give is 0, as the writer of OpenAI's Responses API writes it; the extensions' own counts,
  // merged below, take the place of the zeros.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  written.input_tokens_details = {
    cached_tokens: usage.cacheReadTokens ?? 0,
    cache_write_tokens: 0,
  };
  written.output_tokens_details = { reasoning_tokens: 0 };
  out.extensions(usage.extensions, "usage", written);
  body.usage = written;
}

function writeResponse(
  response: DecisionResponse,
  out: DecisionOutput,
  questions: readonly (DecisionQuestion | VendorItem)[] | undefined,
): Record<string, unknown> {
  const writer = new ResponseWriter(out);
  const body: Record<string, unknown> = {};
  if (response.model === undefined) required(out, "model", body);
  else body.model = response.model;
  const { slots, others } = arrange(response.answers, questions);
  const answers: unknown[] = [];
  for (const slot of slots) {
    const written = writer.answer(slot);
    // OpenAI's answers are positional: one that the fallback left out would move the rest.
    // @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
    if (written === undefined) {
      if (out.dropped) out.replacement(() => out.unmapped("item", slot.path, slot.answer, "fail"));
    } else {
      answers.push(written);
    }
  }
  for (const slot of others) {
    // An answer to none of the questions: after the others, unless the fallback leaves it out.
    const written = settleItem(
      out,
      slot.path,
      slot.answer,
      "fail",
      DecisionAnswerSchema,
      (answer) => writer.answer({ ...slot, answer }),
    );
    if (written !== undefined) answers.push(written);
  }
  body.answers = answers;
  writeUsage(response.usage, out, body);
  out.extensions(response.extensions, "", body);
  return body;
}

/** The module of `openai.decisions`. */
export const openaiDecisions: DecisionModule = {
  prefix: "/v1",
  readRequest,
  writeRequest,
  readResponse,
  writeResponse,
  readError: (body, status) => readOpenAiError(API, body, status),
  writeError: (error) => writeOpenAiError(API, error),
};
