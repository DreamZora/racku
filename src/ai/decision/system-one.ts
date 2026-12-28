/**
 * The System One family of decision APIs: TypeSafe's System One API, `typesafe.systemone`, and
 * the APIs that follow it with departures of their own, `openrouter.decisions`,
 * `perplexity.decisions`, and Cloudflare's Clef, `cloudflare.clef`. Evidence in `state`, maps of
 * questions and answers, TypeSafe's and OpenRouter's assets, the media parts of each API, Clef's
 * lists of media and its envelope, and the error bodies of the four.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#apis-and-functions
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-mappings
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#fields-that-an-api-requires
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#normalizations
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#openrouters-decisions-api
 */
import type * as v from "valibot";
import {
  type AiError,
  type AiErrorType,
  check,
  define,
  extend,
  invalid,
  isRecord,
  keep,
  type Media,
  mergeInto,
  required,
  settle,
  settled,
  settleItem,
  TextSchema,
  toDataUrl,
  type VendorItem,
} from "../common.ts";
import {
  Fields,
  jsonBody,
  pathPart,
  put,
  segment,
  structure,
  typeOfStatus,
  without,
} from "../generation/shared.ts";
import type { AiHttpRequest } from "../http.ts";
import {
  type DecisionAnswer,
  DecisionAnswerSchema,
  type DecisionApi,
  type DecisionBooleanQuestion,
  type DecisionChoiceAnswer,
  DecisionChoiceProbabilitiesSchema,
  type DecisionChoiceProbability,
  DecisionChoiceProbabilitySchema,
  type DecisionChoiceQuestion,
  type DecisionContent,
  DecisionContentSchema,
  type DecisionImagePart,
  type DecisionLevel,
  DecisionLevelSchema,
  type DecisionMediaPart,
  type DecisionOption,
  DecisionOptionSchema,
  type DecisionPart,
  DecisionPartSchema,
  type DecisionQuestion,
  DecisionQuestionSchema,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionScoreAnswer,
  DecisionScoreProbabilitiesSchema,
  type DecisionScoreProbability,
  DecisionScoreProbabilitySchema,
  type DecisionScoreQuestion,
  type DecisionUsage,
  DecisionUsageSchema,
  TokensSchema,
} from "./form.ts";
import {
  arrange,
  bareExtensions,
  byLevel,
  canonicalBase64,
  choiceConfidence,
  type DecisionModule,
  type DecisionOutput,
  errorStatus,
  FOREIGN_FAILS,
  generatedName,
  levelLabel,
  lookup,
  mediaFromUrl,
  requiredValue,
  type Slot,
  scoreConfidence,
  sniffImage,
  urlOfMedia,
  vendor,
  withAnswer,
} from "./shared.ts";

type SystemOneApi = Exclude<DecisionApi, "openai.decisions">;

const TYPESAFE = "typesafe.systemone";
const OPENROUTER = "openrouter.decisions";
const PERPLEXITY = "perplexity.decisions";
const CLEF = "cloudflare.clef";

/** A value of the form that the API being written has no equivalent of. */
const NONE: unique symbol = Symbol("none");
/** An item of content that Clef takes in one of its lists, outside the content. */
const MOVED: unique symbol = Symbol("moved");

// --- The APIs ---------------------------------------------------------------------------------

/** A media part of an API, which `state`, instructions, and criteria hold. */
interface MediaCodec {
  /** The `type` of the API's part. */
  type: string;
  /** The type of the form's part. */
  form: "image" | "audio" | "video" | "file";
  /** The values of an image's `detail` that the part takes, or `undefined` when it has none. */
  details: ReadonlySet<string> | undefined;
  /** Reads a part, or gives `undefined` when it can't be mapped. */
  read(value: Record<string, unknown>, path: string, api: string): DecisionPart | undefined;
  /** Writes a part, or gives `undefined` for media that the API can't take. */
  write(part: DecisionImagePart | DecisionMediaPart): Record<string, unknown> | undefined;
}

/** The media types of the image bytes that Perplexity and Clef take. */
const WEB_IMAGES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);

/**
 * The parts `{ type: "image_url", image_url: { url, detail? } }`.
 *
 * @param urls Whether the API takes URLs that the vendor fetches.
 * @param details The values of `detail` that the API lists, or `undefined` when it has none.
 * @param types The media types of the image bytes that the API takes, or `undefined` for any.
 */
function imageUrl(
  urls: boolean,
  details: ReadonlySet<string> | undefined,
  types?: ReadonlySet<string>,
): MediaCodec {
  return {
    type: "image_url",
    form: "image",
    details,
    read(value, path, api) {
      const fields = new Fields(value, path);
      const url = fields.string("image_url", "url");
      const source = url === undefined ? undefined : mediaFromUrl(url, urls);
      if (source === undefined) return undefined;
      const part: DecisionImagePart = { type: "image", source };
      const level = details === undefined ? undefined : fields.string("image_url", "detail");
      if (level !== undefined) part.detail = level;
      fields.take("type");
      extend(part, api, fields.rest());
      return part;
    },
    write(part) {
      // Bytes of another type would reach a vendor that refuses them.
      // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
      const source = part.source;
      if (types !== undefined && source.type === "data" && !types.has(source.mediaType)) {
        return undefined;
      }
      const url = urlOfMedia(source, urls);
      if (url === undefined) return undefined;
      const image: Record<string, unknown> = { url };
      const level = part.type === "image" ? part.detail : undefined;
      if (level !== undefined && details?.has(level)) image.detail = level;
      return { type: "image_url", image_url: image };
    },
  };
}

/** The formats of OpenRouter's audio and their media types. */
const AUDIO_TYPES: Readonly<Record<string, string>> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/opus",
  webm: "audio/webm",
};

/** The format that the writer gives each media type of audio. */
const AUDIO_FORMATS: Readonly<Record<string, string>> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/aiff": "aiff",
  "audio/x-aiff": "aiff",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/webm": "webm",
};

/** OpenRouter's `{ type: "input_audio", input_audio: { data, format } }`, raw base64. */
const inputAudio: MediaCodec = {
  type: "input_audio",
  form: "audio",
  details: undefined,
  read(value, path, api) {
    const fields = new Fields(value, path);
    const data = fields.string("input_audio", "data");
    const format = fields.get("input_audio", "format");
    const mediaType = lookup(AUDIO_TYPES, format);
    const bytes = data === undefined ? undefined : canonicalBase64(data);
    if (bytes === undefined || mediaType === undefined) return undefined;
    // A format that the writer wouldn't give the media type, such as mpeg for mp3, stays.
    if (AUDIO_FORMATS[mediaType] === format) fields.take("input_audio", "format");
    fields.take("type");
    const part: DecisionMediaPart = {
      type: "audio",
      source: { type: "data", data: bytes, mediaType },
    };
    extend(part, api, fields.rest());
    return part;
  },
  write(part) {
    const source = part.source;
    const format = source.type === "data" ? lookup(AUDIO_FORMATS, source.mediaType) : undefined;
    if (format === undefined || source.type !== "data") return undefined;
    return { type: "input_audio", input_audio: { data: source.data.toBase64(), format } };
  },
};

/** A part whose media is a URL in a field of an object, such as `video_url.url`. */
function urlPart(type: string, form: "video" | "file", outer: string, inner: string): MediaCodec {
  return {
    type,
    form,
    details: undefined,
    read(value, path, api) {
      const fields = new Fields(value, path);
      const url = fields.string(outer, inner);
      const source = url === undefined ? undefined : mediaFromUrl(url);
      if (source === undefined) return undefined;
      fields.take("type");
      const part: DecisionMediaPart = { type: form, source };
      extend(part, api, fields.rest());
      return part;
    },
    write(part) {
      const url = urlOfMedia(part.source, true);
      return url === undefined ? undefined : { type, [outer]: { [inner]: url } };
    },
  };
}

/** How a writer gets the confidence of the answers of choices and scores. */
type Confidence =
  | "optional"
  | "required"
  | {
      choice(probabilities: readonly number[]): number | undefined;
      score(probabilities: readonly number[]): number | undefined;
    };

/** What sets one API of the family apart from the others. */
interface Profile {
  api: SystemOneApi;
  /** The path of a request for a model. */
  path(model: string | undefined): string;
  /** The media parts of content. */
  media: readonly MediaCodec[];
  /** Assets: TypeSafe reads and writes them; OpenRouter reads them and writes media parts. */
  assets: "write" | "read" | false;
  box: boolean;
  refusal: boolean;
  confidence: Confidence;
  /** Whether choice and score answers require probabilities, and scores the labels of a legend. */
  strict: boolean;
  /**
   * The questions that require instructions: all of them, boxes, booleans without `yes` or `no`,
   * or none.
   */
  instructions: "all" | "box" | "boolean" | "none";
  /** The media that instructions and criteria may hold, where they hold less than `state`. */
  questionMedia?: readonly MediaCodec["form"][];
  /** OpenRouter's `user` and cached tokens. */
  openrouter: boolean;
}

const PROFILES: Readonly<Record<SystemOneApi, Profile>> = {
  [TYPESAFE]: {
    api: TYPESAFE,
    path: () => "/systemone",
    media: [],
    assets: "write",
    box: true,
    refusal: false,
    confidence: { choice: choiceConfidence, score: (levels) => scoreConfidence(levels, "middle") },
    strict: true,
    instructions: "none",
    openrouter: false,
  },
  [OPENROUTER]: {
    api: OPENROUTER,
    path: () => "/decisions",
    media: [
      // The details that OpenRouter's guide lists; another, such as OpenAI's original, drops.
      // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
      imageUrl(true, new Set(["auto", "low", "high"])),
      inputAudio,
      urlPart("video_url", "video", "video_url", "url"),
      urlPart("file", "file", "file", "file_data"),
    ],
    assets: "read",
    box: true,
    refusal: true,
    confidence: "optional",
    strict: false,
    instructions: "box",
    // OpenRouter refuses audio, video, and files in instructions and criteria, on every model;
    // some of its models take images there.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
    questionMedia: ["image"],
    openrouter: true,
  },
  [PERPLEXITY]: {
    api: PERPLEXITY,
    path: () => "/decisions",
    media: [imageUrl(false, undefined, WEB_IMAGES)],
    assets: false,
    box: false,
    refusal: false,
    confidence: { choice: choiceConfidence, score: (levels) => scoreConfidence(levels, "top") },
    strict: true,
    // Perplexity refuses a noul with neither instructions nor criteria.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
    instructions: "boolean",
    openrouter: false,
  },
  [CLEF]: {
    api: CLEF,
    path: (model) => `/run/@cf/cloudflare/${segment(model ?? "")}`,
    media: [],
    assets: false,
    box: false,
    refusal: false,
    confidence: "required",
    strict: true,
    instructions: "all",
    openrouter: false,
  },
};

/** Reports whether a value is a media part of the API. */
function isMedia(profile: Profile, value: unknown): value is Record<string, unknown> {
  return isRecord(value) && profile.media.some((codec) => codec.type === value.type);
}

/** Reports whether a value holds a media part of the API below its top level. */
function holdsMedia(profile: Profile, value: unknown): boolean {
  if (profile.media.length === 0) return false;
  const items = Array.isArray(value) ? value : isRecord(value) ? Object.values(value) : [];
  return items.some((item) => isMedia(profile, item) || holdsMedia(profile, item));
}

// --- Reading content --------------------------------------------------------------------------

/** The image formats of assets and their media types. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};
/** The media types of image parts of a multipart request. */
const PART_TYPES: Readonly<Record<string, string>> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
};
/** The format that the writer gives each media type of TypeSafe's images: PNG and JPEG only. */
const IMAGE_FORMATS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
};
const ASSET_FIELDS = ["type", "format", "data_base64", "part"];

/** A file part of a multipart request. */
interface FilePart {
  data: Uint8Array;
  mediaType: string;
}

/** The bytes of an asset, or `undefined` for an asset that can't be read into an image part. */
function readAsset(asset: unknown, files: ReadonlyMap<string, FilePart>): Media | undefined {
  if (!isRecord(asset) || (asset.type !== undefined && asset.type !== "image")) return undefined;
  if (Object.keys(asset).some((key) => !ASSET_FIELDS.includes(key))) return undefined;
  const format = asset.format === undefined ? undefined : lookup(IMAGE_TYPES, asset.format);
  if (asset.format !== undefined && format === undefined) return undefined;
  if (asset.part !== undefined) {
    // A part wins over data_base64, as TypeSafe reads it.
    const file = typeof asset.part === "string" ? files.get(asset.part) : undefined;
    if (file === undefined) return undefined;
    const mediaType = format ?? lookup(PART_TYPES, file.mediaType) ?? sniffImage(file.data);
    return mediaType === undefined ? undefined : { type: "data", data: file.data, mediaType };
  }
  if (format === undefined || typeof asset.data_base64 !== "string") return undefined;
  const data = canonicalBase64(asset.data_base64);
  return data === undefined ? undefined : { type: "data", data, mediaType: format };
}

/** An asset of a multipart request that the extensions keep, as JSON with `data_base64`. */
function jsonAsset(asset: unknown, files: ReadonlyMap<string, FilePart>): unknown {
  if (!isRecord(asset) || typeof asset.part !== "string") return asset;
  const source = readAsset(asset, files);
  const format = source?.type === "data" ? lookup(IMAGE_FORMATS, source.mediaType) : undefined;
  if (source?.type !== "data" || format === undefined) return asset;
  const written: Record<string, unknown> = {};
  for (const key of Object.keys(asset)) {
    if (key !== "part" && key !== "data_base64") define(written, key, asset[key]);
  }
  written.format ??= format;
  written.data_base64 = source.data.toBase64();
  return written;
}

/** Reads `state`, instructions, and criteria, and notes which assets their strings use. */
class Reader {
  /** Assets that whole strings took as image parts. */
  readonly consumed = new Set<string>();
  /** Assets that strings refer to inside longer text or JSON, whose references stay as text. */
  readonly inText = new Set<string>();

  constructor(
    readonly profile: Profile,
    readonly assets: ReadonlyMap<string, Media | undefined>,
  ) {}

  /** The image part of a string that is the whole reference of an asset that can be read. */
  private ref(text: string, take: boolean): DecisionImagePart | undefined {
    const source = this.assets.get(text);
    if (source === undefined) return undefined;
    if (take) this.consumed.add(text);
    return { type: "image", source };
  }

  /** Notes the assets that the strings of a value refer to, which stay as text. */
  scan(value: unknown): void {
    if (this.assets.size === 0) return;
    if (typeof value === "string") {
      for (const key of this.assets.keys()) if (value.includes(key)) this.inText.add(key);
    } else if (Array.isArray(value)) {
      for (const item of value) this.scan(item);
    } else if (isRecord(value)) {
      for (const key of Object.keys(value)) this.scan(value[key]);
    }
  }

  private media(value: Record<string, unknown>, path: string): DecisionPart | VendorItem {
    const codec = this.profile.media.find((entry) => entry.type === value.type);
    return codec?.read(value, path, this.profile.api) ?? vendor(this.profile.api, value);
  }

  /** Reads a value as `state` is read. */
  content(value: unknown, path: string): DecisionContent {
    if (typeof value === "string") {
      const image = this.ref(value, true);
      if (image !== undefined) return [image];
      this.scan(value);
      return value;
    }
    keep(value, path);
    if (Array.isArray(value)) {
      const parts = value.some(
        (item) =>
          isMedia(this.profile, item) ||
          (typeof item === "string" && this.ref(item, false) !== undefined),
      );
      if (parts) return value.map((item, index) => this.item(item, `${path}[${index}]`));
    } else if (isMedia(this.profile, value)) {
      return [this.media(value, path)];
    }
    this.scan(value);
    // Media inside JSON would reach another API as text: the whole value stays the vendor's.
    if (holdsMedia(this.profile, value)) return [vendor(this.profile.api, value)];
    return [{ type: "json", data: value }];
  }

  /** Reads an item of a list that holds media parts or whole references of assets. */
  private item(value: unknown, path: string): DecisionPart | VendorItem {
    if (typeof value === "string") {
      const image = this.ref(value, true);
      if (image !== undefined) return image;
      this.scan(value);
      return { type: "text", text: value };
    }
    if (isMedia(this.profile, value)) return this.media(value, path);
    this.scan(value);
    if (holdsMedia(this.profile, value)) return vendor(this.profile.api, value);
    return { type: "json", data: value };
  }

  /** Reads the map of questions into the list, in the map's order. */
  questions(map: Record<string, unknown>, path: string): (DecisionQuestion | VendorItem)[] {
    return Object.keys(map).map((key) => this.question(key, map[key], `${path}.${key}`));
  }

  private question(key: string, value: unknown, path: string): DecisionQuestion | VendorItem {
    const api = this.profile.api;
    const whole = (): VendorItem => {
      const kept = keep(value, path);
      this.scan(kept);
      return vendor(api, { [key]: kept });
    };
    if (!isRecord(value)) return whole();
    const fields = new Fields(value, path);
    let question: DecisionQuestion;
    if (value.type === "noul") {
      const boolean: DecisionBooleanQuestion = { type: "boolean", name: key };
      for (const [side, field] of [
        ["true", "yes"],
        ["false", "no"],
      ] as const) {
        const criterion = fields.get("criteria", side);
        if (criterion === undefined) continue;
        fields.take("criteria", side);
        if (criterion !== null)
          boolean[field] = this.content(criterion, `${path}.criteria.${side}`);
      }
      fields.isNull("criteria");
      question = boolean;
    } else if (value.type === "choice") {
      const criteria = fields.record("criteria");
      if (criteria === undefined) return whole();
      fields.take("criteria");
      const options = Object.keys(criteria).map((name): DecisionOption => {
        const option: DecisionOption = { value: name };
        const description = criteria[name];
        if (description !== null && description !== undefined) {
          option.description = this.content(description, `${path}.criteria.${name}`);
        }
        return option;
      });
      question = { type: "choice", name: key, options };
    } else if (value.type === "score") {
      const criteria = fields.list("criteria");
      // A level that is null has no value of its own, so the question stays the vendor's.
      if (criteria === undefined || criteria.includes(null)) return whole();
      fields.take("criteria");
      const levels = criteria.map((criterion, index): DecisionLevel => {
        if (typeof criterion !== "string") {
          return { description: this.content(criterion, `${path}.criteria[${index}]`) };
        }
        const image = this.ref(criterion, true);
        if (image !== undefined) return { description: [image] };
        this.scan(criterion);
        return { label: criterion };
      });
      question = { type: "score", name: key, levels };
    } else if (value.type === "box" && this.profile.box) {
      question = { type: "box", name: key };
    } else {
      return whole();
    }
    fields.take("type");
    const instructions = fields.get("instructions");
    if (instructions !== undefined) {
      fields.take("instructions");
      if (instructions !== null) {
        question.instructions = this.content(instructions, `${path}.instructions`);
      }
    }
    extend(question, api, fields.rest());
    return question;
  }
}

// --- Reading requests -------------------------------------------------------------------------

function decodeRequestPart(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid(`the part named request of a multipart request of ${TYPESAFE} isn't UTF-8`, {
      path: "multipart.request",
    });
  }
}

/** The JSON body of a request of TypeSafe's, from its `request` part when it is multipart. */
function typesafeBody(http: AiHttpRequest): {
  body: Record<string, unknown>;
  files: Map<string, FilePart>;
} {
  const files = new Map<string, FilePart>();
  if (http.multipart === undefined || http.body !== undefined) {
    return { body: jsonBody(http, TYPESAFE), files };
  }
  let text: string | undefined;
  for (const part of http.multipart) {
    if (part.name === "request") text = "value" in part ? part.value : decodeRequestPart(part.data);
    else if ("data" in part) files.set(part.name, part);
  }
  if (text === undefined) {
    throw invalid(
      `a multipart request of ${TYPESAFE} holds its JSON body in a part named request`,
      {
        path: "multipart",
      },
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalid(`the part named request of a multipart request of ${TYPESAFE} isn't JSON`, {
      path: "multipart.request",
    });
  }
  return { body: structure(body, "multipart.request"), files };
}

const CLEF_PATH = /\/run\/(?:@|%40)cf\/cloudflare\/([^/]+)$/;
const CLEF_LISTS = [
  ["images", "image"],
  ["audio", "audio"],
  ["videos", "video"],
] as const;

/** Clef's media: a base64 data URL, or `{ content_type, base64 }`. */
function clefSource(item: unknown): Media | undefined {
  if (typeof item === "string") return mediaFromUrl(item, false);
  if (!isRecord(item) || Object.keys(item).length !== 2) return undefined;
  const { content_type: mediaType, base64 } = item;
  if (typeof mediaType !== "string" || typeof base64 !== "string") return undefined;
  const data = canonicalBase64(base64);
  return data === undefined ? undefined : { type: "data", data, mediaType };
}

/**
 * Clef's `images`, `audio`, and `videos`, as media parts: the images before the rest of `input`,
 * where Clef's schemas place them, and the audio and videos after it.
 *
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
 */
function readClefMedia(fields: Fields, request: DecisionRequest): void {
  const before: (DecisionPart | VendorItem)[] = [];
  const after: (DecisionPart | VendorItem)[] = [];
  for (const [key, type] of CLEF_LISTS) {
    const list = fields.list(key);
    if (list === undefined || list.length === 0) continue;
    fields.take(key);
    const parts = type === "image" ? before : after;
    for (const [index, item] of list.entries()) {
      const source = clefSource(item);
      if (source === undefined) {
        parts.push(vendor(CLEF, { [key]: [keep(item, `body.${key}[${index}]`)] }));
      } else {
        parts.push(type === "image" ? { type: "image", source } : { type, source });
      }
    }
  }
  if (before.length === 0 && after.length === 0) return;
  const input = request.input;
  const rest: (DecisionPart | VendorItem)[] =
    input === undefined || input === ""
      ? []
      : typeof input === "string"
        ? [{ type: "text", text: input }]
        : input;
  request.input = [...before, ...rest, ...after];
}

function readRequest(profile: Profile, http: AiHttpRequest): DecisionRequest {
  const api = profile.api;
  const { body, files } =
    api === TYPESAFE
      ? typesafeBody(http)
      : { body: jsonBody(http, api), files: new Map<string, FilePart>() };
  const fields = new Fields(body, "body");
  const map = fields.record("questions");
  if (map === undefined) {
    throw invalid(`a request of ${api} has a map of questions`, { path: "body.questions" });
  }
  fields.take("questions");
  const request: DecisionRequest = { questions: [] };
  const fromPath = api === CLEF ? pathPart(http.path, CLEF_PATH) : undefined;
  if (fromPath !== undefined) {
    request.model = fromPath;
    // A model of the body that differs from the path's stays in the extensions.
    if (fields.get("model") === fromPath) fields.take("model");
  } else {
    const model = fields.string("model");
    if (model !== undefined) request.model = model;
  }
  const assetMap = profile.assets === false ? undefined : fields.record("assets");
  const assets = new Map<string, Media | undefined>();
  for (const key of Object.keys(assetMap ?? {})) assets.set(key, readAsset(assetMap?.[key], files));
  const reader = new Reader(profile, assets);
  const state = fields.get("state");
  // A null state is no evidence: it stays as it came, for the vendor to refuse.
  if (state !== undefined && state !== null) {
    fields.take("state");
    request.input = reader.content(state, "body.state");
  }
  request.questions = reader.questions(map, "body.questions");
  if (api === CLEF) readClefMedia(fields, request);
  if (profile.openrouter) {
    const user = fields.string("user");
    if (user !== undefined) request.userId = user;
  }
  // An asset that only image parts took isn't kept: TypeSafe refuses an asset that nothing uses.
  for (const key of reader.consumed) if (!reader.inText.has(key)) fields.take("assets", key);
  const rest = fields.rest();
  if (rest !== undefined && files.size > 0 && isRecord(rest.assets)) {
    const kept: Record<string, unknown> = {};
    for (const key of Object.keys(rest.assets))
      define(kept, key, jsonAsset(rest.assets[key], files));
    rest.assets = kept;
  }
  extend(request, api, rest);
  const long = api === TYPESAFE ? http.headers?.["typesafe-danger-zone-long-context"] : undefined;
  if (long !== undefined) {
    extend(request, api, { headers: { "typesafe-danger-zone-long-context": long } });
  }
  return request;
}

// --- Writing requests -------------------------------------------------------------------------

function randomHex(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A written item of content, and whether it is the whole content when it is the only one. */
interface Written {
  value: unknown;
  whole: boolean;
}

/**
 * Writes the content of a request, and its questions. What the fallback gives for the fields of a
 * value that can't hold any, such as the string of a text, goes into the `given` of the object that
 * holds the value: a question's, or the body's.
 */
class Writer {
  /** The assets of the image parts written for TypeSafe, by their new keys. */
  readonly assets: Record<string, unknown> = {};
  /** Clef's lists of the media that move out of `input`. */
  readonly lists: Record<"images" | "audio" | "videos", unknown[]> = {
    images: [],
    audio: [],
    videos: [],
  };

  constructor(
    readonly profile: Profile,
    readonly out: DecisionOutput,
  ) {}

  /** Reports whether JSON would read as this API's media parts, and so change what it means. */
  private looksLikeMedia(data: unknown): boolean {
    return isMedia(this.profile, data) || holdsMedia(this.profile, data);
  }

  /** Writes content as `state` is written. */
  content(
    content: DecisionContent,
    path: string,
    given: Record<string, unknown>,
    input = false,
  ): unknown {
    if (typeof content === "string") return content;
    const list: Written[] = [];
    let moved = 0;
    for (const [index, item] of content.entries()) {
      const written = this.item(item, `${path}[${index}]`, given, input);
      if (written === MOVED) moved++;
      else if (written !== undefined) list.push(written);
    }
    // Clef's lists carry no positions: what remains is the state, "" when nothing does.
    if (input && this.profile.api === CLEF && moved === content.length) return "";
    const [only] = list;
    if (content.length - moved === 1 && only?.whole) return only.value;
    return list.map((item) => item.value);
  }

  /** Moves Clef's images, audio, and videos out of `input` into their lists. */
  private moveOut(
    item: DecisionPart | VendorItem,
    path: string,
    given: Record<string, unknown>,
  ): boolean {
    if (item.type === "vendor") {
      const value = item.value;
      if (item.api !== CLEF || !isRecord(value)) return false;
      const keys = Object.keys(value);
      const key = keys[0];
      if (keys.length !== 1 || (key !== "images" && key !== "audio" && key !== "videos")) {
        return false;
      }
      const list = value[key];
      if (!Array.isArray(list)) return false;
      this.lists[key].push(...list);
      return true;
    }
    if (item.type !== "image" && item.type !== "audio" && item.type !== "video") return false;
    // URLs stay, and fail: Clef doesn't fetch them.
    if (item.source.type !== "data") return false;
    // So do images of types that Clef doesn't take.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
    if (item.type === "image" && !WEB_IMAGES.has(item.source.mediaType)) return false;
    if (item.type === "image" && item.detail !== undefined) {
      settle(this.out, `${path}.detail`, item.detail, "drop", given);
    }
    bareExtensions(this.out, item.extensions, path, given);
    const key = item.type === "image" ? "images" : item.type === "audio" ? "audio" : "videos";
    this.lists[key].push(toDataUrl(item.source.mediaType, item.source.data));
    return true;
  }

  /** An item of content, of `state` when `input`; `undefined` when it is left out. */
  private item(
    item: DecisionPart | VendorItem,
    path: string,
    given: Record<string, unknown>,
    input: boolean,
  ): Written | typeof MOVED | undefined {
    const moves = (other: DecisionPart | VendorItem): boolean =>
      input && this.profile.api === CLEF && this.moveOut(other, path, given);
    if (moves(item)) return MOVED;
    const value = this.known(item, path, given, input);
    if (value !== NONE) {
      return {
        value,
        whole: item.type === "json" || item.type === "text" || item.type === "vendor",
      };
    }
    return settleItem(
      this.out,
      path,
      item,
      "fail",
      DecisionPartSchema,
      (replacement) => this.item(replacement, path, given, input),
      (raw) => (moves(vendor(this.profile.api, raw)) ? MOVED : { value: raw, whole: false }),
    );
  }

  private known(
    item: DecisionPart | VendorItem,
    path: string,
    given: Record<string, unknown>,
    input: boolean,
  ): unknown {
    switch (item.type) {
      case "text":
        bareExtensions(this.out, item.extensions, path, given);
        return item.text;
      case "json":
        // JSON that this API would read as its media parts would reach the model changed.
        if (this.looksLikeMedia(item.data)) return NONE;
        bareExtensions(this.out, item.extensions, path, given);
        return item.data;
      case "vendor":
        return item.api === this.profile.api ? item.value : NONE;
      case "image":
      case "audio":
      case "video":
      case "file":
        return this.media(item, path, input);
      default:
        // Parts of types that this version lacks.
        return NONE;
    }
  }

  private media(
    part: DecisionImagePart | DecisionMediaPart,
    path: string,
    input: boolean,
  ): unknown {
    if (this.profile.assets === "write")
      return part.type === "image" ? this.asset(part, path) : NONE;
    const questionMedia = this.profile.questionMedia;
    if (!input && questionMedia !== undefined && !questionMedia.includes(part.type)) return NONE;
    const codec = this.profile.media.find((entry) => entry.form === part.type);
    const written = codec?.write(part);
    if (codec === undefined || written === undefined) return NONE;
    if (part.type === "image" && part.detail !== undefined && !codec.details?.has(part.detail)) {
      settle(this.out, `${path}.detail`, part.detail, "drop", written, "field", (detail) => {
        const given = check(TextSchema, detail, `the fallback's replacement for ${path}.detail`);
        if (!codec.details?.has(given)) return false;
        mergeInto(written, codec.write({ ...part, detail: given }) ?? {});
        return true;
      });
    }
    this.out.extensions(part.extensions, path, written);
    return written;
  }

  /** An image for TypeSafe: an asset under a new key, which takes the image's place. */
  private asset(part: DecisionImagePart, path: string): unknown {
    const source = part.source;
    const format = source.type === "data" ? lookup(IMAGE_FORMATS, source.mediaType) : undefined;
    if (format === undefined || source.type !== "data") return NONE;
    const asset: Record<string, unknown> = {
      type: "image",
      format,
      data_base64: source.data.toBase64(),
    };
    if (part.detail !== undefined) settle(this.out, `${path}.detail`, part.detail, "drop", asset);
    this.out.extensions(part.extensions, path, asset);
    const key = `<image:${randomHex()}>`;
    define(this.assets, key, asset);
    return key;
  }

  /** Writes the questions as a map, with `q1`, `q2`, and so on for the ones without a name. */
  questions(questions: readonly (DecisionQuestion | VendorItem)[]): Record<string, unknown> {
    const map: Record<string, unknown> = {};
    for (const [index, question] of questions.entries()) {
      this.question(question, index, `questions[${index}]`, map);
    }
    return map;
  }

  private question(
    question: DecisionQuestion | VendorItem,
    index: number,
    path: string,
    map: Record<string, unknown>,
  ): void {
    const own =
      question.type === "vendor" && question.api === this.profile.api && isRecord(question.value)
        ? question.value
        : undefined;
    if (own !== undefined && Object.keys(own).every((key) => !Object.hasOwn(map, key))) {
      for (const key of Object.keys(own)) define(map, key, own[key]);
      return;
    }
    if (question.type !== "vendor") {
      const name = question.name ?? generatedName(index);
      // A name that repeats, a generated one included, would put two questions under one key.
      if (!Object.hasOwn(map, name)) {
        const written = this.knownQuestion(question, path);
        if (written !== NONE) {
          define(map, name, written);
          return;
        }
      }
    }
    const outcome = this.out.unmapped("item", path, question, "fail");
    if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${path} must be an object of questions`, {
          path,
        });
      }
      for (const key of Object.keys(outcome.raw)) define(map, key, outcome.raw[key]);
    } else if ("replace" in outcome) {
      const replacement = check(
        DecisionQuestionSchema,
        outcome.replace,
        `the fallback's replacement for ${path}`,
      );
      this.out.replacement(() => this.question(replacement, index, path, map));
    }
  }

  private knownQuestion(
    question: DecisionQuestion,
    path: string,
  ): Record<string, unknown> | typeof NONE {
    let written: Record<string, unknown>;
    // What the fallback gives for fields goes in last, so that no field replaces it.
    const given: Record<string, unknown> = {};
    if (question.type === "boolean") {
      written = { type: "noul" };
      this.instructions(question, path, written, given);
      const criteria: Record<string, unknown> = {};
      const { yes, no } = question;
      if (yes !== undefined) criteria.true = this.content(yes, `${path}.yes`, given);
      if (no !== undefined) criteria.false = this.content(no, `${path}.no`, given);
      if (Object.keys(criteria).length > 0) written.criteria = criteria;
    } else if (question.type === "choice") {
      written = { type: "choice" };
      this.instructions(question, path, written, given);
      written.criteria = this.choices(question, path, given);
    } else if (question.type === "score") {
      written = { type: "score" };
      this.instructions(question, path, written, given);
      written.criteria = this.levels(question, path, given);
    } else if (question.type === "box" && this.profile.box) {
      written = { type: "box" };
      this.instructions(question, path, written, given);
    } else {
      // Boxes where the API has none, and questions of types that this version lacks.
      return NONE;
    }
    mergeInto(written, given);
    this.out.extensions(question.extensions, path, written);
    return written;
  }

  private instructions(
    question: DecisionQuestion,
    path: string,
    written: Record<string, unknown>,
    given: Record<string, unknown>,
  ): void {
    const needed =
      this.profile.instructions === "all" ||
      (this.profile.instructions === "box" && question.type === "box") ||
      (this.profile.instructions === "boolean" &&
        question.type === "boolean" &&
        question.yes === undefined &&
        question.no === undefined);
    if (question.instructions === undefined && !needed) return;
    const at = `${path}.instructions`;
    const instructions = requiredValue(
      this.out,
      at,
      question.instructions,
      given,
      DecisionContentSchema,
      (content) => this.content(content, at, given),
    );
    put(written, ["instructions"], instructions);
  }

  private choices(
    question: DecisionChoiceQuestion,
    path: string,
    given: Record<string, unknown>,
  ): Record<string, unknown> {
    const criteria: Record<string, unknown> = {};
    for (const [index, option] of question.options.entries()) {
      this.option(option, `${path}.options[${index}]`, criteria, given);
    }
    return criteria;
  }

  private option(
    option: DecisionOption,
    path: string,
    criteria: Record<string, unknown>,
    given: Record<string, unknown>,
  ): void {
    // A boolean value is no key of a map, and a value that repeats would share one.
    if (typeof option.value === "string" && !Object.hasOwn(criteria, option.value)) {
      const description =
        option.description === undefined
          ? null
          : this.content(option.description, `${path}.description`, given);
      bareExtensions(this.out, option.extensions, path, given);
      define(criteria, option.value, description);
      return;
    }
    const outcome = this.out.unmapped("item", path, option, "fail");
    if ("raw" in outcome) {
      if (!isRecord(outcome.raw)) {
        throw invalid(`the fallback's raw value for ${path} must be an object of criteria`, {
          path,
        });
      }
      for (const key of Object.keys(outcome.raw)) define(criteria, key, outcome.raw[key]);
    } else if ("replace" in outcome) {
      const replacement = check(
        DecisionOptionSchema,
        outcome.replace,
        `the fallback's replacement for ${path}`,
      );
      this.out.replacement(() => this.option(replacement, path, criteria, given));
    }
  }

  private levels(
    question: DecisionScoreQuestion,
    path: string,
    given: Record<string, unknown>,
  ): unknown[] {
    const criteria: unknown[] = [];
    for (const [index, level] of question.levels.entries()) {
      const written = this.level(level, `${path}.levels[${index}]`, given);
      if (written !== undefined) criteria.push(written);
    }
    return criteria;
  }

  /** A level, which System One holds as one value: its label, or its description. */
  private level(level: DecisionLevel, path: string, given: Record<string, unknown>): unknown {
    if (level.label !== undefined && level.description === undefined) {
      bareExtensions(this.out, level.extensions, path, given);
      return level.label;
    }
    if (level.description !== undefined && level.label === undefined) {
      const written = this.content(level.description, `${path}.description`, given);
      bareExtensions(this.out, level.extensions, path, given);
      return written;
    }
    return settleItem(this.out, path, level, "fail", DecisionLevelSchema, (replacement) =>
      this.level(replacement, path, given),
    );
  }
}

/** Reports whether a request of TypeSafe's holds an image or a box question. */
function holdsImages(body: Record<string, unknown>): boolean {
  const { assets, questions } = body;
  if (isRecord(assets) && Object.keys(assets).length > 0) return true;
  return (
    isRecord(questions) && Object.values(questions).some((q) => isRecord(q) && q.type === "box")
  );
}

function writeRequest(
  profile: Profile,
  request: DecisionRequest,
  out: DecisionOutput,
): AiHttpRequest {
  const api = profile.api;
  const writer = new Writer(profile, out);
  const body: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the body last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  const model = settled(out, "model", request.model, given, TextSchema);
  put(body, ["model"], model);
  const state = requiredValue(
    out,
    "input",
    request.input,
    given,
    DecisionContentSchema,
    (content) => writer.content(content, "input", given, true),
  );
  put(body, ["state"], state);
  body.questions = writer.questions(request.questions);
  if (request.userId !== undefined) {
    if (profile.openrouter) body.user = request.userId;
    else settle(out, "userId", request.userId, "drop", given);
  }
  if (Object.keys(writer.assets).length > 0) body.assets = writer.assets;
  if (api === CLEF) {
    for (const [key] of CLEF_LISTS) if (writer.lists[key].length > 0) body[key] = writer.lists[key];
  }
  mergeInto(body, given);
  // TypeSafe's headers go back as headers, not into the body.
  const headers: Record<string, string> = {};
  let extensions = request.extensions;
  const own = extensions?.[api];
  if (api === TYPESAFE && own !== undefined && Object.hasOwn(own, "headers")) {
    const fields = own.headers;
    if (!isRecord(fields) || Object.values(fields).some((value) => typeof value !== "string")) {
      throw invalid(`the extension field headers of ${api} is an object of strings`, {
        path: `extensions["${api}"].headers`,
      });
    }
    for (const name of Object.keys(fields)) headers[name.toLowerCase()] = fields[name] as string;
    extensions = { ...extensions, [api]: without(own, "headers") ?? {} };
  }
  out.extensions(extensions, "", body, { fail: FOREIGN_FAILS });
  if (api === TYPESAFE && holdsImages(body)) headers["typesafe-danger-zone-images"] ??= "true";
  const named = model ?? (typeof body.model === "string" ? body.model : undefined);
  const http: AiHttpRequest = { method: "POST", path: profile.path(named), body };
  if (Object.keys(headers).length > 0) http.headers = headers;
  return http;
}

// --- Reading answers --------------------------------------------------------------------------

const LEVEL = /^(0|[1-9]\d{0,8})$/;

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readAnswer(
  profile: Profile,
  key: string,
  value: unknown,
  path: string,
): DecisionAnswer | VendorItem {
  const api = profile.api;
  const whole = (): VendorItem => vendor(api, { [key]: keep(value, path) });
  if (!isRecord(value)) return whole();
  const fields = new Fields(value, path);
  let answer: DecisionAnswer;
  if (value.type === "noul") {
    const probability = fields.number("noul");
    if (probability === undefined) return whole();
    answer = { type: "boolean", name: key, probability };
  } else if (value.type === "choice") {
    const choice = fields.string("choice");
    if (choice === undefined) return whole();
    const choiceAnswer: DecisionChoiceAnswer = { type: "choice", name: key, choice };
    const map = fields.record("probabilities");
    if (map !== undefined && Object.values(map).every(isNumber)) {
      fields.take("probabilities");
      choiceAnswer.probabilities = Object.keys(map).map((option) => ({
        value: option,
        probability: map[option] as number,
      }));
    }
    answer = choiceAnswer;
  } else if (value.type === "score") {
    const score = fields.number("score");
    if (score === undefined) return whole();
    const scoreAnswer: DecisionScoreAnswer = { type: "score", name: key, score };
    const map = fields.record("probabilities");
    if (map !== undefined && Object.keys(map).every((k) => LEVEL.test(k) && isNumber(map[k]))) {
      fields.take("probabilities");
      const legend = fields.record("legend");
      scoreAnswer.probabilities = Object.keys(map).map((level): DecisionScoreProbability => {
        const entry: DecisionScoreProbability = {
          level: Number(level),
          probability: map[level] as number,
        };
        // An entry of the legend that isn't a string stays in the answer's extensions.
        const label =
          legend !== undefined && Object.hasOwn(legend, level) ? legend[level] : undefined;
        if (typeof label === "string") {
          entry.label = label;
          fields.take("legend", level);
        }
        return entry;
      });
    }
    answer = scoreAnswer;
  } else if (value.type === "box" && profile.box) {
    const top = fields.number("box", "top");
    const bottom = fields.number("box", "bottom");
    const left = fields.number("box", "left");
    const right = fields.number("box", "right");
    if (top === undefined || bottom === undefined || left === undefined || right === undefined) {
      return whole();
    }
    answer = { type: "box", name: key, box: { top, bottom, left, right } };
  } else if (value.type === "refusal" && profile.refusal) {
    answer = { type: "refusal", name: key };
  } else {
    return whole();
  }
  fields.take("type");
  extend(answer, api, fields.rest());
  return answer;
}

function readUsage(profile: Profile, value: Record<string, unknown>, path: string): DecisionUsage {
  const fields = new Fields(value, path);
  const usage: DecisionUsage = {};
  const input = fields.number("input_tokens");
  if (input !== undefined) usage.inputTokens = input;
  const output = fields.number("output_tokens");
  if (output !== undefined) usage.outputTokens = output;
  const cached = profile.openrouter
    ? fields.number("input_tokens_details", "cached_tokens")
    : undefined;
  if (cached !== undefined) usage.cacheReadTokens = cached;
  extend(usage, profile.api, fields.rest());
  return usage;
}

function readResponse(profile: Profile, body: unknown): DecisionResponse {
  const api = profile.api;
  const object = structure(body, "body");
  const fields = new Fields(object, "body");
  const at: string[] = [];
  if (api === CLEF) {
    if (object.success === false) {
      throw invalid(`an answer of ${api} with success: false is an error, which readError reads`, {
        path: "body.success",
      });
    }
    if (!isRecord(object.result)) {
      throw invalid(`an answer of ${api} holds its result in Cloudflare's envelope`, {
        path: "body.result",
      });
    }
    if (object.success === true) fields.take("success");
    for (const key of ["errors", "messages"]) {
      const list = object[key];
      if (Array.isArray(list) && list.length === 0) fields.take(key);
    }
    at.push("result");
  }
  const base = ["body", ...at].join(".");
  const map = fields.record(...at, "answers");
  if (map === undefined) {
    throw invalid(`an answer of ${api} has a map of answers`, { path: `${base}.answers` });
  }
  fields.take(...at, "answers");
  const response: DecisionResponse = { answers: [] };
  const model = fields.string(...at, "model");
  if (model !== undefined) response.model = model;
  response.answers = Object.keys(map).map((key) =>
    readAnswer(profile, key, map[key], `${base}.answers.${key}`),
  );
  const usage = fields.record(...at, "usage");
  if (usage !== undefined) {
    fields.take(...at, "usage");
    response.usage = readUsage(profile, usage, `${base}.usage`);
  }
  extend(response, api, fields.rest());
  return response;
}

// --- Writing answers --------------------------------------------------------------------------

class AnswerWriter {
  constructor(
    readonly profile: Profile,
    readonly out: DecisionOutput,
  ) {}

  /** Writes the answer of a slot into the map, under the name of its question or its own. */
  slot(slot: Slot, answers: Record<string, unknown>): void {
    const answer = slot.answer;
    const key = slot.name ?? generatedName(slot.index);
    if (answer === undefined) {
      this.standIn(slot, answers);
      return;
    }
    const own =
      answer.type === "vendor" && answer.api === this.profile.api && isRecord(answer.value)
        ? answer.value
        : undefined;
    if (own !== undefined && Object.keys(own).every((name) => !Object.hasOwn(answers, name))) {
      for (const name of Object.keys(own)) define(answers, name, own[name]);
      return;
    }
    // A name that repeats would put two answers under one key.
    if (answer.type !== "vendor" && !Object.hasOwn(answers, key)) {
      const written = this.known(answer, slot);
      if (written !== NONE) {
        define(answers, key, written);
        return;
      }
    }
    this.standIn(slot, answers);
  }

  /**
   * Writes what the fallback gives in the place of an answer without an equivalent, of one to none
   * of the questions, or of the missing answer to a question, each of which fails otherwise.
   */
  standIn(slot: Slot, answers: Record<string, unknown>): void {
    const kind = slot.answer === undefined ? "required" : "item";
    const outcome = this.out.unmapped(kind, slot.path, slot.answer, "fail");
    if ("raw" in outcome) {
      const key = slot.name ?? generatedName(slot.index);
      // The vendor's answer has no name of its own: under one that repeats, it would replace the
      // answer that is there.
      if (Object.hasOwn(answers, key)) this.out.fail(kind, slot.path);
      else define(answers, key, outcome.raw);
    } else if ("replace" in outcome) {
      const replacement = check(
        DecisionAnswerSchema,
        outcome.replace,
        `the fallback's replacement for ${slot.path}`,
      );
      this.out.replacement(() => this.slot(withAnswer(slot, replacement), answers));
    }
  }

  private known(answer: DecisionAnswer, slot: Slot): Record<string, unknown> | typeof NONE {
    const path = slot.path;
    let written: Record<string, unknown>;
    // What the fallback gives for fields goes in last, so that no field replaces it.
    const given: Record<string, unknown> = {};
    if (answer.type === "boolean") {
      written = { type: "noul", noul: answer.probability };
    } else if (answer.type === "choice") {
      // A boolean choice is no key of System One's maps.
      if (typeof answer.choice !== "string") return NONE;
      written = { type: "choice", choice: answer.choice };
      const options = this.choiceProbabilities(answer, path, written, given);
      const probabilities = options?.map((entry) => entry.probability);
      this.confidence(answer, path, written, given, probabilities);
    } else if (answer.type === "score") {
      written = { type: "score", score: answer.score };
      const levels = this.scoreProbabilities(answer, slot, written, given);
      // The formula holds for the levels 0 to n − 1, each once.
      this.confidence(answer, path, written, given, levels && byLevel(levels));
    } else if (answer.type === "box" && this.profile.box) {
      const { top, bottom, left, right } = answer.box;
      written = { type: "box", box: { top, bottom, left, right } };
      // TypeSafe's box confidence is its own value, or null.
      const own = answer.extensions?.[this.profile.api] ?? {};
      if (this.profile.api === TYPESAFE && !Object.hasOwn(own, "confidence")) {
        written.confidence = null;
      }
    } else if (answer.type === "refusal" && this.profile.refusal) {
      written = { type: "refusal" };
    } else {
      // Refusals and boxes where the API has none, and answers of types that this version lacks.
      return NONE;
    }
    mergeInto(written, given);
    this.out.extensions(answer.extensions, path, written);
    return written;
  }

  /**
   * Writes the probability of an option or a level into a map of them, or the one that the
   * fallback gives in its place, and returns the one that counts for the confidence.
   */
  private probability<T>(
    path: string,
    entry: T,
    map: Record<string, unknown>,
    schema: v.GenericSchema<T>,
    write: (entry: T) => boolean,
  ): T {
    if (write(entry)) return entry;
    let written = entry;
    settle(this.out, path, entry, "fail", map, "item", (given) => {
      written = check(schema, given, `the fallback's replacement for ${path}`);
      return write(written);
    });
    return written;
  }

  /** Writes the probabilities of a choice, and returns them for its confidence. */
  private choiceProbabilities(
    answer: DecisionChoiceAnswer,
    path: string,
    written: Record<string, unknown>,
    given: Record<string, unknown>,
  ): DecisionChoiceProbability[] | undefined {
    if (answer.probabilities === undefined && !this.profile.strict) return undefined;
    const at = `${path}.probabilities`;
    const schema = DecisionChoiceProbabilitiesSchema;
    return requiredValue(this.out, at, answer.probabilities, given, schema, (entries) => {
      const map: Record<string, unknown> = {};
      written.probabilities = map;
      return entries.map((entry, index) =>
        this.probability(`${at}[${index}]`, entry, map, DecisionChoiceProbabilitySchema, (one) => {
          // A boolean value is no key of a map, and a value that repeats would share one.
          if (typeof one.value !== "string" || Object.hasOwn(map, one.value)) return false;
          define(map, one.value, one.probability);
          return true;
        }),
      );
    });
  }

  /** Writes the probabilities of a score and their legend, and returns them for its confidence. */
  private scoreProbabilities(
    answer: DecisionScoreAnswer,
    slot: Slot,
    written: Record<string, unknown>,
    given: Record<string, unknown>,
  ): DecisionScoreProbability[] | undefined {
    if (answer.probabilities === undefined && !this.profile.strict) return undefined;
    const at = `${slot.path}.probabilities`;
    const schema = DecisionScoreProbabilitiesSchema;
    return requiredValue(this.out, at, answer.probabilities, given, schema, (entries) => {
      const map: Record<string, unknown> = {};
      const legend: Record<string, unknown> = {};
      const ownLegend = answer.extensions?.[this.profile.api]?.legend;
      const unlabeled: [key: string, path: string][] = [];
      const levels = entries.map((entry, index) =>
        this.probability(`${at}[${index}]`, entry, map, DecisionScoreProbabilitySchema, (one) => {
          const key = String(one.level);
          // A level that repeats would share a key.
          if (Object.hasOwn(map, key)) return false;
          define(map, key, one.probability);
          const label = one.label ?? levelLabel(slot.question, one.level);
          if (label !== undefined) define(legend, key, label);
          // A level whose entry of the legend isn't a string has it in the extensions.
          else if (this.profile.strict && !(isRecord(ownLegend) && Object.hasOwn(ownLegend, key))) {
            const path = `${at}[${index}].label`;
            // The fallback isn't asked about what its own replacement lacks.
            if (one === entry) unlabeled.push([key, path]);
            else this.out.fail("required", path);
          }
          return true;
        }),
      );
      for (const [key, path] of unlabeled) {
        put(legend, [key], settled(this.out, path, undefined, given, TextSchema));
      }
      if (this.profile.strict || Object.keys(legend).length > 0) written.legend = legend;
      written.probabilities = map;
      return levels;
    });
  }

  /**
   * `confidence`: the API's own value, which its extensions write; without one, the value of the
   * API's documented formula, or a required item where it documents none.
   */
  private confidence(
    answer: DecisionChoiceAnswer | DecisionScoreAnswer,
    path: string,
    written: Record<string, unknown>,
    given: Record<string, unknown>,
    probabilities: readonly number[] | undefined,
  ): void {
    const formula = this.profile.confidence;
    const own = answer.extensions?.[this.profile.api] ?? {};
    if (formula === "optional" || Object.hasOwn(own, "confidence")) return;
    const computes = formula !== "required" && probabilities !== undefined;
    const value = computes ? formula[answer.type](probabilities) : undefined;
    if (value === undefined) required(this.out, `${path}.confidence`, given);
    else written.confidence = value;
  }
}

function writeUsage(
  profile: Profile,
  usage: DecisionUsage,
  out: DecisionOutput,
): Record<string, unknown> {
  const written: Record<string, unknown> = {};
  // What the fallback gives for fields goes in last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  // TypeSafe's SDK types its counts as numbers or null: a null count stays in TypeSafe's
  // extensions, which write it back, and for another API it is missing.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#decision-apis
  const own = profile.api === TYPESAFE ? usage.extensions?.[TYPESAFE] : undefined;
  const count = (key: string, field: "inputTokens" | "outputTokens"): void => {
    const value = usage[field];
    if (value === undefined && own !== undefined && Object.hasOwn(own, key) && own[key] === null) {
      return;
    }
    put(written, [key], settled(out, `usage.${field}`, value, given, TokensSchema));
  };
  count("input_tokens", "inputTokens");
  count("output_tokens", "outputTokens");
  if (usage.totalTokens !== undefined) {
    settle(out, "usage.totalTokens", usage.totalTokens, "drop", given);
  }
  if (usage.cacheReadTokens !== undefined) {
    if (profile.openrouter) written.input_tokens_details = { cached_tokens: usage.cacheReadTokens };
    else settle(out, "usage.cacheReadTokens", usage.cacheReadTokens, "drop", given);
  }
  mergeInto(written, given);
  out.extensions(usage.extensions, "usage", written);
  return written;
}

function writeResponse(
  profile: Profile,
  response: DecisionResponse,
  out: DecisionOutput,
  questions: readonly (DecisionQuestion | VendorItem)[] | undefined,
): Record<string, unknown> {
  const writer = new AnswerWriter(profile, out);
  const result: Record<string, unknown> = {};
  // What the fallback gives for fields goes into the result last, so that no field replaces it.
  const given: Record<string, unknown> = {};
  put(result, ["model"], settled(out, "model", response.model, given, TextSchema));
  const answers: Record<string, unknown> = {};
  const { slots, others } = arrange(response.answers, questions);
  for (const slot of slots) writer.slot(slot, answers);
  for (const slot of others) writer.standIn(slot, answers);
  result.answers = answers;
  const usage = requiredValue(out, "usage", response.usage, given, DecisionUsageSchema, (counts) =>
    writeUsage(profile, counts, out),
  );
  put(result, ["usage"], usage);
  mergeInto(result, given);
  if (profile.api !== CLEF) {
    out.extensions(response.extensions, "", result);
    return result;
  }
  // Clef's answers come in Cloudflare's envelope, whose fields its extensions hold as they came.
  const envelope: Record<string, unknown> = { result, success: true, errors: [], messages: [] };
  out.extensions(response.extensions, "", envelope);
  return envelope;
}

// --- Errors -----------------------------------------------------------------------------------

const TYPESAFE_STATUS: Readonly<Record<AiErrorType, number>> = {
  invalid_request: 400,
  authentication: 401,
  billing: 402,
  permission: 403,
  not_found: 404,
  too_large: 413,
  rate_limit: 429,
  overloaded: 529,
  server: 500,
  timeout: 504,
  content_filter: 400,
};

/**
 * The types of the statuses that an API answers with, for its writer: a status that the API
 * doesn't answer with reads as no type, so that an error of another API's takes the API's own.
 */
function answersWith(
  statuses: readonly number[],
  read: (status: number) => AiErrorType | undefined = typeOfStatus,
): (status: number) => AiErrorType | undefined {
  return (status) => (statuses.includes(status) ? read(status) : undefined);
}

const TYPESAFE_ANSWERS = answersWith([400, 401, 403, 404, 413, 415, 422, 429, 500, 529]);

/** One issue of FastAPI's list of validation errors, as text. */
function issueText(value: unknown): string {
  if (!isRecord(value) || typeof value.msg !== "string") return "";
  const at = Array.isArray(value.loc)
    ? value.loc.filter((part) => typeof part === "string" || typeof part === "number").join(".")
    : "";
  return at === "" ? value.msg : `${at}: ${value.msg}`;
}

/** Reads System One's `{ detail }`: a string, an object, or FastAPI's list of issues. */
function readTypeSafeError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const detail = fields.get("detail");
  if (typeof detail === "string") {
    fields.take("detail");
    error.message = detail;
  } else if (Array.isArray(detail)) {
    // The list stays as it came; the message sums it up.
    error.message = detail
      .map(issueText)
      .filter((text) => text !== "")
      .join("; ");
  } else if (isRecord(detail)) {
    // The object stays as it came; its message and error_type, where it has them, map.
    if (typeof detail.message === "string") error.message = detail.message;
    if (typeof detail.error_type === "string") error.code = detail.error_type;
  }
  const type = typeOfStatus(status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, TYPESAFE, fields.rest());
  return error;
}

function writeTypeSafeError(error: AiError): { status: number; body: Record<string, unknown> } {
  const body: Record<string, unknown> = { detail: error.message };
  const own = error.extensions?.[TYPESAFE];
  if (own !== undefined) mergeInto(body, own);
  return { status: errorStatus(error, TYPESAFE_STATUS, TYPESAFE_ANSWERS), body };
}

const OPENROUTER_STATUS: Readonly<Record<AiErrorType, number>> = {
  ...TYPESAFE_STATUS,
  overloaded: 503,
  timeout: 524,
};

function openRouterType(status: number | undefined): AiErrorType | undefined {
  return status === 524 ? "timeout" : typeOfStatus(status);
}

const OPENROUTER_ANSWERS = answersWith(
  [400, 401, 402, 403, 404, 413, 429, 500, 502, 503, 524, 529],
  openRouterType,
);

/** Reads OpenRouter's `{ error: { code, message, metadata? } }`, whose code is the status. */
function readOpenRouterError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const message = fields.string("error", "message");
  if (message !== undefined) error.message = message;
  const code = fields.get("error", "code");
  const own = status ?? (Number.isSafeInteger(code) ? (code as number) : undefined);
  // The code that is the status goes back as the status; another code stays.
  if (code === own && own !== undefined) fields.take("error", "code");
  const type = openRouterType(own);
  if (type !== undefined) error.type = type;
  if (own !== undefined) error.status = own;
  extend(error, OPENROUTER, fields.rest());
  return error;
}

function writeOpenRouterError(error: AiError): { status: number; body: Record<string, unknown> } {
  const status = errorStatus(error, OPENROUTER_STATUS, OPENROUTER_ANSWERS);
  const body: Record<string, unknown> = { error: { code: status, message: error.message } };
  const own = error.extensions?.[OPENROUTER];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}

/** The type that Perplexity names each type of the form, and the status it gives it. */
const PERPLEXITY_ERRORS: Readonly<Record<AiErrorType, readonly [string, number]>> = {
  invalid_request: ["invalid_request_error", 400],
  authentication: ["invalid_api_key", 401],
  billing: ["insufficient_quota", 402],
  permission: ["permission_error", 403],
  not_found: ["not_found_error", 404],
  too_large: ["invalid_request_error", 413],
  rate_limit: ["too_many_requests", 429],
  overloaded: ["service_unavailable", 503],
  server: ["server_error", 500],
  timeout: ["timeout_error", 504],
  content_filter: ["invalid_request_error", 400],
};
const PERPLEXITY_STATUS = Object.fromEntries(
  Object.entries(PERPLEXITY_ERRORS).map(([type, [, status]]) => [type, status]),
) as Record<AiErrorType, number>;
const PERPLEXITY_ANSWERS = answersWith([400, 401, 404, 405, 413, 429, 500, 502, 503, 504]);
/** The types of Perplexity's that its documentation names. */
const PERPLEXITY_TYPES: Readonly<Record<string, AiErrorType>> = {
  invalid_request_error: "invalid_request",
  invalid_request: "invalid_request",
  invalid_api_key: "authentication",
  too_many_requests: "rate_limit",
};

/** Reads Perplexity's `{ error: { message, type, code?, param? } }`. */
function readPerplexityError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const fields = new Fields(isRecord(body) ? body : {}, "body");
  const message = fields.string("error", "message");
  if (message !== undefined) error.message = message;
  const named = fields.get("error", "type");
  const type = typeOfStatus(status) ?? lookup(PERPLEXITY_TYPES, named);
  if (type !== undefined) {
    error.type = type;
    // A type of Perplexity's other than the one the writer gives the form's type stays.
    if (PERPLEXITY_ERRORS[type][0] === named) fields.take("error", "type");
  }
  // A code that isn't a string, and null codes and parameters, stay as they came.
  const code = fields.string("error", "code");
  if (code !== undefined) error.code = code;
  const param = fields.string("error", "param");
  if (param !== undefined) error.param = param;
  if (status !== undefined) error.status = status;
  extend(error, PERPLEXITY, fields.rest());
  return error;
}

function writePerplexityError(error: AiError): { status: number; body: Record<string, unknown> } {
  const known = error.type === undefined ? undefined : PERPLEXITY_ERRORS[error.type];
  const inner: Record<string, unknown> = {
    message: error.message,
    type: known?.[0] ?? "server_error",
  };
  if (error.code !== undefined) inner.code = error.code;
  if (error.param !== undefined) inner.param = error.param;
  const body: Record<string, unknown> = { error: inner };
  const own = error.extensions?.[PERPLEXITY];
  if (own !== undefined) mergeInto(body, own);
  return { status: errorStatus(error, PERPLEXITY_STATUS, PERPLEXITY_ANSWERS), body };
}

const CLOUDFLARE_STATUS: Readonly<Record<AiErrorType, number>> = {
  ...TYPESAFE_STATUS,
  overloaded: 503,
  timeout: 408,
};

const CLOUDFLARE_ANSWERS = answersWith([400, 401, 403, 404, 408, 410, 413, 429, 500, 502, 503]);

/** Reads Cloudflare's `{ errors: [{ message, code? }], success: false, result: {} }`. */
function readCloudflareError(body: unknown, status?: number): AiError {
  const error: AiError = { message: typeof body === "string" ? body : "" };
  const object = isRecord(body) ? body : {};
  const fields = new Fields(object, "body");
  const errors = fields.list("errors");
  const first = errors?.length === 1 ? errors[0] : undefined;
  if (isRecord(first)) {
    fields.take("errors");
    const inner = new Fields(first, "body.errors[0]");
    const message = inner.string("message");
    if (message !== undefined) error.message = message;
    // Cloudflare's codes are numbers; the form's are text.
    const code = inner.integer("code");
    if (code !== undefined) error.code = String(code);
    const rest = inner.rest();
    if (rest !== undefined) extend(error, CLEF, { errors: [rest] });
  } else if (errors !== undefined) {
    // Several errors, or none, stay as they came; the message sums them up.
    error.message = errors
      .map((item) => (isRecord(item) && typeof item.message === "string" ? item.message : ""))
      .filter((text) => text !== "")
      .join("; ");
  }
  if (object.success === false) fields.take("success");
  if (isRecord(object.result) && Object.keys(object.result).length === 0) fields.take("result");
  const type = typeOfStatus(status);
  if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, CLEF, fields.rest());
  return error;
}

function writeCloudflareError(error: AiError): { status: number; body: Record<string, unknown> } {
  const item: Record<string, unknown> = { message: error.message };
  if (error.code !== undefined && /^\d{1,15}$/.test(error.code)) item.code = Number(error.code);
  const body: Record<string, unknown> = { errors: [item], success: false, result: {} };
  const own = error.extensions?.[CLEF];
  if (own !== undefined) {
    const errors = own.errors;
    // The fields of the one error that the reader mapped merge into it; another list replaces it.
    if (Array.isArray(errors) && errors.length === 1 && isRecord(errors[0])) {
      mergeInto(item, errors[0]);
      mergeInto(body, without(own, "errors") ?? {});
    } else {
      mergeInto(body, own);
    }
  }
  return { status: errorStatus(error, CLOUDFLARE_STATUS, CLOUDFLARE_ANSWERS), body };
}

// --- Modules ----------------------------------------------------------------------------------

/**
 * The version prefix of each API of the family; Clef has none, since its base holds the version
 * before an account.
 *
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
 */
const PREFIXES: Readonly<Record<SystemOneApi, string | undefined>> = {
  [TYPESAFE]: "/v1",
  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#openrouters-decisions-api
  [OPENROUTER]: "/v1",
  [PERPLEXITY]: "/v1",
  [CLEF]: undefined,
};

function moduleOf(
  api: SystemOneApi,
  errors: Pick<DecisionModule, "readError" | "writeError">,
): DecisionModule {
  const profile = PROFILES[api];
  const prefix = PREFIXES[api];
  return {
    ...(prefix === undefined ? {} : { prefix }),
    readRequest: (http) => readRequest(profile, http),
    writeRequest: (request, out) => writeRequest(profile, request, out),
    readResponse: (body) => readResponse(profile, body),
    writeResponse: (response, out, questions) => writeResponse(profile, response, out, questions),
    ...errors,
  };
}

/** The module of `typesafe.systemone`. */
export const typesafeSystemOne: DecisionModule = moduleOf(TYPESAFE, {
  readError: readTypeSafeError,
  writeError: writeTypeSafeError,
});

/** The module of `openrouter.decisions`. */
export const openrouterDecisions: DecisionModule = moduleOf(OPENROUTER, {
  readError: readOpenRouterError,
  writeError: writeOpenRouterError,
});

/** The module of `perplexity.decisions`. */
export const perplexityDecisions: DecisionModule = moduleOf(PERPLEXITY, {
  readError: readPerplexityError,
  writeError: writePerplexityError,
});

/** The module of `cloudflare.clef`. */
export const cloudflareClef: DecisionModule = moduleOf(CLEF, {
  readError: readCloudflareError,
  writeError: writeCloudflareError,
});
