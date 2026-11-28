/**
 * Descriptions of HTTP requests and responses, which the writers of the generation and decision
 * forms return and their readers take, and the helpers between them and `Request` and `Response`.
 * The helpers keep credentials out of the descriptions, refuse hosts that an API doesn't use, and
 * bound what they read.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#http-requests-and-responses
 */
import * as v from "valibot";
import { invalid, isRecord, JsonObjectSchema, limit } from "./common.ts";

/** A part of a `multipart/form-data` body: a text field, or a file. */
export type AiHttpPart =
  | { name: string; value: string }
  | { name: string; data: Uint8Array; mediaType: string; filename?: string };

/** An HTTP request of a vendor's API, as plain data. */
export interface AiHttpRequest {
  method: "GET" | "POST" | "DELETE";
  /**
   * The path below the API's base URL, with its query, such as `/images/generations`; or an
   * absolute URL that the vendor gave, such as BFL's `polling_url`.
   */
  path: string;
  /** Headers of the vendor's protocol, such as `x-runway-version`, in lowercase; never credentials. */
  headers?: Record<string, string>;
  /** A JSON body. */
  body?: Record<string, unknown>;
  /** A `multipart/form-data` body, in order. */
  multipart?: AiHttpPart[];
}

/** An HTTP response of a vendor's API, as plain data. */
export interface AiHttpResponse {
  status: number;
  /** Its headers, in lowercase. */
  headers?: Record<string, string>;
  /** JSON, or a `Uint8Array` for an answer of bytes. */
  body: unknown;
}

/** The schema of an {@link AiHttpPart}. */
export const AiHttpPartSchema = v.union([
  v.object({ name: v.string(), value: v.string() }),
  v.object({
    name: v.string(),
    data: v.instance(Uint8Array),
    mediaType: v.string(),
    filename: v.optional(v.string()),
  }),
]);

/** The schema of an {@link AiHttpRequest}. */
export const AiHttpRequestSchema = v.object({
  method: v.picklist(["GET", "POST", "DELETE"]),
  path: v.string(),
  headers: v.optional(v.record(v.string(), v.string())),
  body: v.optional(JsonObjectSchema),
  multipart: v.optional(v.array(AiHttpPartSchema)),
});

/** The default bound of what `fromRequest` and `fromResponse` read. */
export const HTTP_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The protocol headers that `fromRequest` keeps; every other header, credentials among them,
 * stays out of the description.
 */
const PROTOCOL_HEADERS = new Set([
  "accept",
  "content-type",
  "x-runway-version",
  "x-dashscope-async",
  "x-dashscope-sse",
  "x-dashscope-ossresourceresolve",
  "typesafe-danger-zone-images",
  "typesafe-danger-zone-long-context",
]);

/** Hosts that an API answers with absolute URLs on: only BFL's polling URLs. */
const ABSOLUTE_HOSTS: readonly RegExp[] = [/^(?:[a-z0-9-]+\.)*bfl\.ai$/];

/**
 * Reports whether an absolute URL may receive a request whose base is `base`: it must be
 * `https`, on the base's host or on a host where an API of `racku/ai` gives absolute URLs.
 *
 * @param url The absolute URL.
 * @param base The base URL of the API, if known.
 * @returns Whether the URL is allowed.
 */
export function allowedUrl(url: string, base?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Text that isn't a URL is no host the request may go to.
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (base !== undefined) {
    try {
      if (new URL(base).hostname.toLowerCase() === host) return true;
    } catch {
      // A base that isn't a URL matches no host; the patterns below still apply.
    }
  }
  return ABSOLUTE_HOSTS.some((pattern) => pattern.test(host));
}

function isAbsolute(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(path);
}

/**
 * Makes a `Request` for `fetch` from a description.
 *
 * @param base The API's base URL, such as `https://api.openai.com/v1`.
 * @param http The description.
 * @param init Headers to add, such as credentials, and the `signal`; the description's headers
 *   come first, and `init`'s replace them.
 * @returns The request, which never follows a redirect.
 * @throws RackError `AI_INVALID` for a description that doesn't fit, or an absolute path on a
 *   host that the API doesn't use.
 */
export function toRequest(base: string, http: AiHttpRequest, init: RequestInit = {}): Request {
  const result = v.safeParse(AiHttpRequestSchema, http);
  if (!result.success) throw invalid("the HTTP request doesn't fit its description", {});
  if (http.body !== undefined && http.multipart !== undefined) {
    throw invalid("an HTTP request has a JSON body or a multipart body, not both", {});
  }
  let url: string;
  if (isAbsolute(http.path)) {
    if (!allowedUrl(http.path, base)) {
      throw invalid(`the request may not go to ${http.path}: it isn't a host of the API`, {
        path: http.path,
      });
    }
    url = http.path;
  } else {
    if (!http.path.startsWith("/")) {
      throw invalid(`a path below the base URL starts with "/": ${http.path}`, {
        path: http.path,
      });
    }
    url = base.replace(/\/+$/, "") + http.path;
  }
  const headers = new Headers(http.headers ?? {});
  let body: RequestInit["body"];
  if (http.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(http.body);
  } else if (http.multipart !== undefined) {
    // FormData sets its own content type, with the boundary.
    headers.delete("content-type");
    const form = new FormData();
    for (const part of http.multipart) {
      if ("value" in part) form.append(part.name, part.value);
      else {
        const blob = new Blob([part.data as Uint8Array<ArrayBuffer>], { type: part.mediaType });
        form.append(part.name, blob, part.filename ?? part.name);
      }
    }
    body = form;
  }
  for (const [name, value] of new Headers(init.headers ?? {})) headers.set(name, value);
  return new Request(url, {
    ...init,
    method: http.method,
    headers,
    body,
    redirect: "error",
  });
}

/** Options of {@link fromRequest} and {@link fromResponse}. */
export interface HttpReadOptions {
  /** The most bytes of the body to read: 64 MiB by default. */
  maxBytes?: number;
}

async function readBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw invalid("maxBytes must be a positive integer", { maxBytes });
  }
  if (body === null) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        throw limit(`the body is longer than ${maxBytes} bytes`, {
          limit: "maxBytes",
          value: maxBytes,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
    if (size > maxBytes) await body.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

function isJsonType(type: string | null): boolean {
  if (type === null) return false;
  const media = (type.split(";")[0] ?? "").trim().toLowerCase();
  return media === "application/json" || media.endsWith("+json");
}

function parseJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid(`${what} is said to be JSON, but isn't`, {});
  }
}

async function readParts(bytes: Uint8Array, type: string): Promise<AiHttpPart[]> {
  let entries: [string, string | Blob][];
  try {
    const form = await new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: { "content-type": type },
    }).formData();
    // Bun's FormData iterates its entries, files as Blobs with a name.
    entries = [...(form as unknown as Iterable<[string, string | Blob]>)];
  } catch {
    throw invalid("the multipart body can't be read", {});
  }
  const parts: AiHttpPart[] = [];
  for (const [name, value] of entries) {
    if (typeof value === "string") parts.push({ name, value });
    else {
      const part: AiHttpPart = {
        name,
        data: new Uint8Array(await value.arrayBuffer()),
        mediaType: value.type || "application/octet-stream",
      };
      const filename = (value as Blob & { name?: string }).name;
      if (filename !== undefined && filename !== "" && filename !== name) part.filename = filename;
      parts.push(part);
    }
  }
  return parts;
}

/**
 * Reads a `Request` into a description: its path, the protocol headers, and its body, as JSON,
 * multipart parts, or nothing. Credentials and other headers stay out.
 *
 * @param request The request, such as one that a panel passes to a device.
 * @param options `prefix`, which is taken off the start of the path, such as `/v1`, and
 *   `maxBytes`.
 * @returns The description.
 * @throws RackError `AI_LIMIT` for a body longer than `maxBytes`; `AI_INVALID` for a method
 *   other than `GET`, `POST`, and `DELETE`, JSON that doesn't parse or isn't an object, or a
 *   multipart body that can't be read.
 */
export async function fromRequest(
  request: Request,
  options: HttpReadOptions & { prefix?: string } = {},
): Promise<AiHttpRequest> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    throw invalid(`the method ${method} isn't one of the APIs of racku/ai`, { method });
  }
  const url = new URL(request.url);
  let path = url.pathname;
  const prefix = options.prefix?.replace(/\/+$/, "");
  if (prefix !== undefined && prefix !== "" && (path === prefix || path.startsWith(`${prefix}/`))) {
    path = path.slice(prefix.length) || "/";
  }
  const http: AiHttpRequest = { method, path: path + url.search };
  const headers: Record<string, string> = {};
  for (const [name, value] of request.headers) {
    if (PROTOCOL_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = value;
  }
  const type = request.headers.get("content-type");
  const bytes = await readBody(request.body, options.maxBytes ?? HTTP_MAX_BYTES);
  if (bytes.byteLength > 0) {
    if (type?.toLowerCase().startsWith("multipart/form-data")) {
      http.multipart = await readParts(bytes, type);
    } else {
      const body = parseJson(bytes, "the request's body");
      if (!isRecord(body)) throw invalid("the request's JSON body isn't an object", {});
      http.body = body;
    }
  }
  if (Object.keys(headers).length > 0) http.headers = headers;
  return http;
}

/**
 * Makes a `Response` from a description: a JSON body as JSON, bytes as they are.
 *
 * @param http The description.
 * @returns The response.
 */
export function toResponse(http: AiHttpResponse): Response {
  const headers = new Headers(http.headers ?? {});
  let body: ConstructorParameters<typeof Response>[0] = null;
  if (http.body instanceof Uint8Array) {
    body = http.body as Uint8Array<ArrayBuffer>;
    if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
  } else if (http.body !== undefined && http.status !== 204) {
    body = JSON.stringify(http.body);
    headers.set("content-type", "application/json");
  }
  return new Response(body, { status: http.status, headers });
}

/**
 * Reads a `Response` into a description: its status, its headers but cookies, and its body, as
 * JSON when its content type is JSON and as bytes otherwise.
 *
 * @param response The response of a vendor.
 * @param options `maxBytes`.
 * @returns The description.
 * @throws RackError `AI_LIMIT` for a body longer than `maxBytes`; `AI_INVALID` for JSON that
 *   doesn't parse.
 */
export async function fromResponse(
  response: Response,
  options: HttpReadOptions = {},
): Promise<AiHttpResponse> {
  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() !== "set-cookie") headers[name.toLowerCase()] = value;
  }
  const bytes = await readBody(response.body, options.maxBytes ?? HTTP_MAX_BYTES);
  const type = response.headers.get("content-type");
  let body: unknown;
  if (isJsonType(type)) body = bytes.byteLength === 0 ? null : parseJson(bytes, "the body");
  else body = bytes;
  return { status: response.status, headers, body };
}
