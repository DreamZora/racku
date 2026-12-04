/**
 * The functions of the decision form: reading and writing the requests, responses, and errors of
 * each decision API, and conversions between APIs.
 *
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#apis-and-functions
 * @decision .agents/decisions/261128_064409-ai-decision-formats.md#answers-and-questions
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
 */
import { type AiError, check, invalid, isRecord } from "../common.ts";
import { type AiHttpRequest, prefixed } from "../http.ts";
import {
  DECISION_APIS,
  type DecisionApi,
  DecisionQuestionsSchema,
  type DecisionRequest,
  DecisionRequestSchema,
  type DecisionResponse,
  DecisionResponseSchema,
  type DecisionWriteOptions,
} from "./form.ts";
import { openaiDecisions } from "./openai.ts";
import { type DecisionModule, DecisionOutput } from "./shared.ts";
import {
  cloudflareClef,
  openrouterDecisions,
  perplexityDecisions,
  typesafeSystemOne,
} from "./system-one.ts";

const MODULES: Record<DecisionApi, DecisionModule> = {
  "typesafe.systemone": typesafeSystemOne,
  "openai.decisions": openaiDecisions,
  "openrouter.decisions": openrouterDecisions,
  "perplexity.decisions": perplexityDecisions,
  "cloudflare.clef": cloudflareClef,
};

/** The module of a decision API, or `undefined` for an id that isn't one. */
function decisionModule(api: string): DecisionModule | undefined {
  return (DECISION_APIS as readonly string[]).includes(api)
    ? MODULES[api as DecisionApi]
    : undefined;
}

function moduleOf(api: string): DecisionModule {
  const found = decisionModule(api);
  if (found === undefined) {
    throw invalid(
      `"${api}" isn't a decision API; the decision APIs are ${DECISION_APIS.join(", ")}`,
      { api },
    );
  }
  return found;
}

function checkRequest(http: unknown, api: string): AiHttpRequest {
  if (!isRecord(http) || typeof http.method !== "string" || typeof http.path !== "string") {
    throw invalid(`a request of ${api} is described by its method, path, and body`, { api });
  }
  return http as unknown as AiHttpRequest;
}

/**
 * Reads a request of a decision API into the decision form.
 *
 * @param api The API's id, such as `typesafe.systemone`.
 * @param http The request, as `fromRequest()` describes it; TypeSafe's may be multipart.
 * @returns The request. Fields that the form has no field for are kept in its extensions, and
 *   questions and items of content that it can't map are vendor items.
 * @throws RackError `AI_INVALID` when the request isn't the structure of the API's requests at
 *   all, such as a body without questions, or the API isn't a decision API; `AI_LIMIT` for vendor
 *   values nested more than 64 levels deep.
 */
export function readDecisionRequest(api: DecisionApi, http: AiHttpRequest): DecisionRequest {
  return moduleOf(api).readRequest(checkRequest(http, api));
}

/**
 * Writes a request of the decision form as a request of a decision API.
 *
 * @param api The API's id.
 * @param request The request.
 * @param options The fallback for items without an equivalent.
 * @returns The HTTP request, for `toRequest()`: a JSON body, with the API's version prefix where
 *   it has one, Clef's model in the path, and TypeSafe's headers.
 * @throws RackError `AI_INVALID` for a request that doesn't fit the form, or a fallback's answer
 *   that doesn't fit; `AI_UNMAPPED`, listing them, for items without an equivalent that fail.
 */
export function writeDecisionRequest(
  api: DecisionApi,
  request: DecisionRequest,
  options?: DecisionWriteOptions,
): AiHttpRequest {
  const module = moduleOf(api);
  check(DecisionRequestSchema, request, "the decision request");
  const out = new DecisionOutput(api, options);
  const http = module.writeRequest(request, out);
  out.finish();
  return prefixed(http, module.prefix);
}

/**
 * Reads the body of an answer of a decision API into the decision form.
 *
 * @param api The API's id.
 * @param body The body, as JSON; for Clef, Cloudflare's envelope.
 * @returns The response, its answers in the order of the body, with their names.
 * @throws RackError `AI_INVALID` for a body that isn't the structure of the API's answers, and
 *   for Clef's envelope with `success: false`, which `readError` reads.
 */
export function readDecisionResponse(api: DecisionApi, body: unknown): DecisionResponse {
  return moduleOf(api).readResponse(body);
}

/**
 * Writes a response of the decision form as the body of an answer of a decision API.
 *
 * @param api The API's id.
 * @param response The response.
 * @param options The fallback, and `questions`, the questions of the request that the response
 *   answers: the writer then puts the answers in their order, matching names, and positions for
 *   questions without one, and fails on a question without an answer.
 * @returns The body, as JSON.
 * @throws RackError `AI_INVALID` for a response or questions that don't fit the form;
 *   `AI_UNMAPPED` for items without an equivalent that fail, a question without an answer, and,
 *   for OpenAI, whose answers are positional, an answer that the fallback left out.
 */
export function writeDecisionResponse(
  api: DecisionApi,
  response: DecisionResponse,
  options: DecisionWriteOptions = {},
): Record<string, unknown> {
  const module = moduleOf(api);
  check(DecisionResponseSchema, response, "the decision response");
  if (options.questions !== undefined) {
    check(DecisionQuestionsSchema, options.questions, "the questions of options.questions");
  }
  const out = new DecisionOutput(api, options);
  const body = module.writeResponse(response, out, options.questions);
  out.finish();
  return body;
}

/**
 * Converts a request of one decision API into a request of another.
 *
 * @returns `writeDecisionRequest(to, readDecisionRequest(from, http), options)`.
 * @throws RackError As the reader and the writer do.
 */
export function convertDecisionRequest(
  from: DecisionApi,
  to: DecisionApi,
  http: AiHttpRequest,
  options?: DecisionWriteOptions,
): AiHttpRequest {
  return writeDecisionRequest(to, readDecisionRequest(from, http), options);
}

/**
 * Converts the body of an answer of one decision API into the body of another's.
 *
 * @returns `writeDecisionResponse(to, readDecisionResponse(from, body), options)`.
 * @throws RackError As the reader and the writer do.
 */
export function convertDecisionResponse(
  from: DecisionApi,
  to: DecisionApi,
  body: unknown,
  options?: DecisionWriteOptions,
): Record<string, unknown> {
  return writeDecisionResponse(to, readDecisionResponse(from, body), options);
}

/**
 * The error format of a decision API, for `readError` and `writeError`.
 *
 * @param api An API's id.
 * @returns Its reader and writer of errors, or `undefined` for an id that isn't a decision API.
 */
export function decisionErrors(api: string):
  | {
      readError(body: unknown, status?: number): AiError;
      writeError(error: AiError): { status: number; body: Record<string, unknown> };
    }
  | undefined {
  return decisionModule(api);
}
