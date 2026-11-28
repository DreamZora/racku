/**
 * Tests of the HTTP descriptions of racku/ai and their helpers: JSON, multipart, and bytes both
 * ways; credentials kept out; absolute URLs only on the API's hosts; no redirects; and the bound
 * of what the helpers read.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#http-requests-and-responses
 */
import { describe, expect, test } from "bun:test";
import { fromRequest, fromResponse, toRequest, toResponse } from "racku/ai";
import { RackError } from "../src/errors.ts";

async function codeOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

// @doc docs/reference/ai.md#http-requests-and-responses
describe("toRequest", () => {
  test("joins the base and the path, writes JSON, and adds the caller's headers", async () => {
    const request = toRequest(
      "https://api.openai.com/v1/",
      {
        method: "POST",
        path: "/images/generations",
        body: { prompt: "p" },
        headers: { accept: "application/json" },
      },
      { headers: { authorization: "Bearer k" } },
    );
    expect(request.url).toBe("https://api.openai.com/v1/images/generations");
    expect(request.method).toBe("POST");
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(request.headers.get("accept")).toBe("application/json");
    expect(request.headers.get("authorization")).toBe("Bearer k");
    expect(request.redirect).toBe("error");
    expect(await request.json()).toEqual({ prompt: "p" });
  });

  test("writes multipart parts as form data, files with their type and name", async () => {
    const request = toRequest("https://api.stability.ai/v2beta", {
      method: "POST",
      path: "/stable-image/generate/core",
      multipart: [
        { name: "prompt", value: "a lighthouse" },
        { name: "image", data: png, mediaType: "image/png", filename: "in.png" },
      ],
    });
    const form = await request.formData();
    expect(form.get("prompt")).toBe("a lighthouse");
    const file = form.get("image") as File;
    expect(file.type).toBe("image/png");
    expect(file.name).toBe("in.png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);
  });

  test("takes an absolute URL only on the base's host or on BFL's hosts, over https", async () => {
    const base = "https://api.bfl.ai/v1";
    const poll = (path: string) => () => toRequest(base, { method: "GET", path });
    expect(
      toRequest(base, { method: "GET", path: "https://api.eu2.bfl.ai/v1/get_result?id=1" }).url,
    ).toBe("https://api.eu2.bfl.ai/v1/get_result?id=1");
    expect(toRequest(base, { method: "GET", path: "https://api.bfl.ai/v1/x" }).url).toBe(
      "https://api.bfl.ai/v1/x",
    );
    expect(await codeOf(poll("https://evil.example/steal"))).toBe("AI_INVALID");
    expect(await codeOf(poll("http://api.eu2.bfl.ai/v1/get_result"))).toBe("AI_INVALID");
    expect(await codeOf(poll("https://bfl.ai.evil.example/x"))).toBe("AI_INVALID");
    expect(await codeOf(poll("relative/path"))).toBe("AI_INVALID");
  });
});

// @doc docs/reference/limits.md#rackuai
describe("fromRequest", () => {
  test("reads a JSON request, keeps protocol headers, and leaves credentials out", async () => {
    const http = await fromRequest(
      new Request("https://gateway.example/v1/images/generations?x=1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret",
          "x-key": "secret",
          "x-goog-api-key": "secret",
          cookie: "a=b",
          "x-runway-version": "2024-11-06",
        },
        body: JSON.stringify({ prompt: "p" }),
      }),
      { prefix: "/v1" },
    );
    expect(http).toEqual({
      method: "POST",
      path: "/images/generations?x=1",
      headers: { "content-type": "application/json", "x-runway-version": "2024-11-06" },
      body: { prompt: "p" },
    });
  });

  test("reads a multipart request into parts", async () => {
    const form = new FormData();
    form.append("prompt", "p");
    form.append("image[]", new Blob([png], { type: "image/png" }), "in.png");
    const http = await fromRequest(
      new Request("https://x.example/images/edits", { method: "POST", body: form }),
    );
    expect(http.multipart).toEqual([
      { name: "prompt", value: "p" },
      { name: "image[]", data: png, mediaType: "image/png", filename: "in.png" },
    ]);
  });

  test("fails beyond maxBytes, on JSON that isn't an object, and on other methods", async () => {
    const big = new Request("https://x.example/a", { method: "POST", body: "x".repeat(100) });
    expect(await codeOf(() => fromRequest(big, { maxBytes: 10 }))).toBe("AI_LIMIT");
    const text = new Request("https://x.example/a", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[1]",
    });
    expect(await codeOf(() => fromRequest(text))).toBe("AI_INVALID");
    expect(
      await codeOf(() => fromRequest(new Request("https://x.example/a", { method: "PUT" }))),
    ).toBe("AI_INVALID");
  });
});

describe("toResponse and fromResponse", () => {
  test("carry JSON and bytes, and leave cookies out", async () => {
    const json = await fromResponse(
      new Response(JSON.stringify({ id: "t" }), {
        status: 202,
        headers: { "content-type": "application/json; charset=utf-8", "set-cookie": "a=b" },
      }),
    );
    expect(json.status).toBe(202);
    expect(json.body).toEqual({ id: "t" });
    expect(json.headers?.["set-cookie"]).toBeUndefined();
    const bytes = await fromResponse(
      new Response(png, { headers: { "content-type": "image/png", "finish-reason": "SUCCESS" } }),
    );
    expect(bytes.body).toEqual(png);
    expect(bytes.headers?.["finish-reason"]).toBe("SUCCESS");
    const back = toResponse({ status: 200, body: { id: "t" } });
    expect(back.headers.get("content-type")).toBe("application/json");
    expect(await back.json()).toEqual({ id: "t" });
    const raw = toResponse({ status: 200, headers: { "content-type": "image/png" }, body: png });
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(png);
  });

  test("fail beyond maxBytes and on JSON that doesn't parse", async () => {
    const big = new Response("x".repeat(100), { headers: { "content-type": "text/plain" } });
    expect(await codeOf(() => fromResponse(big, { maxBytes: 10 }))).toBe("AI_LIMIT");
    const broken = new Response("{", { headers: { "content-type": "application/json" } });
    expect(await codeOf(() => fromResponse(broken))).toBe("AI_INVALID");
  });
});
