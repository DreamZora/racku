/**
 * Server-sent events, read from bytes and written to bytes, after the WHATWG definition of
 * `text/event-stream`, with a bound on the size of one event.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#streams
 */
import { invalid, limit } from "./common.ts";

/** One server-sent event. */
export interface SseEvent {
  /** The event's type, from its `event:` line. */
  event?: string;
  /** Its data: the values of its `data:` lines, joined with line feeds. */
  data: string;
  /** Its id, from an `id:` line of the event itself. */
  id?: string;
  /** The reconnection time it asks for, in milliseconds. */
  retry?: number;
}

/** Options of {@link SseReader}. */
export interface SseReadOptions {
  /** The most bytes of one event, its line ends included; 64 MiB by default. */
  maxEventBytes?: number;
}

/** The default bound of one event. */
export const MAX_EVENT_BYTES = 64 * 1024 * 1024;

const LF = 0x0a;
const CR = 0x0d;
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Reads server-sent events from bytes that arrive in pieces, split anywhere.
 *
 * Lines end with LF, CR, or CRLF; lines that start with `:` are comments; `data:` lines join with
 * line feeds; and an event whose data is empty isn't dispatched. An event that the stream cuts off
 * before its blank line is discarded, as the definition says.
 */
export class SseReader {
  private readonly maxEventBytes: number;
  private pieces: Uint8Array[] = [];
  private lineBytes = 0;
  private eventBytes = 0;
  private afterCr = false;
  private started = false;
  private head = new Uint8Array(0);
  private type: string | undefined;
  private data: string[] = [];
  private id: string | undefined;
  private retry: number | undefined;

  /** @param options The bound of one event. */
  constructor(options: SseReadOptions = {}) {
    this.maxEventBytes = options.maxEventBytes ?? MAX_EVENT_BYTES;
    if (!Number.isSafeInteger(this.maxEventBytes) || this.maxEventBytes < 1) {
      throw invalid("maxEventBytes must be a positive integer", {
        maxEventBytes: this.maxEventBytes,
      });
    }
  }

  /**
   * Takes more bytes.
   *
   * @param chunk The bytes, or text.
   * @returns The events that are whole now.
   * @throws RackError `AI_LIMIT` for an event larger than the bound.
   */
  push(chunk: Uint8Array | string): SseEvent[] {
    let bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
    const events: SseEvent[] = [];
    if (!this.started) {
      // A byte order mark may arrive split across chunks: hold its first bytes until it is whole.
      const head = new Uint8Array(this.head.length + bytes.length);
      head.set(this.head);
      head.set(bytes, this.head.length);
      const bom = [0xef, 0xbb, 0xbf];
      const prefix = head.length < 3 && head.every((byte, index) => byte === bom[index]);
      if (prefix) {
        this.head = head;
        return events;
      }
      this.started = true;
      this.head = new Uint8Array(0);
      bytes = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? head.subarray(3) : head;
    }
    let from = 0;
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index];
      if (byte !== LF && byte !== CR) continue;
      if (byte === LF && this.afterCr && index === from && this.lineBytes === 0) {
        // The LF of a CRLF whose CR ended the previous piece.
        this.afterCr = false;
        from = index + 1;
        continue;
      }
      this.take(bytes.subarray(from, index));
      this.line(events);
      this.count(1);
      this.afterCr = byte === CR;
      if (byte === CR && bytes[index + 1] === LF) {
        index++;
        this.count(1);
        this.afterCr = false;
      }
      from = index + 1;
    }
    if (from < bytes.length) {
      this.afterCr = false;
      this.take(bytes.subarray(from));
    }
    return events;
  }

  /**
   * Ends the input. An event without its blank line is discarded.
   *
   * @returns No events; the definition dispatches nothing at the end of a stream.
   */
  end(): SseEvent[] {
    this.pieces = [];
    this.lineBytes = 0;
    this.eventBytes = 0;
    this.reset();
    return [];
  }

  private count(bytes: number): void {
    this.eventBytes += bytes;
    if (this.eventBytes > this.maxEventBytes) {
      throw limit(`an event takes more than ${this.maxEventBytes} bytes`, {
        limit: "maxEventBytes",
        value: this.maxEventBytes,
      });
    }
  }

  private take(piece: Uint8Array): void {
    if (piece.length === 0) return;
    this.count(piece.length);
    // A copy, since who gave the chunk may use its memory again. The `slice()` of a `Buffer` isn't one.
    this.pieces.push(new Uint8Array(piece));
    this.lineBytes += piece.length;
  }

  private reset(): void {
    this.type = undefined;
    this.data = [];
    this.id = undefined;
    this.retry = undefined;
  }

  private line(events: SseEvent[]): void {
    let text = "";
    if (this.pieces.length === 1) text = UTF8.decode(this.pieces[0] as Uint8Array);
    else if (this.pieces.length > 1) {
      const joined = new Uint8Array(this.lineBytes);
      let at = 0;
      for (const piece of this.pieces) {
        joined.set(piece, at);
        at += piece.length;
      }
      text = UTF8.decode(joined);
    }
    this.pieces = [];
    this.lineBytes = 0;
    if (text === "") {
      if (this.data.length > 0) {
        const event: SseEvent = { data: this.data.join("\n") };
        if (this.type !== undefined && this.type !== "") event.event = this.type;
        if (this.id !== undefined) event.id = this.id;
        if (this.retry !== undefined) event.retry = this.retry;
        events.push(event);
      }
      this.reset();
      this.eventBytes = 0;
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        this.type = value;
        break;
      case "data":
        this.data.push(value);
        break;
      case "id":
        if (!value.includes("\0")) this.id = value;
        break;
      case "retry":
        if (/^\d+$/.test(value)) this.retry = Number(value);
        break;
      default:
        // The definition ignores other fields.
        break;
    }
  }
}

/**
 * Writes one event in `text/event-stream` form.
 *
 * @param event The event.
 * @returns Its lines, ending with a blank line.
 */
export function formatSse(event: SseEvent): string {
  let text = "";
  if (event.event !== undefined) text += `event: ${event.event}\n`;
  if (event.id !== undefined) text += `id: ${event.id}\n`;
  if (event.retry !== undefined) text += `retry: ${event.retry}\n`;
  for (const line of event.data.split(/\r\n|\r|\n/)) text += `data: ${line}\n`;
  return `${text}\n`;
}

/**
 * A `TransformStream` from the bytes of `text/event-stream` to its events.
 *
 * @param options The bound of one event.
 * @returns The stream.
 */
export function readSse(options?: SseReadOptions): TransformStream<Uint8Array, SseEvent> {
  const reader = new SseReader(options);
  return new TransformStream({
    transform(chunk, controller) {
      for (const event of reader.push(chunk)) controller.enqueue(event);
    },
    flush() {
      reader.end();
    },
  });
}

/**
 * A `TransformStream` from events to the bytes of `text/event-stream`.
 *
 * @returns The stream.
 */
export function writeSse(): TransformStream<SseEvent, Uint8Array> {
  const encoder = new TextEncoder();
  return new TransformStream({
    transform(event, controller) {
      controller.enqueue(encoder.encode(formatSse(event)));
    },
  });
}
