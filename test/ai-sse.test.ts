/**
 * Tests of the server-sent events of racku/ai: line ends, comments, data over several lines,
 * events split at every byte, the bound of one event, and the writer.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#streams
 */
import { describe, expect, test } from "bun:test";
import { formatSse, readSse, type SseEvent, SseReader, writeSse } from "../src/ai/sse.ts";
import type { RackError } from "../src/errors.ts";

const encoder = new TextEncoder();

function readAll(text: string, split?: number[]): SseEvent[] {
  const reader = new SseReader();
  const bytes = encoder.encode(text);
  const cuts = [0, ...(split ?? []), bytes.length];
  const events: SseEvent[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    events.push(...reader.push(bytes.subarray(cuts[i], cuts[i + 1])));
  }
  events.push(...reader.end());
  return events;
}

describe("reading server-sent events", () => {
  const stream =
    ": a comment\n" +
    'event: message_start\ndata: {"a":1}\n\n' +
    "data: first\r\ndata: second\r\n\r\n" +
    "event: ping\rdata: {}\r\r" +
    "id: 7\nretry: 1500\ndata:no space\n\n" +
    "event: empty\n\n" +
    "data: [DONE]\n\n";
  const expected: SseEvent[] = [
    { event: "message_start", data: '{"a":1}' },
    { data: "first\nsecond" },
    { event: "ping", data: "{}" },
    { id: "7", retry: 1500, data: "no space" },
    { data: "[DONE]" },
  ];

  test("events end at blank lines after LF, CR, or CRLF, and comments and empty events are skipped", () => {
    expect(readAll(stream)).toEqual(expected);
  });

  test("events split at every byte read the same", () => {
    const length = encoder.encode(stream).length;
    for (let at = 0; at <= length; at++) expect(readAll(stream, [at])).toEqual(expected);
    const bytes = encoder.encode(stream);
    const reader = new SseReader();
    const events: SseEvent[] = [];
    for (const byte of bytes) events.push(...reader.push(new Uint8Array([byte])));
    expect(events).toEqual(expected);
  });

  test("a chunk whose memory its owner uses again leaves what it brought, also in a Buffer", () => {
    for (const make of [
      (size: number) => new Uint8Array(size),
      (size: number) => Buffer.alloc(size),
    ]) {
      const reader = new SseReader();
      const chunk = make(6);
      const events: SseEvent[] = [];
      for (const text of ["data: ", "first ", "second", "\n\n    "]) {
        encoder.encodeInto(text, chunk);
        events.push(...reader.push(chunk));
      }
      expect(events).toEqual([{ data: "first second" }]);
    }
  });

  test("a byte order mark at the start is skipped, and multi-byte characters split across chunks stay whole", () => {
    const text = "﻿data: héllo wörld\n\n";
    const length = encoder.encode(text).length;
    for (let at = 0; at <= length; at++) {
      expect(readAll(text, [at])).toEqual([{ data: "héllo wörld" }]);
    }
  });

  test("an event that the stream cuts off before its blank line is discarded", () => {
    expect(readAll("data: one\n\ndata: cut")).toEqual([{ data: "one" }]);
  });

  test("an event larger than the bound fails with AI_LIMIT", () => {
    const reader = new SseReader({ maxEventBytes: 100 });
    expect(reader.push(`data: ${"x".repeat(50)}\n\n`)).toEqual([{ data: "x".repeat(50) }]);
    let code = "";
    try {
      reader.push(`data: ${"x".repeat(200)}`);
    } catch (error) {
      code = (error as RackError).code;
    }
    expect(code).toBe("AI_LIMIT");
  });
});

describe("writing server-sent events", () => {
  test("formatSse writes the fields of an event and a blank line, and reads back as it was", () => {
    const events: SseEvent[] = [
      { event: "content_block_delta", data: '{"type":"content_block_delta"}' },
      { data: "two\nlines" },
      { id: "9", retry: 10, data: "" },
    ];
    expect(formatSse(events[0] as SseEvent)).toBe(
      'event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n',
    );
    expect(readAll(events.map(formatSse).join(""))).toEqual(events);
  });

  test("readSse and writeSse are streams between bytes and events", async () => {
    const events: SseEvent[] = [{ event: "a", data: "1" }, { data: "2" }];
    const source = new ReadableStream<SseEvent>({
      start(controller) {
        for (const event of events) controller.enqueue(event);
        controller.close();
      },
    });
    const bytes = new Response(
      source.pipeThrough(writeSse()).pipeThrough(readSse()).pipeThrough(writeSse()),
    );
    expect(await bytes.text()).toBe("event: a\ndata: 1\n\ndata: 2\n\n");
  });
});
