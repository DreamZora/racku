/**
 * Tests of what the answers of a fallback do in the writers of the generation and decision APIs of
 * racku/ai. Each writer gets forms of which its API lacks something, and every answer for each
 * thing that it asks about: a replacement is written as the form that holds it from the start is,
 * and fails without an equivalent; vendor fields land in the output, where nothing that the writer
 * writes takes their place; nothing is asked about twice, and nothing is lost without a word.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 * @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
 * @doc docs/reference/ai.md#decisions-what-fails-without-a-fallback
 * @doc docs/reference/ai.md#answers-and-questions
 */
import { afterAll, beforeAll, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import {
  type FallbackAnswer,
  type Unmapped,
  writeDecisionRequest,
  writeDecisionResponse,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";

type Json = Record<string, unknown>;
type Kind = "request" | "get" | "start" | "questions" | "answers";

// --- Forms --------------------------------------------------------------------------------------

const url = (name: string) => ({ type: "url", url: `https://media.example.com/${name}` });
const bytes = (mediaType: string) => ({ type: "data", data: new Uint8Array([1, 2]), mediaType });
const PNG = bytes("image/png");
const input = (type: string, role: string, media: object) => ({ type, role, media });
/** An item of a vendor's own, here of another API, which no API has an equivalent of. */
const own = (api: string, value: unknown = { mine: "OWN" }) => ({ type: "vendor", api, value });
const other = own("other");
const note = { other: { note: 1 } };
const noted = (...items: object[]) => items.map((item) => ({ ...item, extensions: note }));

/** A request of which every API lacks something. */
const REQUEST: Json = {
  ...{ output: "sound", prompt: "A fox", negativePrompt: "rain", operation: "extend", count: 2 },
  inputs: [other, { ...input("image", "reference", PNG), extensions: note }],
  ...{ width: 1024, height: 768, aspectRatio: "auto", resolution: "1k", duration: 2.5, seed: 7 },
  ...{ quality: "high", format: "image/tiff", background: "transparent", audio: false },
  ...{ watermark: true, enhancePrompt: false, userId: "user-1", extensions: note },
  callbackUrl: "https://app.example.com/hook",
};
const REFERENCE = input("image", "reference", PNG);
const FRAME = input("image", "first_frame", PNG);
const LAST = input("image", "last_frame", PNG);
const CLIP = url("a.mp4");
const SOURCE = input("video", "source", CLIP);
const MASK = { ...input("image", "mask", PNG), maskMode: "white", extensions: note };
const ALPHA = { ...input("image", "mask", PNG), maskMode: "alpha" };
const [MOVIE, STILL] = [
  { type: "video", media: CLIP },
  { type: "image", media: url("a.png") },
];
const SHOT = { type: "image", media: PNG };
/** Inputs that leave places to each other, or take them. */
const INPUTS = [
  [other, MASK, ALPHA, FRAME, LAST],
  [other, { ...SOURCE, extensions: note }, { type: "later" }],
  [other, ...Array(10).fill(REFERENCE), other],
];

const DETAILS = {
  ...{ width: 640, height: 480, duration: 5, seed: 7, revisedPrompt: "A red fox" },
  extensions: note,
};
/** A task of which every API lacks something. */
const TASK = {
  ...{ id: "task-1", model: "model-1", progress: 0.5, createdAt: 1_800_000_000 },
  outputs: [
    other,
    { type: "text", text: "A fox" },
    ...[CLIP, CLIP, bytes("video/mp4")].map((media) => ({ type: "video", media, ...DETAILS })),
    ...[url("a.png"), PNG].map((media) => ({ type: "image", media, ...DETAILS })),
    { type: "image", media: PNG, width: 320 },
  ],
  error: { message: "No", type: "too_large", code: "no", param: "prompt", status: 400 },
  updatedAt: 1_800_000_060,
  usage: { inputTokens: 1, outputTokens: 2, totalTokens: 4, extensions: note },
  extensions: note,
};
/** Tasks of an API, one that expired, and ones whose error's code says no type, or another one. */
function tasksOf(api: string): Json[] {
  const task = { ...TASK, outputs: [...TASK.outputs, own(api), own(api, "OWN")] };
  const codes = [{}, { code: "INTERNAL", param: "prompt", status: 400 }];
  const types = [{}, { type: "too_large" }, { type: "content_filter" }, { type: "not_found" }];
  const errors = types.flatMap((type) => codes.map((code) => ({ ...type, ...code })));
  return [
    ...["succeeded", "failed", "later"].map((status) => ({ ...task, status })),
    ...[...errors, { type: "timeout", code: "expired" }].map((error) => {
      return { ...task, status: "failed", error: { message: "No", ...error, extensions: note } };
    }),
  ];
}

const IMAGE = { type: "image", source: PNG, detail: "original", extensions: note };
const MIXED = [other, { type: "text", text: "a", extensions: note }];
/** Parts of content of which every API lacks some. */
const PARTS = [
  { type: "image", source: url("c.png") },
  { type: "image", source: bytes("image/gif") },
  { type: "audio", source: bytes("audio/wav") },
  { type: "video", source: url("c.mp4") },
  { type: "json", data: 1, extensions: note },
];
const text = { instructions: MIXED, extensions: note };
/** A request for decisions of which every API lacks something. */
const QUESTIONS: Json = {
  model: "model-1",
  input: [...MIXED, IMAGE, ...PARTS],
  questions: [
    { type: "boolean", name: "a", ...text, yes: MIXED, no: [other] },
    {
      ...{ type: "choice", name: "b", instructions: "Which?" },
      options: noted({ value: true, description: MIXED }, { value: "x", description: MIXED }),
    },
    {
      ...{ type: "score", name: "c", instructions: [IMAGE] },
      levels: noted({ label: "low", description: MIXED }, { description: MIXED }, { label: "top" }),
    },
    { type: "box", name: "a", ...text },
    other,
  ],
  userId: "user-1",
  extensions: note,
};

const choices = (...values: unknown[]) => values.map((value) => ({ value, probability: 0.5 }));
const levels = (...entries: object[]) => entries.map((entry) => ({ ...entry, probability: 0.5 }));
/** Answers of which every API lacks something. */
const ANSWERS: Json = {
  model: "model-1",
  answers: [
    { type: "boolean", name: "a", probability: 0.75, extensions: note },
    { type: "choice", name: "b", choice: "x", probabilities: choices(true, "x"), extensions: note },
    {
      ...{ type: "score", name: "c", score: 0.5, extensions: note },
      probabilities: levels({ level: 0 }, { level: 1, label: "high" }, { level: 1, label: "top" }),
    },
    { type: "choice", name: "d", choice: true, probabilities: [] },
    { type: "box", name: "e", box: { top: 0, bottom: 1, left: 0, right: 1 } },
    { type: "refusal", name: "f" },
    other,
  ],
  usage: { inputTokens: 1, outputTokens: 2, totalTokens: 4, cacheReadTokens: 1, extensions: note },
  extensions: note,
};

// --- What each API requires ---------------------------------------------------------------------

/**
 * The generation APIs: what they make, models, what a poll and a start require, what the requests
 * above say that the API does anyway, so that it needs no field, and what a request requires.
 */
const GENERATION: Record<string, string[]> = {
  "openai.images": ["image", "gpt-image-2", "status", "status", "inputs[2].maskMode"],
  "google.images": ["image", "gemini-3-pro-image", "status", "status", "aspectRatio"],
  "stability.images": [
    ...["image", "core ultra sd3.5-large edit/inpaint", "status id", "status id"],
    "inputs[1].maskMode",
  ],
  "bfl.flux": [
    ...["image", "flux-2-pro flux-3.1-image flux-3-image flux-3-video flux-tools/video-edit-v1"],
    ...["id status", 'id extensions["bfl.flux"].polling_url', "inputs[1].maskMode operation"],
  ],
  "xai.images": ["image", "grok-imagine-image-2.0", "id status", "id status"],
  "ark.images": ["image", "dola-seedream-5-5-261028", "status", "status"],
  "google.veo": ["video", "veo-3.1-generate-001", "id status", "id status"],
  "runway.videos": ["video", "gen4.5 aleph2", "id status", "id"],
  "kling.videos": ["video", "kling-4.0 kling-2.6", "id status", "id status", "operation"],
  "minimax.videos": [
    ...["video", "MiniMax-H3", "id status", "id", ""],
    "model prompt resolution duration aspectRatio",
  ],
  "luma.generations": [
    ...["video", "ray-3.2", "id status", "id status", "aspectRatio operation", "model prompt"],
  ],
  "ark.videos": ["video", "dreamina-seedance-2-5-260628", "id status", "id status"],
  "alibaba.videos": ["video", "wan3.0-video", "id status", "id status", "operation"],
  "xai.videos": ["video", "grok-imagine-video-1.5", "status", "id status", "operation"],
};
/** What the answers below need that lack their probabilities, or the labels of them. */
const SCORED = [
  "model answers[0].probabilities answers[0].confidence answers[1].probabilities[0].label",
  "answers[2].probabilities answers[2].confidence usage",
].join(" ");
/** An API that documents no formula for its confidence requires it with the probabilities too. */
const RATED = SCORED.replace("label", "label answers[1].confidence");
/** The decision APIs, and what a request without any and its answers require. */
const DECISION: Record<string, [request: string, answers: string]> = {
  "openai.decisions": [
    "model input questions[0].instructions questions[1].instructions questions[1].levels[0].label",
    RATED,
  ],
  "typesafe.systemone": ["model input", SCORED],
  "openrouter.decisions": ["model input questions[2].instructions", "model usage"],
  "perplexity.decisions": ["model input questions[0].instructions", SCORED],
  "cloudflare.clef": ["model input questions[0].instructions questions[1].instructions", RATED],
};
/** Fields that an API requires and the form has no place for, so that only raw ones answer them. */
const PLACELESS = /^(images|strength)$|\.confidence$|\.polling_url$/;

/** A request that every API can write but for its inputs, some of which name what they give. */
const requestOf =
  (output: string) =>
  (...inputs: object[]): Json => ({ output, model: "m", prompt: "A fox", inputs });
const [images, videos] = [requestOf("image"), requestOf("video")];
const UNTYPED = input("video", "source", url("a"));
const [SCORE, LEVEL] = [{ type: "score", score: 0 }, levels({ level: 0 })];
const UNRATED = [{ type: "choice", choice: "x" }, { ...SCORE, probabilities: LEVEL }, SCORE];
const LOW = { type: "score", levels: [{ description: "Low" }] };
const COMPLETE = { model: "m", answers: [], usage: { inputTokens: 1, outputTokens: 2 } };

/** Requests of which an API lacks something, without a model, and with each of some models. */
function requestsOf(api: string, [output, models = ""]: string[]): Json[] {
  const request = { ...REQUEST, extensions: { ...note, [api]: { own: "OWN" } } };
  const edit = { ...request, output, operation: "edit", audio: true, inputs: [other] };
  return [undefined, ...models.split(" ")].flatMap((model) => {
    const inputs = model === undefined ? [[other, own(api, { mine: CLIP.url })]] : INPUTS;
    const forms = [request, edit, ...inputs.map((list) => ({ ...edit, inputs: list }))];
    return forms.map((form) => (model === undefined ? form : { ...form, model }));
  });
}

/** Forms of which an API lacks something, or that lack what it requires, apart by spaces. */
type Row = [api: string, kind: Kind, forms: Json[], required?: string];
const FORMS: Row[] = [
  ["openai.images", "request", [images(input("image", "mask", url("a")))], "images"],
  ["stability.images", "request", [{ ...images(REFERENCE), model: "ultra" }], "strength"],
  ["stability.images", "get", [{ status: "succeeded" }], "outputs"],
  ["ark.images", "get", [{ status: "failed" }], "error"],
  // Luma needs the type of a source, which this URL doesn't say, and makes images too.
  ["luma.generations", "request", [videos(UNTYPED)], "inputs[0].media.mediaType"],
  ["luma.generations", "request", requestsOf("luma.generations", ["image", "uni-1"])],
  ...Object.entries(GENERATION).flatMap(([api, about]): Row[] => [
    [api, "request", [{ output: about[0] }], about[5] ?? "model"],
    [api, "get", [{}], about[2]],
    [api, "start", [{}], about[3]],
    [api, "request", requestsOf(api, about)],
    [api, "get", tasksOf(api)],
    [api, "start", tasksOf(api)],
  ]),
  ...Object.entries(DECISION).flatMap(([api, [request, answers]]): Row[] => [
    [api, "questions", [{ questions: [{ type: "boolean" }, LOW, { type: "box" }] }], request],
    [api, "answers", [{ answers: UNRATED }], answers],
    [api, "answers", [{ ...COMPLETE, usage: {} }], "usage.inputTokens usage.outputTokens"],
    [api, "answers", [{ ...COMPLETE, questions: [{ type: "boolean" }] }], "answers[0]"],
    [api, "questions", [QUESTIONS]],
    [api, "answers", [ANSWERS]],
  ]),
];

// --- What a fallback could give -----------------------------------------------------------------

const TEXTS = ["text", [{ type: "text", text: "b" }], [IMAGE], [], 5];
const DATA = { type: "json", data: [{}] };
const ITEMS = [...PARTS, { type: "text", text: "b" }, DATA, { type: "text" }];
const ROLES = ["reference", "first_frame", "last_frame", "source", "mask", "style"];
/**
 * Values for a field or an item, by the last name of its path: ones that some of the APIs have an
 * equivalent of, and as the last one of each a value that doesn't fit the form.
 */
const VALUES: Record<string, unknown[]> = {
  ...{ output: ["image", "video", 5], model: ["other", 5], prompt: ["Another fox", 5] },
  ...{ count: [1, "2"], background: ["opaque", 5], watermark: [false, "on"], audio: [true, "on"] },
  ...{ operation: ["edit", "extend", "copy", 5], aspectRatio: ["1:1", "auto", 5], seed: [1, "1"] },
  ...{ resolution: ["720p", 5], duration: [5, "5"], mediaType: ["video/mp4", 5] },
  format: ["image/jpeg", "image/webp", "video/mp4", 5],
  "inputs[]": [
    ...ROLES.flatMap((role) => [input("image", role, url("a")), { ...MASK, role, extensions: {} }]),
    ...[ALPHA, SOURCE, input("video", "reference", url("a")), input("audio", "reference", CLIP)],
    { type: "image" },
  ],
  ...{ id: ["task-2", 5], status: ["queued", "running", "succeeded", "failed", "cancelled", 5] },
  outputs: [[{ type: "image", media: PNG }], [{ type: "text", text: "a" }], 5],
  "outputs[]": [
    ...["image", "video", "audio"].map((type) => ({ type, media: url("b") })),
    ...[{ type: "image", media: PNG }, { type: "text", text: "In the snow" }, { type: "image" }],
  ],
  ...{ error: [{ message: "Broken" }, "Broken"], type: ["server", "content_filter", 5] },
  ...{ input: TEXTS, instructions: TEXTS, yes: TEXTS, no: TEXTS, description: TEXTS },
  ...{ "input[]": ITEMS, "instructions[]": ITEMS, "yes[]": ITEMS, "no[]": ITEMS },
  ...{ "description[]": ITEMS, detail: ["low", 5], label: ["z", 5] },
  "questions[]": [
    ...["boolean", "box"].map((type) => ({ type, name: "z", instructions: "Really?" })),
    ...[{ type: "boolean", name: "z" }, { type: "choice" }],
  ],
  "options[]": [{ value: "z" }, { value: "z", description: "text" }, { value: 5 }],
  "levels[]": [{ label: "z" }, { description: MIXED.slice(1) }, { label: 5 }],
  usage: [{ inputTokens: 3, outputTokens: 4 }, { inputTokens: 3 }, 5],
  ...{ inputTokens: [3, "3"], outputTokens: [4, "4"] },
  "answers[]": [
    { type: "boolean", name: "z", probability: 0.5 },
    { type: "choice", name: "z", choice: "x", probabilities: choices("x") },
    { type: "boolean" },
  ],
  probabilities: [choices("x", "z"), levels({ level: 0, label: "z" }), 5],
  "probabilities[]": [choices("z")[0], ...levels({ level: 2, label: "z" }, { level: 3 }), {}],
};

function valuesOf(api: string, { path, value }: Unmapped): unknown[] {
  const models = path === "model" ? (GENERATION[api]?.[1]?.split(" ") ?? []) : [];
  const known = VALUES[path.replace(/\[\d+\]/g, "[]").replace(/.*\./, "")] ?? ["x"];
  // The item itself has no equivalent in its own place either.
  return [...models, ...known, ...(value === undefined ? [] : [value])];
}

// --- Writing ------------------------------------------------------------------------------------

/** What a write gives, or the code and the paths of its failure, and what it asks about. */
type Result = { output?: Json; failure: string[]; asked: Unmapped[] };

/** The random bytes of a write count from 1, so that writes of the same form are the same. */
let made = 0;
beforeAll(() => {
  setSystemTime(new Date("2026-12-01T00:00:00Z"));
  spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000000");
  const fill = (array: unknown) => (array as Uint8Array).fill(++made);
  spyOn(crypto, "getRandomValues").mockImplementation(fill as typeof crypto.getRandomValues);
});
afterAll(() => {
  setSystemTime();
  mock.restore();
});

/** Writes a form with a fallback that gives `answer` for the item at `path`, and drops others. */
function run(api: string, kind: Kind, form: Json, path = "", answer?: FallbackAnswer): Result {
  const asked: Unmapped[] = [];
  const fallback = (item: Unmapped): FallbackAnswer => {
    asked.push(item);
    if (item.path === path) return answer;
    // OpenAI's answers have the places of their questions, so that none can be left out.
    return api === "openai.decisions" && /^answers\[\d+\]$/.test(item.path) ? { raw: {} } : "drop";
  };
  made = 0;
  // The forms are plain objects here; the writers check them.
  const [name, copy] = [api as never, structuredClone(form)];
  const write = (): object => {
    if (kind === "request") return writeGenerationRequest(name, copy as never, { fallback });
    if (kind === "questions") return writeDecisionRequest(name, copy as never, { fallback });
    if (kind !== "answers")
      return writeGenerationTask(name, copy as never, { fallback, answer: kind });
    // The questions of the answers are an option of their write.
    const { questions, ...answers } = copy;
    const options = questions === undefined ? { fallback } : { fallback, questions };
    return writeDecisionResponse(name, answers as never, options as never);
  };
  try {
    const output = write() as Json;
    expect(copy, "the form after its write").toEqual(form);
    if (!Array.isArray(output.multipart)) return { output, failure: [], asked };
    const parts = output.multipart.map((part) => [part.name, part.value ?? JSON.stringify(part)]);
    return { output: { ...output, multipart: Object.fromEntries(parts) }, failure: [], asked };
  } catch (error) {
    if (!(error instanceof RackError)) throw error;
    const { items = [] } = (error.data ?? {}) as { items?: { path: string }[] };
    return { failure: [error.code, ...items.map((item) => item.path)], asked };
  }
}

/** A copy of a form with another value at a path, or without one for `undefined`. */
function place(form: Json, path: string, value?: unknown): Json {
  const keys = [...path.matchAll(/\["([^"]+)"\]|([^.[\]]+)/g)].map((key) => key[1] ?? key[2] ?? "");
  const change = (node: unknown, [key = "", ...rest]: string[]): unknown => {
    const copy = (Array.isArray(node) ? [...node] : { ...(node as Json) }) as Json;
    if (rest.length > 0) copy[key] = change(copy[key], rest);
    else if (value === undefined) delete copy[key];
    else copy[key] = value;
    return copy;
  };
  return change(form, keys) as Json;
}

/** The paths of a form's fields, those of its extensions included, at any depth. */
function fieldsOf(node: unknown, path = ""): string[] {
  if (typeof node !== "object" || node === null || node instanceof Uint8Array) return [];
  if (Array.isArray(node))
    return node.flatMap((item, index) => fieldsOf(item, `${path}[${index}]`));
  return Object.entries(node).flatMap(([key, value]) => {
    const at = key.includes(".") ? `${path}["${key}"]` : `${path}${path && "."}${key}`;
    return [at, ...fieldsOf(value, at)];
  });
}

/** How many images, videos, sounds, and own items a write gave, and how many it asked about. */
const amountOf = ({ output, asked }: Result): number => {
  const given = JSON.stringify(output).match(/AQI=|media\.example\.com|"0":1,"1":2|"OWN"/g) ?? [];
  return given.length + asked.filter((item) => item.kind === "item").length;
};

/** Whether a value holds `"RAW"`. */
const holdsRaw = (value: unknown) => JSON.stringify(value)?.includes('"RAW"') ?? false;

/** The object in a value that holds `"RAW"` as its `mark`. */
function marked(value: unknown): Json | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if ((value as Json).mark === "RAW") return value as Json;
  return Object.values(value).map(marked).find(Boolean);
}

// --- The rules ----------------------------------------------------------------------------------

const pathsOf = (items: readonly Unmapped[]) => items.map((item) => item.path);
/** The index of an input in its path, or `NaN` for the path of anything else. */
const indexOf = (path: string) => Number(/^inputs\[(\d+)\]$/.exec(path)?.[1]);

/** Values that may say what the API does anyway, or what the answer says already. */
const SAID =
  /^(count 1|background opaque|watermark false|aspectRatio auto|(output|operation|status|error\.type) .*)$/;

/** The settings and the details that go by default; the others of requests and responses fail. */
const DETAIL =
  /^(seed|quality|enhancePrompt|userId)$|\.(maskMode|detail|totalTokens|cacheReadTokens)$/;

/** What becomes by default of something that an API has no place for, as the reference says. */
function defaultOf(kind: Kind, { kind: of, path, value, api }: Unmapped): "drop" | "fail" {
  const drops = (): boolean => {
    if (of === "extension" || of === "required") return of === "extension";
    if (kind !== "get" && kind !== "start") return DETAIL.test(path);
    // Of a task, only its status and its media fail.
    const output = value as { type: string; api?: string };
    if (of === "field") return path !== "status";
    return output.type === "text" || (output.type === "vendor" && output.api !== api);
  };
  return drops() ? "drop" : "fail";
}

/**
 * Holds what the replacements of one item of a form do against the rules, and tells whether one was
 * written, and whether one failed. `before` is what the form's write gives with all dropped.
 */
function checkReplacements(api: string, kind: Kind, form: Json, item: Unmapped, before: Result) {
  const { path } = item;
  const asked = pathsOf(before.asked);
  const found = { written: false, refused: false };
  const misfits: string[] = [];
  for (const value of valuesOf(api, item)) {
    const what = `${path} replaced by ${JSON.stringify(value)}`;
    const given = run(api, kind, form, path, { replace: value });
    // The fallback isn't asked about the replacement, or what that holds.
    const asks = pathsOf(given.asked);
    const about = asks.filter((at) => at.startsWith(path));
    expect(about, what).toEqual([path]);
    const direct: Result = PLACELESS.test(path)
      ? { failure: [], asked: [item], output: {} }
      : run(api, kind, place(form, path, value));
    // What a replacement holds or lacks gets its default, but fails if it is the replacement.
    const lacking = direct.asked.filter(
      (one) => one.path === path || (one.otherwise === "fail" && one.path.startsWith(path)),
    );
    // An input that is written already keeps its place, so that a replacement can't have it.
    const taken = (at: string) => indexOf(at) < indexOf(path) && !asked.includes(at);
    const fits = direct.output !== undefined && !pathsOf(direct.asked).some(taken);
    if (fits && lacking.length === 0) {
      // It is written as the form that holds it from the start is, with the same questions, but for
      // the id that a result which comes at once needs no more, and it isn't left out.
      expect(given, what).toEqual({ ...direct, asked: given.asked });
      const others = (at: string) => !at.startsWith(path) && at !== "id";
      expect(asks.filter(others), what).toEqual(pathsOf(direct.asked).filter(others));
      const left = Bun.deepEquals([given.output, asks], [before.output, asked]);
      expect(left && !SAID.test(`${path} ${value}`), what).toBe(false);
      found.written = true;
      continue;
    }
    found.refused = true;
    if (direct.failure[0] === "AI_INVALID" || item.kind === "extension") {
      misfits.push(given.failure[0] ?? what);
      continue;
    }
    const failure = ["AI_UNMAPPED", ...(fits ? pathsOf(lacking) : [path])];
    expect(given.failure, what).toEqual(failure);
  }
  // What doesn't fit the form, as nothing does in the place of an extension field, is invalid,
  // unless the API has no equivalent of any value.
  const known = found.written || item.kind === "extension";
  const codes = known ? ["AI_INVALID"] : ["AI_INVALID", "AI_UNMAPPED"];
  expect(codes, `misfits for ${path}`).toEqual(expect.arrayContaining(misfits));
  return found;
}

/** Holds the default of one item of a form, and what vendor fields do for it, against the rules. */
function checkOthers(api: string, kind: Kind, form: Json, { path, kind: of, otherwise }: Unmapped) {
  const fails = otherwise === "fail" ? ["AI_UNMAPPED", path] : [];
  expect(run(api, kind, form, path).failure, path).toEqual(fails);
  const write = (raw: unknown) => run(api, kind, form, path, { raw });
  const mark = { mark: "RAW" };
  const plain = write(mark);
  const beside = marked(plain.output);
  expect(beside, `vendor fields for ${path}`).toBeDefined();
  // Vendor fields win over all that is written beside them but the extensions of the form.
  for (const [key, was] of Object.entries(beside ?? {})) {
    const what = `a vendor's ${key} for ${path}`;
    const values = Array.isArray(was) ? [["RAW"], "RAW"] : [typeof was === "object" ? mark : "RAW"];
    for (const value of values) {
      expect(holdsRaw(write({ [key]: value }).output), what).toBe(key !== "own");
    }
    // Their lists join the writer's for inputs, and an item whose place they take goes elsewhere,
    // or is asked about.
    if (path.endsWith("puts[0]") || (Array.isArray(was) && indexOf(path) > 0)) {
      const raw = JSON.parse(JSON.stringify(was), (_, it) => (typeof it === "string" ? "RAW" : it));
      expect(amountOf(write({ ...mark, [key]: raw })), what).toBe(amountOf(plain));
    }
  }
  // Only an item of a list, or an answer, can be a text; a field needs an object of fields.
  const { output, failure } = write("RAW");
  const can = of === "item" || /^answers\[\d+\]$/.test(path);
  if (can && output !== undefined) expect(holdsRaw(output), path).toBe(true);
  else expect(failure, path).toEqual(["AI_INVALID"]);
}

describe("every answer applies to all that has no equivalent, and nothing is lost", () => {
  for (const [api, kind, forms, required] of FORMS) {
    // What a write says without a field; the questions of answers aren't written.
    const said = kind === "answers" ? "questions[0].type" : (GENERATION[api]?.[4] ?? "");
    test(`${api}, ${kind}${required === undefined ? "" : ` without ${required}`}`, () => {
      for (const form of forms) {
        const before = run(api, kind, form);
        const paths = pathsOf(before.asked);
        expect(paths).toEqual([...new Set(paths)]);
        // Only what the form lacks is required.
        const lacking = before.asked.filter((item) => item.kind === "required");
        expect(lacking).toEqual(before.asked.filter(({ value }) => value === undefined));
        if (required !== undefined) expect(pathsOf(lacking)).toEqual(required.split(" "));
        // No API makes sounds.
        if (form.output === "sound") expect(paths).toContain("output");
        for (const item of before.asked) {
          expect(item.otherwise, item.path).toBe(defaultOf(kind, item));
          const found = checkReplacements(api, kind, form, item, before);
          checkOthers(api, kind, form, item);
          if (required === undefined || item.kind !== "required") continue;
          expect(found, item.path).toEqual({ written: !PLACELESS.test(item.path), refused: true });
        }
        // What it asks about shows nowhere in the output, but for the type of an error, which
        // decides its code; and what it doesn't ask about shows.
        for (const path of fieldsOf(form)) {
          const less = run(api, kind, place(form, path));
          const lost = Bun.deepEquals(less, before) && !said.split(" ").includes(path);
          if (!paths.includes(path)) expect(lost, path).toBe(false);
          else if (less.output !== undefined && path !== "error.type")
            expect(less, path).toEqual({ ...before, asked: less.asked });
        }
      }
    });
  }
});

const BARE = { output: "video", inputs: [REFERENCE, SOURCE] };
const [ONLY, RUNNING] = [videos(other), { id: "t", status: "running" }];
const UNASKED = { model: "m", input: "a", questions: [other] };
const OUTPAINTED = { ...images(other, REFERENCE), model: "flux-tools/outpainting-v1" };
const LATER = videos(other, FRAME);
const FRAMED = videos(other, own("xai.videos", { image: 1 }));
const EDITED = videos(FRAME, own("xai.videos", { video: 1 }));
const BOTH = ["inputs[0]", "inputs[1]"];
const [ALL, AFTER, GIVEN] = [
  [...BOTH, "inputs[2]"],
  ["inputs[1]", "inputs[2]"],
  ["output", "inputs[0]"],
];
const UNHELD = ["AI_UNMAPPED", "inputs[1]"];
const LOOP = own("luma.generations", { video: { loop: true } });
const EXTENDED = { ...videos(own("bfl.flux", { start_video: 1 })), operation: "extend" };
const contentOf = (...parts: unknown[]) => ({ model: "m", input: parts, questions: [] });
const CONTENT = contentOf(other, PARTS[2]);
const TRUE = "questions[1].options[0]";
const DESCRIPTION = `${TRUE}.description`;
const OF_OPTION = "body.questions.1.choices.0.description";
const [B, Z] = [{ type: "text", text: "b" }, choices("z")[0]];
const SAME = { type: "boolean", name: "a", probability: 1 };
const TWICE = { ...ANSWERS, answers: [SAME, SAME] };
const SPARE = { ...COMPLETE, answers: [{ ...SAME, name: "z" }, SAME], questions: [SAME] };
const OPTION = "answers[1].probabilities[0]";
const REPEATED = ["AI_UNMAPPED", "answers[1]"];
const done = (output: object) => ({ id: "t", status: "succeeded", outputs: [output] });
const failed = (error: object, extensions = {}) => {
  return { id: "t", status: "failed", error: { message: "No", ...error }, extensions };
};
const BUSY = { ...done(other), status: "running" };
const FILTERED = failed({ type: "content_filter", code: "INTERNAL" });
const DETAILED = failed({ extensions: { "google.veo": { details: [1] } } });
const STALE = failed({}, { "xai.images": { error: "old" } });
const WAN = failed({ extensions: { "alibaba.videos": { task_status: "odd" } } });
const RAY = failed({ extensions: { "luma.generations": { state: "odd" } } });
const EXPIRED = failed({ type: "timeout", code: "expired" });
const BLOCKED = failed({ type: "content_filter" });
const SENSITIVE = "OutputVideoSensitiveContentDetected";
const CODED = { ...BLOCKED, outputs: [own("ark.videos", { error: { code: "OWN" } })] };
const LOST = failed({ type: "server" });
const UNKNOWN = { task_id: "t", task_status: "UNKNOWN", message: "No" };
const OTHERS = done(own("stability.images", { seed: 1 }));
const ONE = { finish_reason: "SUCCESS", image: "AQI=" };
const FLUX = done({ type: "image", media: CLIP, extensions: { "bfl.flux": { own: 1 } } });
type Case = [api: string, Json, path: string, FallbackAnswer, key: string, value: unknown];
/** What an answer for the item at a path makes of a write, by the key of its result. */
const CASES: Partial<Record<Kind, Case[]>> = {
  request: [
    // An input decides the endpoint, and a model the field of a source.
    ["openai.images", images(other), "inputs[0]", { raw: { images: 1 } }, "path", "/images/edits"],
    ["xai.images", images(other), "inputs[0]", { raw: { image: 1 } }, "path", "/images/edits"],
    ["xai.videos", videos(other), "inputs[0]", { raw: { video: 1 } }, "path", "/videos/edits"],
    ["xai.videos", EDITED, "", undefined, "asked", ["inputs[0]"]],
    ["runway.videos", BARE, "model", { raw: { model: "aleph2" } }, "body.videoUri", CLIP.url],
    // What a fallback gives for an input takes a later one's place, and wins over the API's own.
    ["bfl.flux", OUTPAINTED, "inputs[0]", { raw: { input_image: 1 } }, "asked", BOTH],
    ["runway.videos", LATER, "inputs[0]", { raw: { promptImage: 1 } }, "asked", BOTH],
    ["xai.videos", FRAMED, "inputs[0]", { raw: { image: 2 } }, "body.image", 2],
    // The fields go beside those that hold inputs, and a setting's into the body.
    ["google.veo", ONLY, "inputs[0]", { raw: { image: 1 } }, "body.instances.0.image", 1],
    ["alibaba.videos", { ...ONLY, count: 2 }, "count", { raw: { n: 2 } }, "body.n", 2],
    // OpenAI's requests hold one mask.
    ["openai.images", images(ALPHA, ALPHA), "inputs[1]", undefined, "failure", UNHELD],
    // A list of one stays a list, a prompt goes first, and a frame joins the vendor's own fields.
    ["xai.images", images(other), "inputs[0]", { raw: { images: [1] } }, "body.images", [1]],
    ["minimax.videos", BARE, "prompt", { replace: "a" }, "body.content.0.text", "a"],
    ["luma.generations", videos(LOOP, FRAME), "", undefined, "body.video.loop", true],
    // An own source is one that BFL extends.
    ["bfl.flux", { ...EXTENDED, model: "flux-3-video" }, "", undefined, "asked", []],
  ],
  questions: [
    // OpenAI takes items beside messages of parts, and Clef takes media in lists of their own.
    ["openai.decisions", CONTENT, "input[0]", { raw: 1 }, "body.input.0", 1],
    ["openai.decisions", CONTENT, "input[1]", { raw: 1 }, "body.input.0.content", [1]],
    ["cloudflare.clef", CONTENT, "input[0]", { raw: { images: [1] } }, "body.images", [1]],
    ["openai.decisions", QUESTIONS, DESCRIPTION, { replace: 5 }, "failure", ["AI_INVALID"]],
    ["openai.decisions", QUESTIONS, DESCRIPTION, { replace: "b" }, OF_OPTION, "b"],
    // System One holds questions and options by their names.
    ["typesafe.systemone", UNASKED, "questions[0]", { raw: { z: 1 } }, "body.questions.z", 1],
    ["typesafe.systemone", QUESTIONS, TRUE, { raw: { z: 1 } }, "body.questions.b.criteria.z", 1],
    // A text alone goes as a text, and what is left without Clef's media as an empty one.
    ["typesafe.systemone", contentOf(other), "input[0]", { replace: B }, "body.state", "b"],
    ["cloudflare.clef", contentOf(PARTS[0]), "input[0]", { replace: IMAGE }, "body.state", ""],
  ],
  answers: [
    // An answer goes under its name, unless another one has it, and a probability takes its place.
    ["typesafe.systemone", ANSWERS, "answers[5]", { raw: 1 }, "answers.f", 1],
    ["typesafe.systemone", TWICE, "answers[1]", { raw: {} }, "failure", REPEATED],
    ["typesafe.systemone", ANSWERS, OPTION, { replace: Z }, "answers.b.probabilities.z", 0.5],
    // An answer to none of the questions fails.
    ...Object.keys(DECISION).map((api): Case => {
      return [api, SPARE, "answers[0]", undefined, "failure", ["AI_UNMAPPED", "answers[0]"]];
    }),
  ],
  start: [
    // An answer that gives only what to poll with reads as queued, so that running goes unsaid.
    ...["stability.images", "bfl.flux", "minimax.videos", "ark.videos", "xai.videos"].flatMap(
      (api): Case[] => [
        [api, RUNNING, "status", undefined, "failure", []],
        [api, RUNNING, "status", { raw: { mark: 1 } }, "body.mark", 1],
      ],
    ),
    ["runway.videos", RUNNING, "status", undefined, "failure", ["AI_UNMAPPED", "status"]],
  ],
  get: [
    // The fields for an output go beside those that hold one, or where they would be.
    ["bfl.flux", done(other), "outputs[0]", { raw: { sample: 1 } }, "body.result.sample", 1],
    ["bfl.flux", BUSY, "outputs[0]", { raw: { sample: 1 } }, "body.result.sample", 1],
    ["alibaba.videos", done(other), "outputs[0]", { raw: { url: 1 } }, "body.output.url", 1],
    ["minimax.videos", done(other), "outputs[0]", { raw: { url: 1 } }, "body.task.url", 1],
    // A status decides the one of the answer, and wins over what an error holds.
    ["xai.images", TASK, "status", { raw: { status: "pending" } }, "status", 202],
    ["stability.images", TASK, "status", { raw: { status: "in-progress" } }, "status", 202],
    ["alibaba.videos", WAN, "", undefined, "body.output.task_status", "FAILED"],
    ["luma.generations", RAY, "", undefined, "body.state", "failed"],
    // An error's type decides its code, or a status, and needs no answer where that says it.
    ["ark.videos", failed({ type: "server" }), "", undefined, "asked", []],
    ["ark.videos", BLOCKED, "", undefined, "body.error.code", SENSITIVE],
    ["google.veo", FILTERED, "", undefined, "asked", ["error.code"]],
    ["xai.videos", EXPIRED, "", undefined, "body.status", "expired"],
    ["alibaba.videos", LOST, "error.type", { replace: "not_found" }, "body.output", UNKNOWN],
    // New outputs take the place of all, the vendor's own ones included.
    [
      "stability.images",
      OTHERS,
      "outputs",
      { replace: [{ type: "image", media: PNG }] },
      "body",
      ONE,
    ],
    // An own output replaces what it names of an error, and an own item of a list goes back as it
    // came, whatever it is.
    ["ark.videos", CODED, "", undefined, "body.error", { code: "OWN", message: "No" }],
    ["openai.images", done(own("openai.images", 5)), "", undefined, "body.data", [5]],
    // The API's own fields join what holds them, but not in the place of a new error.
    ["google.veo", DETAILED, "", undefined, "body.error.details", [1]],
    ["bfl.flux", FLUX, "", undefined, "body.result.own", 1],
    ["xai.images", STALE, "", undefined, "body.error.message", "No"],
  ],
};

describe("an answer decides what depends on it", () => {
  for (const [kind, cases] of Object.entries(CASES)) {
    for (const [api, form, path, answer, key, value] of cases) {
      test(`${api}, ${kind}, ${path}: ${key}`, () => {
        const { output, failure, asked } = run(api, kind as Kind, form, path, answer);
        const result = { ...output, failure, asked: pathsOf(asked) };
        expect(result).toHaveProperty(key, value);
      });
    }
  }
});

/**
 * A request with inputs, by a name of the API, what the request makes, and its model, or a task
 * with outputs, by a name of the API and "task", beside other fields. Own items are given by their
 * values.
 */
function formOf(name: string, items: object[], more: Json = {}): [string, Kind, Json] {
  const [api = "", output, model] = name.split(" ");
  const list = items.map((item) => ("media" in item || "api" in item ? item : own(api, item)));
  if (output !== "task")
    return [api, "request", { prompt: "A fox", ...more, output, model, inputs: list }];
  // An image of Stability's and a poll of xAI's have no place for an id.
  const id = /^(stability|xai)/.test(api) ? {} : { id: "t" };
  return [api, "get", { ...id, ...more, status: "succeeded", outputs: list }];
}
/** Writes a form with nothing beside its items. */
const send = (name: string, items: object[], path?: string, answer?: FallbackAnswer): Result =>
  run(...formOf(name, items), path, answer);
/** Items of the form, each with values of own ones that hold its field, or that rule it out. */
const HELD: Record<string, [item: object, ...values: Json[]][]> = {
  "openai.images image gpt-image-2": [
    [ALPHA, { images: [1], mask: 1 }],
    [REFERENCE, { images: 1 }],
  ],
  "bfl.flux image flux-3.1-image": [[{ ...ALPHA, maskMode: "white" }, { mask: 1 }]],
  "bfl.flux image flux-pro-1.1": [[REFERENCE, { image_prompt: 1 }]],
  "bfl.flux image flux-tools/erase-v1": [[REFERENCE, { image: 1 }]],
  "bfl.flux image flux-3-image": [[REFERENCE, { images: 1 }]],
  "bfl.flux video flux-tools/video-edit-v1": [[SOURCE, { video: 1 }]],
  "bfl.flux video flux-3-video": [
    [FRAME, { keyframes: 1 }, { start_video: 1 }],
    [SOURCE, { start_video: 1 }, { keyframes: 1 }],
  ],
  "xai.images image grok": [[REFERENCE, { images: 1 }]],
  "google.veo video veo": [
    [FRAME, { image: 1 }],
    [LAST, { lastFrame: 1 }],
    [input("video", "source", bytes("video/mp4")), { video: 1 }],
    [input("image", "mask", PNG), { mask: 1 }],
    [REFERENCE, { referenceImages: 1 }],
  ],
  "runway.videos video aleph2": [[SOURCE, { videoUri: 1 }]],
  "runway.videos video gen4.5": [
    [SOURCE, { promptVideo: 1 }],
    [FRAME, { promptImage: 1 }],
    [REFERENCE, { references: 1 }],
  ],
  "luma.generations image uni-1": [[REFERENCE, { image_ref: 1 }]],
  "luma.generations video ray-3.2": [
    [FRAME, { video: { start_frame: 1 } }, { video: 1 }],
    [LAST, { video: { end_frame: 1 } }],
    [SOURCE, { source: 1 }],
  ],
  "xai.videos video grok": [
    [FRAME, { image: 1 }],
    [LAST, { last_frame: 1 }],
    [SOURCE, { video: 1 }],
    [REFERENCE, { reference_images: 1 }],
  ],
  "stability.images task": [[SHOT, { image: 1 }]],
  "bfl.flux task": [
    [STILL, { sample: 1 }],
    [MOVIE, { sample: 1 }],
  ],
  "minimax.videos task": [[MOVIE, { content: { url: 1 } }, { content: 1 }]],
  "ark.videos task": [
    [MOVIE, { content: { video_url: 1 } }, { content: 1 }],
    [STILL, { content: { last_frame_url: 1 } }],
  ],
  "alibaba.videos task": [[MOVIE, { video_url: 1 }]],
  "xai.videos task": [[MOVIE, { video: { url: 1 } }, { video: 1 }]],
};
/** Inputs of the form, each with the field whose list it shares with own ones. */
const SHARED: Record<string, [item: object, key: string][]> = {
  "openai.images image gpt-image-2": [[REFERENCE, "images"]],
  "bfl.flux image flux-3-image": [[REFERENCE, "images"]],
  "xai.images image grok": [[REFERENCE, "images"]],
  "ark.images image seedream": [[REFERENCE, "image"]],
  "google.veo video veo": [[REFERENCE, "referenceImages"]],
  "luma.generations image uni-1": [[REFERENCE, "image_ref"]],
  "xai.videos video grok": [[REFERENCE, "reference_images"]],
  "runway.videos video gen4.5": [
    [FRAME, "promptImage"],
    [REFERENCE, "references"],
  ],
};

const LONG = { ...MOVIE, duration: 5, revisedPrompt: "A red fox" };
const NOTED = { ...MOVIE, extensions: { "alibaba.videos": { note: 2 } } };
const FRAMED_CLIP = { ...MOVIE, extensions: { "ark.videos": { last_frame_url: 2 } } };
const [GPT, SOUND] = ["openai.images image gpt-image-2", "openai.images sound gpt-image-2"];
const [FLUX3, VEO] = ["bfl.flux video flux-3-video", "google.veo video veo"];
const [RAY3, GROK] = ["luma.generations video ray-3.2", "xai.images image grok"];
const [SEEDANCE, WAN2, XAI] = ["ark.videos task", "alibaba.videos task", "xai.videos task"];
const HAILUO3 = "minimax.videos task";
const LASTING = { replace: own("minimax.videos", { duration: 1 }) };
const FRAMES = { video_url: 1, last_frame_url: STILL.media.url };
const SAMPLE = { result: 1, own: 2, sample: STILL.media.url };
const [SHORT, WITHHELD] = [{ video: { duration: 1 } }, { respect_moderation: false }];
const UNPLACED = ["AI_UNMAPPED", "outputs[1]"];
const VEOS = own("google.veo", { image: 1, referenceImages: 1 });
const PAIRS = [other, { image: 1, lastFrame: 1 }, LAST, MASK, { mask: 1 }];
const VIDEO = { raw: { video: { a: 1 } } };
type Mix = [string, items: object[], key: string, unknown, path?: string, FallbackAnswer?];
/** What inputs or outputs, and an answer, make of a request or a task, by a result's key. */
const MIXES: Mix[] = [
  // Own inputs decide what the request says of its inputs, unless they say that themselves.
  [FLUX3, [{ keyframes: 1 }], "body.mode", "i2v"],
  [FLUX3, [{ start_video: 1 }], "body.mode", "v2v"],
  [FLUX3, [FRAME, { mode: 1 }], "body.mode", 1],
  [RAY3, [{ source: 1 }], "body.type", "video_edit"],
  [RAY3, [{ type: 1 }], "body.type", 1],
  // They share the object that holds fields of several, and single images of theirs make a list.
  [RAY3, [{ video: { a: 1 } }, { video: { b: 2 } }], "body.video", { a: 1, b: 2 }],
  [RAY3, [other, { video: { b: 2 } }], "body.video", { a: 1, b: 2 }, "inputs[0]", VIDEO],
  ["ark.images image seedream", [{ image: 1 }, { image: 2 }], "body.image", [1, 2]],
  [GROK, [{ image: 1, images: [2] }, { image: 3 }], "body.images", [1, 2, 3]],
  [GROK, [{ image: 1, images: 2 }], "body.images", 2],
  [GROK, [{ image: 1, own: 2 }], "body.own", 2],
  // A field without a value holds nothing, and neither does one that the endpoint doesn't have.
  [VEO, [{ image: 1 }, { image: undefined }], "asked", []],
  ["bfl.flux video flux-tools/video-edit-v1", [{ keyframes: 1 }, SOURCE], "asked", []],
  // An input for a field of theirs goes elsewhere where the API has a place, or fails.
  ["bfl.flux image flux-2-pro", [REFERENCE, { input_image: 1 }], "body.input_image_2", "AQI="],
  ["stability.images image core", [{ seed: 1 }, { seed: 2 }], "failure", UNHELD, "inputs[1]"],
  // A reference of another kind doesn't join the one that holds its field, or a fallback's.
  [RAY3, [{ source: { url: 1 } }, { source: { id: 2 } }], "failure", UNHELD, "inputs[1]"],
  [GPT, [{ mask: { image_url: 1 } }, { mask: { file_id: 2 } }], "failure", UNHELD, "inputs[1]"],
  [VEO, [other, { video: { uri: 2 } }], "asked", BOTH, "inputs[0]", VIDEO],
  // A frame goes before a source, and a last one needs a first one, which a fallback can give.
  [FLUX3, [SOURCE, FRAME], "asked", ["inputs[0]"]],
  [FLUX3, [other, LAST], "body.keyframes", ["AQI=", "AQI="], "inputs[0]", { replace: FRAME }],
  [FLUX3, [FRAME, other, LAST], "asked", AFTER, "inputs[1]", { raw: { keyframes: 1 } }],
  // An own input that a fallback gives keeps its fields too, unless another input holds them.
  [VEO, [FRAME, other], "failure", UNHELD, "inputs[1]", { replace: VEOS }],
  [VEO, [other, FRAME, REFERENCE], "asked", ALL, "inputs[0]", { replace: VEOS }],
  // Vendor fields that a fallback gives take the place of an own input that holds one of them,
  // whose other fields are free again.
  [VEO, PAIRS, "asked", [...BOTH, "inputs[3]"], "inputs[0]", { raw: { image: 2 } }],
  [GPT, [other, { images: 1 }], "asked", BOTH, "inputs[0]", { raw: { images: [2] } }],
  // Those for another field than an input hold theirs as well, and a list of them takes no more.
  ["ark.images sound seedream", [REFERENCE], "asked", GIVEN, "output", { raw: { image: 1 } }],
  [SOUND, [{ images: [1] }], "asked", GIVEN, "output", { raw: { images: [2] } }],
  [SOUND, [ALPHA], "asked", ["output"], "output", { raw: { images: [2] } }],
  // Outputs share the object that holds fields of several. What an own one says there of xAI's
  // moderation stays, and an own image is the output that Stability's answer requires.
  [SEEDANCE, [{ content: { video_url: 1 } }, STILL], "body.content", FRAMES],
  [SEEDANCE, [STILL, { content: { video_url: 1 } }], "body.content", FRAMES],
  ["bfl.flux task", [{ result: 1 }, { own: 2 }, STILL], "body.result", SAMPLE],
  [HAILUO3, [{ content: { a: 1 } }, { content: { b: 2 } }], "body.task.content", { a: 1, b: 2 }],
  [XAI, [{ video: WITHHELD }, MOVIE], "body.video", { ...WITHHELD, url: CLIP.url }],
  [XAI, [MOVIE, { video: WITHHELD }], "body.video", { ...WITHHELD, url: CLIP.url }],
  ["stability.images task", [{ image: 1 }], "asked", []],
  // A detail is asked about whose field an own output holds, and raw fields for it go beside that,
  // as those for one without a field do. A detail that isn't there leaves its field free.
  ["stability.images task", [{ seed: 1 }, { ...SHOT, seed: 5 }], "asked", ["outputs[1].seed"]],
  [WAN2, [{ actual_prompt: 1 }, LONG], "body.output.actual_prompt", 1],
  [SEEDANCE, [{ duration: 1 }, LONG], "body.duration", 1],
  [HAILUO3, [{ duration: 1 }, LONG], "body.task.duration", 1],
  [HAILUO3, [MOVIE, other], "body.task.duration", 1, "outputs[1]", LASTING],
  [XAI, [SHORT, LONG], "body.video.own", 2, "outputs[1].duration", { raw: { own: 2 } }],
  [XAI, [LONG], "body.video.own", 2, "outputs[0].revisedPrompt", { raw: { own: 2 } }],
  // The extension of an output of the form goes in last, but for what a fallback gives, and keeps
  // its fields from later outputs. No field takes a list of outputs.
  [WAN2, [{ note: 1 }, NOTED], "body.output.note", 2],
  [WAN2, [NOTED, { note: 1 }], "failure", UNPLACED, "outputs[1]"],
  [SEEDANCE, [FRAMED_CLIP, STILL], "failure", UNPLACED, "outputs[1]"],
  [WAN2, [other, NOTED], "body.output.note", [1], "outputs[0]", { raw: { note: [1] } }],
  [WAN2, [{ own: [1] }, { own: [2] }], "failure", UNPLACED, "outputs[1]"],
];

describe("an own item keeps its fields in any order, and no other one is lost", () => {
  for (const [index, [name, inputs, key, value, path, answer]] of MIXES.entries()) {
    test(`${name}, mix ${index}: ${key}`, () => {
      const { output, failure, asked } = send(name, inputs, path, answer);
      expect({ ...output, failure, asked: pathsOf(asked) }).toHaveProperty(key, value);
    });
  }
  for (const [name, rows] of Object.entries(HELD)) {
    const at = (index: number) => `${name.endsWith(" task") ? "outputs" : "inputs"}[${index}]`;
    test.each(rows)(`${name}, %#`, (item, ...values) => {
      expect(pathsOf(send(name, [item]).asked)).not.toContain(at(0));
      for (const value of values) {
        const mine = { ...value, mark: "RAW" };
        const alone = send(name, [mine]);
        expect(marked(alone.output)).toMatchObject(value);
        for (const [path, ...items] of [
          [at(1), mine, item],
          [at(0), item, mine],
          [at(1), mine, value],
        ] as [string, object, object][]) {
          const { output, asked } = send(name, items);
          expect([output, pathsOf(asked)]).toEqual([alone.output, [path, ...pathsOf(alone.asked)]]);
          expect(send(name, items, path).failure).toEqual(["AI_UNMAPPED", path]);
        }
        // What a fallback gives keeps the field from a later one too.
        for (const later of [item, mine]) {
          const { output, asked } = send(name, [other, later], at(0), { raw: mine });
          expect([output, pathsOf(asked)]).toEqual([
            alone.output,
            [at(0), at(1), ...pathsOf(alone.asked)],
          ]);
        }
      }
    });
  }
  for (const [name, rows] of Object.entries(SHARED)) {
    test.each(rows)(`${name}, a list, %#`, (item, key) => {
      const mine = { [key]: ["A", "B"], mark: "RAW" };
      const listOf = (inputs: object[]) => {
        const { output, asked } = send(name, inputs);
        expect(asked).toEqual([]);
        return marked(output)?.[key];
      };
      const [added] = (listOf([mine, item]) as unknown[]).slice(2);
      expect(added).toBeDefined();
      expect(listOf([mine, item])).toEqual(["A", "B", added]);
      expect(listOf([item, mine])).toEqual([added, "A", "B"]);
    });
  }
});

/**
 * Fields that a request or a task sets where the API's own items have theirs, by the names of
 * `formOf()`. The first one is set by a form with nothing else too, such as a task's bare status.
 */
const SET: Record<string, string> = {
  "openai.images image gpt-image-2": "model prompt n size quality background safety_identifier",
  "stability.images image sd3.5-large": "model prompt negative_prompt seed",
  "bfl.flux image flux-3.1-image": "prompt width height aspect_ratio resolution user webhook_url",
  "bfl.flux video flux-3-video": "prompt aspect_ratio resolution duration user generate_audio mode",
  "xai.images image grok": "model prompt n aspect_ratio resolution quality user",
  "ark.images image seedream": "model prompt size background watermark safety_identifier",
  "google.veo video veo": "prompt",
  "runway.videos video gen4.5":
    "model promptText negativePrompt ratio resolution duration seed audio",
  "luma.generations video ray-3.2": "model prompt type user_id video",
  "xai.videos video grok": "model prompt duration resolution user",
  "stability.images task": "finish_reason",
  "minimax.videos task": "status id model created_at updated_at error usage",
  "ark.videos task": "status id model created_at updated_at error usage",
  "alibaba.videos task": "task_status task_id submit_time end_time code message",
  "xai.videos task": "status progress model error usage",
};
/** Vendor fields for what a task holds at a path, with an output that takes the same place. */
type Claim = [name: string, path: string, fields: Json, output: object];
const OBJECTS = [HAILUO3, SEEDANCE, XAI];
/** Those that a fallback gives for a detail. */
const RAWS: Claim[] = [
  [WAN2, "error.type", { video_url: 1 }, MOVIE],
  [WAN2, "error.param", { video_url: 1 }, MOVIE],
  [HAILUO3, "progress", { content: { url: 1 } }, MOVIE],
  [SEEDANCE, "progress", { content: { video_url: 1 } }, MOVIE],
  [XAI, "createdAt", { video: { url: 1 } }, MOVIE],
  [SEEDANCE, "usage.inputTokens", { a: 1 }, { usage: 1 }],
  ...OBJECTS.map((name): Claim => [name, "error.param", { a: 1 }, { error: 1 }]),
];
/** Those among the extensions of an error or a usage. */
const EXTRAS: Claim[] = [
  [WAN2, "error", { a: 1 }, { a: 2 }],
  ...["error", "usage"].flatMap((key) =>
    OBJECTS.map((name): Claim => [name, key, { a: 1 }, { [key]: 1 }]),
  ),
];

describe("an own item's fields replace what the request or the task sets, and nothing else", () => {
  for (const [name, row] of Object.entries(SET)) {
    test(name, () => {
      const keys = row.split(" ");
      const full = name.endsWith(" task") ? TASK : REQUEST;
      const forms: [more: Json, set: string[]][] = [
        [full, keys],
        [{}, keys.slice(0, 1)],
      ];
      for (const [more, set] of forms) {
        const write = (fields: Json) => {
          const { output, asked } = run(...formOf(name, [{ mark: "RAW", ...fields }], more));
          return { fields: marked(output) ?? {}, asked };
        };
        const { fields, asked } = write({});
        expect(Object.keys(fields)).toEqual(expect.arrayContaining(set));
        for (const key of set) {
          expect(write({ [key]: "OWN" }), key).toEqual({
            fields: { ...fields, [key]: "OWN" },
            asked,
          });
        }
      }
    });
  }
  test.each(RAWS)("%s, %s: %o", (name, path, raw, item) => {
    const write = (...items: object[]) => run(...formOf(name, items, TASK), path, { raw });
    const [{ output, asked }, alone] = [write(item), write()];
    expect(output).toEqual(alone.output);
    expect(pathsOf(asked)).toEqual(expect.arrayContaining(["outputs[0]", ...pathsOf(alone.asked)]));
  });
  test.each(EXTRAS)("%s, the extensions of its %s: %o", (name, key, fields, item) => {
    const [api = ""] = name.split(" ");
    const held = { ...((TASK as Json)[key] as Json), extensions: { [api]: fields } };
    const { failure } = run(...formOf(name, [item], { ...TASK, [key]: held }), "outputs[0]");
    expect(failure).toEqual(["AI_UNMAPPED", "outputs[0]"]);
  });
});

test("an output of another type, or with other media, leaves its place to one that fits", () => {
  for (const [name, rows] of Object.entries(HELD).filter(([name]) => name.endsWith(" task"))) {
    for (const [item] of rows as [typeof MOVIE][]) {
      const misfits = [{ type: "audio" }, { media: item.media.type === "url" ? PNG : CLIP }];
      for (const misfit of misfits) {
        const { output, asked } = send(name, [{ ...item, ...misfit }, item]);
        expect([output, pathsOf(asked)]).toEqual([send(name, [item]).output, ["outputs[0]"]]);
      }
    }
  }
});

test("a request for what every API does anyway needs no field", () => {
  for (const [api, [output, models = ""]] of Object.entries(GENERATION)) {
    for (const background of ["auto", "opaque"]) {
      const plain = { count: 1, background, watermark: false };
      const [model] = models.split(" ");
      const { asked } = run(api, "request", { output, model, prompt: "A fox", ...plain });
      const about = pathsOf(asked).filter((path) => path in plain);
      expect(about, api).toEqual([]);
    }
  }
});

/** Statuses that each API's reader doesn't know, in the shape of its answers. */
const ODD = { status: "odd" };
const STATUSES: Record<string, Json> = {
  ...{ "bfl.flux": ODD, "runway.videos": ODD, "ark.videos": ODD, "xai.videos": ODD },
  ...{ "kling.videos": { data: [ODD] }, "minimax.videos": { task: ODD } },
  ...{ "luma.generations": { state: "odd" }, "alibaba.videos": { output: { task_status: "odd" } } },
};

test("a status that a fallback gives wins over the vendor's own of an earlier answer", () => {
  for (const [api, held] of Object.entries(STATUSES)) {
    const task: Json = { id: "t", extensions: { [api]: held } };
    const later = run(api, "get", { ...task, status: "later" }, "status", { replace: "failed" });
    expect(later.output, api).toEqual(run(api, "get", { id: "t", status: "failed" }).output);
    // Without a status, the vendor's own goes back as it came, and nothing is asked.
    const { output, asked } = run(api, "get", task);
    expect(JSON.stringify(output), api).toContain('"odd"');
    expect(pathsOf(asked), api).not.toContain("status");
  }
});
