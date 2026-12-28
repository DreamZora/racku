/**
 * OpenAI's error bodies, `{ error: { message, type, param, code } }`, which every OpenAI API shares,
 * and the error form.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#errors
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
 */
import { type AiError, type AiErrorType, extend, isRecord, mergeInto, table } from "../common.ts";
import { Source } from "./shared.ts";

const READ: Record<string, AiErrorType> = table({
  invalid_request_error: "invalid_request",
  authentication_error: "authentication",
  permission_error: "permission",
  not_found_error: "not_found",
  rate_limit_error: "rate_limit",
  insufficient_quota: "billing",
  server_error: "server",
  api_error: "server",
  service_unavailable_error: "overloaded",
  timeout_error: "timeout",
});
const BY_STATUS: Record<number, AiErrorType> = {
  400: "invalid_request",
  401: "authentication",
  402: "billing",
  403: "permission",
  404: "not_found",
  408: "timeout",
  413: "too_large",
  429: "rate_limit",
  500: "server",
  503: "overloaded",
  504: "timeout",
  // OpenRouter's, for a timeout of its infrastructure, and for an overloaded vendor.
  524: "timeout",
  529: "overloaded",
};
const WRITE: Record<AiErrorType, [string, number]> = {
  invalid_request: ["invalid_request_error", 400],
  authentication: ["authentication_error", 401],
  billing: ["insufficient_quota", 429],
  permission: ["permission_error", 403],
  not_found: ["not_found_error", 404],
  too_large: ["invalid_request_error", 413],
  rate_limit: ["rate_limit_error", 429],
  overloaded: ["service_unavailable_error", 503],
  server: ["server_error", 500],
  timeout: ["timeout_error", 504],
  // @decision .agents/decisions/261128_063814-ai-generation-formats.md#errors
  content_filter: ["invalid_request_error", 400],
};

/** The type of an error that has no other sign of it than its status. */
function typeOf(status: number | undefined): AiErrorType | undefined {
  if (status === undefined) return undefined;
  return BY_STATUS[status] ?? (status >= 500 && status <= 599 ? "server" : undefined);
}

/** A status that a gateway gives as an error's `code`, which stays a field of its own. */
function statusIn(code: unknown): number | undefined {
  return typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599
    ? code
    : undefined;
}

/**
 * Reads an error body of an OpenAI API.
 *
 * @param api The API's id, under which fields that don't map are kept.
 * @param body The body.
 * @param given The HTTP status, if known; without it, a `code` that is one counts.
 * @returns The error form.
 */
export function readOpenAiError(api: string, body: unknown, given?: number): AiError {
  const object = isRecord(body) ? body : {};
  const source = new Source(object, "body");
  const inner = source.record("error");
  const status = given ?? statusIn(inner?.code);
  const type = typeOf(status);
  const error: AiError = { message: typeof body === "string" ? body : "" };
  if (inner !== undefined) {
    source.take("error");
    const fields = new Source(inner, "error");
    error.message = fields.string("message") ?? "";
    const named = fields.string("type");
    if (named !== undefined && READ[named] !== undefined) error.type = READ[named];
    else if (named !== undefined) extend(error, api, { error: { type: named } });
    else fields.isNull("type");
    if (error.type === undefined && type !== undefined) error.type = type;
    const code = fields.string("code");
    if (code !== undefined) error.code = code;
    else fields.isNull("code");
    const param = fields.string("param");
    if (param !== undefined) error.param = param;
    else fields.isNull("param");
    const extra = fields.rest();
    if (extra !== undefined) extend(error, api, { error: extra });
  } else if (type !== undefined) error.type = type;
  if (status !== undefined) error.status = status;
  extend(error, api, source.rest());
  return error;
}

/**
 * Writes an error as an OpenAI API answers it.
 *
 * @param api The API's id, whose extension fields the body takes.
 * @param error The error form.
 * @returns The status and the body.
 */
export function writeOpenAiError(
  api: string,
  error: AiError,
): { status: number; body: Record<string, unknown> } {
  const known = error.type === undefined ? undefined : WRITE[error.type];
  const status = known?.[1] ?? error.status ?? 500;
  const body: Record<string, unknown> = {
    error: {
      message: error.message,
      type: known?.[0] ?? "server_error",
      param: error.param ?? null,
      code: error.code ?? null,
    },
  };
  const own = error.extensions?.[api];
  if (own !== undefined) mergeInto(body, own);
  return { status, body };
}
