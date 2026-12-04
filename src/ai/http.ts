/**
 * Descriptions of HTTP requests and responses, which the writers of the generation and decision
 * forms return and their readers take, and the helpers between them and `Request` and `Response`.
 * The helpers keep credentials out of the descriptions, refuse hosts that an API doesn't use, and
 * bound what they read.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#http-requests-and-responses
 * @decision .agents/decisions/261203_194801-ai-endpoints.md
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
   * The API's version prefix, `/` and one segment such as `/v1`, which `toRequest` puts between
   * the endpoint's URL and `path` unless the endpoint says otherwise; absent for an API without
   * one, and with an absolute `path`.
   */
  prefix?: string;
  /**
   * The path below the API's version prefix, or below its URL for an API without one, with its
   * query, such as `/images/generations`; or an absolute URL that the vendor gave, such as BFL's
   * `polling_url`.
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

/** The shape of a version prefix: `/` and one segment, such as `/v1` or `/v2beta`. */
const PREFIX = /^\/[A-Za-z0-9._~-]+$/;

/** The schema of an {@link AiHttpRequest}. */
export const AiHttpRequestSchema = v.object({
  method: v.picklist(["GET", "POST", "DELETE"]),
  prefix: v.optional(v.pipe(v.string(), v.regex(PREFIX, "a version prefix is / and one segment"))),
  path: v.string(),
  headers: v.optional(v.record(v.string(), v.string())),
  body: v.optional(JsonObjectSchema),
  multipart: v.optional(v.array(AiHttpPartSchema)),
});

/**
 * Where the requests of an API go: a URL, and whether the descriptions' version prefixes go into
 * it, or whether it is the requests' whole URL.
 *
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#endpoints
 */
export interface AiEndpoint {
  /**
   * An absolute `http` or `https` URL without a user name, a password, or a fragment, such as
   * `https://api.openai.com` or a gateway's `https://example/api`; with `direct`, the requests'
   * whole URL. Its query goes on every request.
   */
  url: string;
  /**
   * Whether the URL gets a description's version prefix, such as `/v1`, before its path: `true`
   * by default. It matters only for a description with a prefix, and not with `direct`.
   */
  versionPrefix?: boolean;
  /**
   * Whether `url` is the requests' whole URL, to which `toRequest` appends neither a prefix nor a
   * path, only the parameters of the path's query: `false` by default.
   */
  direct?: boolean;
}

/**
 * What is wrong with the URL of an endpoint, or `undefined` when nothing is. The message never
 * repeats the URL, which may hold credentials.
 */
export function urlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "the URL of an endpoint isn't an absolute URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `the URL of an endpoint is http or https, not ${parsed.protocol.slice(0, -1)}`;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "the URL of an endpoint holds no user name or password: send credentials in headers";
  }
  // `hash` is empty for a URL that ends with a bare "#", which still has a fragment.
  if (parsed.href.includes("#")) return "the URL of an endpoint has no fragment";
  return undefined;
}

/** The schema of an {@link AiEndpoint}, such as in a device's configuration. */
export const AiEndpointSchema = v.strictObject({
  url: v.pipe(
    v.string(),
    v.check(
      (url) => urlProblem(url) === undefined,
      (issue) => urlProblem(String(issue.input)) ?? "the URL of an endpoint isn't valid",
    ),
  ),
  versionPrefix: v.optional(v.boolean()),
  direct: v.optional(v.boolean()),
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
 * A description with its API's version prefix, unless the API has none or the path is absolute,
 * such as a polling URL that the vendor gave.
 *
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#version-prefixes-in-the-descriptions-of-requests
 */
export function prefixed(http: AiHttpRequest, prefix: string | undefined): AiHttpRequest {
  if (prefix === undefined || isAbsolute(http.path)) return http;
  const { method, ...rest } = http;
  return { method, prefix, ...rest };
}

/** An endpoint that fits its schema, from a URL or an endpoint. */
function endpointOf(endpoint: string | AiEndpoint): AiEndpoint {
  const result = v.safeParse(
    AiEndpointSchema,
    typeof endpoint === "string" ? { url: endpoint } : endpoint,
  );
  if (result.success) return result.output;
  const issue = result.issues[0];
  // A check's message is urlProblem's, which never repeats the URL.
  throw invalid(
    issue.type === "check"
      ? issue.message
      : `an endpoint is a URL or { url, versionPrefix?, direct? }: ${issue.message}`,
    {},
  );
}

/** A path and its query, without the "?". */
function splitQuery(path: string): [string, string] {
  const at = path.indexOf("?");
  return at === -1 ? [path, ""] : [path.slice(0, at), path.slice(at + 1)];
}

/** The decoded name of a parameter of a query, or the name as written when it doesn't decode. */
function parameterName(piece: string): string {
  const name = piece.split("=", 1)[0] ?? "";
  try {
    return decodeURIComponent(name.replaceAll("+", " "));
  } catch {
    // A name with a broken escape compares as it is written.
    return name;
  }
}

/**
 * The parameters of `first`, then those of `second`, which replace the parameters of `first` of
 * the same name; each as it is written, so that no value is encoded again.
 */
function mergeQueries(first: string, second: string): string {
  const pieces = (query: string) => query.split("&").filter((piece) => piece !== "");
  const later = pieces(second);
  const names = new Set(later.map(parameterName));
  return [...pieces(first).filter((piece) => !names.has(parameterName(piece))), ...later].join("&");
}

/**
 * The URL of a request with a relative path: the endpoint's URL, then the description's prefix
 * unless the endpoint says otherwise, then the path, appended as text and never resolved; with
 * `direct`, the endpoint's URL alone. The query holds the URL's parameters, then the path's.
 *
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#the-urls-that-torequest-takes
 */
function joinUrl(endpoint: AiEndpoint, http: AiHttpRequest): string {
  const url = new URL(endpoint.url);
  const [path, query] = splitQuery(http.path);
  let href = url.origin + url.pathname;
  if (endpoint.direct !== true) {
    href = href.replace(/\/+$/, "");
    if (endpoint.versionPrefix !== false && http.prefix !== undefined) href += http.prefix;
    href += path;
  }
  const merged = mergeQueries(url.search.slice(1), query);
  return merged === "" ? href : `${href}?${merged}`;
}

/**
 * Makes a `Request` for `fetch` from a description, sent to an endpoint.
 *
 * @param endpoint The URL of the API, such as `https://api.openai.com` or a gateway's
 *   `https://example/api`; or an {@link AiEndpoint}, which also says whether the URL gets the
 *   description's version prefix, `true` by default, and whether it is the request's whole URL,
 *   `false` by default.
 * @param http The description.
 * @param init Headers to add, such as credentials, and the `signal`; the description's headers
 *   come first, and `init`'s replace them.
 * @returns The request, which never follows a redirect.
 * @throws RackError `AI_INVALID` for an endpoint or a description that doesn't fit, a URL that
 *   isn't `http` or `https` or holds a user name, a password, or a fragment, or an absolute path
 *   on a host that the API doesn't use.
 */
export function toRequest(
  endpoint: string | AiEndpoint,
  http: AiHttpRequest,
  init: RequestInit = {},
): Request {
  const target = endpointOf(endpoint);
  const result = v.safeParse(AiHttpRequestSchema, http);
  if (!result.success) {
    // The keys say where, without repeating values, which may be anything a caller put there.
    const where = (result.issues[0].path ?? []).map((item) => String(item.key)).join(".");
    throw invalid(
      `the HTTP request doesn't fit its description${where === "" ? "" : ` at ${where}`}`,
      { path: where },
    );
  }
  if (http.body !== undefined && http.multipart !== undefined) {
    throw invalid("an HTTP request has a JSON body or a multipart body, not both", {});
  }
  let url: string;
  if (isAbsolute(http.path)) {
    if (!allowedUrl(http.path, target.url)) {
      throw invalid(`the request may not go to ${http.path}: it isn't a host of the API`, {
        path: http.path,
      });
    }
    url = http.path;
  } else {
    if (!http.path.startsWith("/")) {
      throw invalid(`a path below the endpoint's URL starts with "/": ${http.path}`, {
        path: http.path,
      });
    }
    url = joinUrl(target, http);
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
  try {
    return new Request(url, {
      ...init,
      method: http.method,
      headers,
      body,
      redirect: "error",
    });
  } catch (error) {
    // The endpoint and the description fit their schemas; what remains is a path that no URL can
    // hold, or a method that can't carry a body. The URL holds no credentials, as checked above.
    const reason = error instanceof Error ? error.message : String(error);
    throw invalid(`the description doesn't make a request: ${reason}`, { path: http.path });
  }
}

/** Options of {@link fromRequest} and {@link fromResponse}. */
export interface HttpReadOptions {
  /** The most bytes of the body to read: 64 MiB by default. */
  maxBytes?: number;
}

/**
 * Reads a body whole, failing beyond its bound.
 *
 * @param body The body, or `null` for none.
 * @param maxBytes The most bytes to read.
 * @returns The bytes.
 * @throws RackError `AI_LIMIT` beyond `maxBytes`, after cancelling the body; `AI_INVALID` for a
 *   bound that isn't a positive integer.
 */
export async function readBody(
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
