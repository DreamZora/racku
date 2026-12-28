/**
 * The error bodies of every API of `racku/ai`, read into the error form and written back.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#errors
 */
import { chatErrors } from "./chat/index.ts";
import { type AiError, AiErrorSchema, check, invalid } from "./common.ts";
import { decisionErrors } from "./decision/index.ts";
import { generationErrors } from "./generation/index.ts";

interface ErrorFormat {
  readError(body: unknown, status?: number): AiError;
  writeError(error: AiError): { status: number; body: Record<string, unknown> };
}

const finders: ((api: string) => ErrorFormat | undefined)[] = [
  chatErrors,
  generationErrors,
  // @decision .agents/decisions/261128_064409-ai-decision-formats.md#apis-and-functions
  decisionErrors,
];

/**
 * Registers the error formats of a form's APIs. Each form's module registers its own.
 *
 * @param find Returns the format of an API, or `undefined` for an API that isn't the form's.
 */
export function registerErrors(find: (api: string) => ErrorFormat | undefined): void {
  finders.push(find);
}

function formatOf(api: string): ErrorFormat {
  for (const find of finders) {
    const found = find(api);
    if (found !== undefined) return found;
  }
  throw invalid(`"${api}" isn't an API of racku/ai`, { api });
}

/**
 * Reads the error body of an API into the error form.
 *
 * @param api The API's id, such as `anthropic.messages`.
 * @param body The body, as JSON, or text.
 * @param status The HTTP status of the answer, which helps when the body doesn't say. Without it, a
 *   number from 400 to 599 as the `code` of an error in OpenAI's format is the status.
 * @returns The error form.
 * @throws RackError `AI_INVALID` for an id that isn't an API of `racku/ai`.
 */
export function readError(api: string, body: unknown, status?: number): AiError {
  return formatOf(api).readError(body, status);
}

/**
 * Writes an error as an API answers it.
 *
 * @param api The API's id.
 * @param error The error form.
 * @returns The HTTP status that the API gives the error's type, and the body.
 * @throws RackError `AI_INVALID` for an id that isn't an API of `racku/ai`, or an error that
 *   doesn't fit the error form, such as a type that isn't one of its types.
 */
export function writeError(
  api: string,
  error: AiError,
): { status: number; body: Record<string, unknown> } {
  const format = formatOf(api);
  return format.writeError(check(AiErrorSchema, error, "the error"));
}
