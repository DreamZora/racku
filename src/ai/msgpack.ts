/**
 * The MessagePack codec of the container of `racku/ai`: a strict subset of MessagePack, of nil,
 * booleans, integers, floats, strings, binaries, arrays, and maps with string keys, with bounds of
 * size and depth, and a decoder of frames in a byte stream whose work grows linearly.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-container
 */
import { define, invalid, limit } from "./common.ts";

/** Bounds of encoding and decoding. */
export interface CodecLimits {
  /** The most bytes of one value; 64 MiB by default. */
  maxBytes?: number;
  /** The most containers nested in one value; 100 by default. */
  maxDepth?: number;
}

/**
 * Bounds of decoding, with one that the options of `racku/ai` go on without: the connection between
 * two racks gives it, since a byte of the input can become an empty map that takes far more.
 *
 * @decision .agents/decisions/261226_183908-connected-racks.md#where-this-decision-changes-others
 */
export interface DecodeLimits extends CodecLimits {
  /** The most arrays and maps in one value; as many as its bytes hold by default. */
  maxContainers?: number;
}

/** The default bound of bytes of one value. */
export const MAX_BYTES = 64 * 1024 * 1024;
/** The default bound of containers nested in one value. */
export const MAX_DEPTH = 100;

const UTF8 = new TextEncoder();
// `ignoreBOM` keeps a leading U+FEFF, which belongs to the string.
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function bounds(limits: CodecLimits | undefined): { maxBytes: number; maxDepth: number } {
  const maxBytes = limits?.maxBytes ?? MAX_BYTES;
  const maxDepth = limits?.maxDepth ?? MAX_DEPTH;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw invalid("maxBytes must be a positive integer", { maxBytes });
  }
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw invalid("maxDepth must be an integer of 0 or more", { maxDepth });
  }
  return { maxBytes, maxDepth };
}

// --- Encoding ---------------------------------------------------------------------------------

class Writer {
  bytes = new Uint8Array(256);
  view = new DataView(this.bytes.buffer);
  length = 0;

  constructor(private readonly maxBytes: number) {}

  reserve(count: number): void {
    const needed = this.length + count;
    if (needed > this.maxBytes) {
      throw limit(`the value takes more than ${this.maxBytes} bytes`, {
        limit: "maxBytes",
        value: this.maxBytes,
      });
    }
    if (needed <= this.bytes.length) return;
    let size = this.bytes.length * 2;
    while (size < needed) size *= 2;
    const next = new Uint8Array(Math.min(size, Math.max(needed, this.maxBytes)));
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
    this.view = new DataView(next.buffer);
  }

  byte(value: number): void {
    this.reserve(1);
    this.bytes[this.length++] = value;
  }

  head(type: number, size: 1 | 2 | 4, value: number): void {
    this.reserve(1 + size);
    this.bytes[this.length] = type;
    if (size === 1) this.view.setUint8(this.length + 1, value);
    else if (size === 2) this.view.setUint16(this.length + 1, value);
    else this.view.setUint32(this.length + 1, value);
    this.length += 1 + size;
  }

  raw(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.bytes.set(bytes, this.length);
    this.length += bytes.length;
  }
}

function where(path: readonly (string | number)[]): string {
  let text = "value";
  for (const segment of path) text += typeof segment === "number" ? `[${segment}]` : `.${segment}`;
  return text;
}

function writeNumber(writer: Writer, value: number, path: readonly (string | number)[]): void {
  if (!Number.isFinite(value))
    throw invalid(`${where(path)} is not a finite number`, { path: where(path) });
  if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
    writer.reserve(9);
    writer.bytes[writer.length] = 0xcb;
    writer.view.setFloat64(writer.length + 1, value);
    writer.length += 9;
    return;
  }
  if (value >= 0) {
    if (value < 0x80) writer.byte(value);
    else if (value < 0x100) writer.head(0xcc, 1, value);
    else if (value < 0x10000) writer.head(0xcd, 2, value);
    else if (value < 0x100000000) writer.head(0xce, 4, value);
    else {
      writer.reserve(9);
      writer.bytes[writer.length] = 0xcf;
      writer.view.setUint32(writer.length + 1, Math.floor(value / 0x100000000));
      writer.view.setUint32(writer.length + 5, value >>> 0);
      writer.length += 9;
    }
    return;
  }
  if (value >= -32) writer.byte(value & 0xff);
  else if (value >= -0x80) {
    writer.reserve(2);
    writer.bytes[writer.length] = 0xd0;
    writer.view.setInt8(writer.length + 1, value);
    writer.length += 2;
  } else if (value >= -0x8000) {
    writer.reserve(3);
    writer.bytes[writer.length] = 0xd1;
    writer.view.setInt16(writer.length + 1, value);
    writer.length += 3;
  } else if (value >= -0x80000000) {
    writer.reserve(5);
    writer.bytes[writer.length] = 0xd2;
    writer.view.setInt32(writer.length + 1, value);
    writer.length += 5;
  } else {
    writer.reserve(9);
    writer.bytes[writer.length] = 0xd3;
    writer.view.setBigInt64(writer.length + 1, BigInt(value));
    writer.length += 9;
  }
}

function writeString(writer: Writer, value: string, path: readonly (string | number)[]): void {
  if (!value.isWellFormed()) {
    throw invalid(`${where(path)} holds a lone surrogate, which UTF-8 can't encode`, {
      path: where(path),
    });
  }
  const bytes = UTF8.encode(value);
  const length = bytes.length;
  if (length < 32) writer.byte(0xa0 | length);
  else if (length < 0x100) writer.head(0xd9, 1, length);
  else if (length < 0x10000) writer.head(0xda, 2, length);
  else writer.head(0xdb, 4, length);
  writer.raw(bytes);
}

function writeValue(
  writer: Writer,
  value: unknown,
  depth: number,
  maxDepth: number,
  path: (string | number)[],
): void {
  if (value === null || value === undefined) {
    writer.byte(0xc0);
    return;
  }
  switch (typeof value) {
    case "boolean":
      writer.byte(value ? 0xc3 : 0xc2);
      return;
    case "number":
      writeNumber(writer, value, path);
      return;
    case "string":
      writeString(writer, value, path);
      return;
    case "object":
      break;
    default:
      throw invalid(`${where(path)} is a ${typeof value}, which the container can't hold`, {
        path: where(path),
      });
  }
  if (value instanceof Uint8Array) {
    const length = value.length;
    if (length < 0x100) writer.head(0xc4, 1, length);
    else if (length < 0x10000) writer.head(0xc5, 2, length);
    else writer.head(0xc6, 4, length);
    writer.raw(value);
    return;
  }
  if (depth >= maxDepth) {
    throw limit(`${where(path)} nests more than ${maxDepth} containers`, {
      limit: "maxDepth",
      value: maxDepth,
    });
  }
  if (Array.isArray(value)) {
    const length = value.length;
    if (length < 16) writer.byte(0x90 | length);
    else if (length < 0x10000) writer.head(0xdc, 2, length);
    else writer.head(0xdd, 4, length);
    for (let index = 0; index < length; index++) {
      path.push(index);
      writeValue(writer, value[index], depth + 1, maxDepth, path);
      path.pop();
    }
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const name = (value as { constructor?: { name?: string } }).constructor?.name ?? "an object";
    throw invalid(`${where(path)} is an instance of ${name}, which the container can't hold`, {
      path: where(path),
    });
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined);
  const count = keys.length;
  if (count < 16) writer.byte(0x80 | count);
  else if (count < 0x10000) writer.head(0xde, 2, count);
  else writer.head(0xdf, 4, count);
  for (const key of keys) {
    writeString(writer, key, path);
    path.push(key);
    writeValue(writer, record[key], depth + 1, maxDepth, path);
    path.pop();
  }
}

/**
 * Encodes a value as MessagePack.
 *
 * @param value Plain data: `null`, booleans, finite numbers, well-formed strings, `Uint8Array`s,
 *   arrays, and plain objects of them. `undefined` leaves a key out of a map, and is nil in an
 *   array.
 * @param limits The bounds of the value.
 * @returns The bytes.
 * @throws RackError `AI_INVALID` for anything else, and `AI_LIMIT` beyond a bound.
 */
export function encode(value: unknown, limits?: CodecLimits): Uint8Array {
  const { maxBytes, maxDepth } = bounds(limits);
  const writer = new Writer(maxBytes);
  writeValue(writer, value, 0, maxDepth, []);
  return writer.bytes.slice(0, writer.length);
}

// --- Decoding ---------------------------------------------------------------------------------

class Reader {
  position = 0;
  /** The entries that the open containers still wait for, each of which takes at least one byte. */
  private owed = 0;
  /** The arrays and maps read so far. */
  private containers = 0;
  private readonly view: DataView;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly maxDepth: number,
    private readonly maxContainers: number,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private short(): never {
    throw invalid(`the bytes end inside a value, at byte ${this.position}`, {
      offset: this.position,
    });
  }

  private need(count: number): void {
    if (this.bytes.length - this.position < count) this.short();
  }

  private u8(): number {
    this.need(1);
    return this.bytes[this.position++] as number;
  }

  private u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.position);
    this.position += 2;
    return value;
  }

  private u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.position);
    this.position += 4;
    return value;
  }

  private float(size: 4 | 8): number {
    this.need(size);
    const at = this.position;
    const value = size === 4 ? this.view.getFloat32(at) : this.view.getFloat64(at);
    this.position += size;
    if (!Number.isFinite(value)) {
      throw invalid(`the float at byte ${at} isn't finite`, { offset: at });
    }
    return value;
  }

  private unsafe(at: number): never {
    throw invalid(`the integer at byte ${at} is beyond ±2^53 − 1`, { offset: at });
  }

  private u64(): number {
    const at = this.position - 1;
    const high = this.u32();
    const low = this.u32();
    if (high > 0x1fffff) this.unsafe(at);
    return high * 0x100000000 + low;
  }

  private i64(): number {
    const at = this.position - 1;
    this.need(8);
    const value = this.view.getBigInt64(this.position);
    this.position += 8;
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      this.unsafe(at);
    }
    return Number(value);
  }

  private string(length: number): string {
    const at = this.position;
    this.need(length);
    this.position += length;
    try {
      return STRICT_UTF8.decode(this.bytes.subarray(at, at + length));
    } catch {
      throw invalid(`the string at byte ${at} isn't valid UTF-8`, { offset: at });
    }
  }

  private binary(length: number): Uint8Array {
    const at = this.position;
    this.need(length);
    this.position += length;
    // A copy, so that the value doesn't keep the input's buffer alive. The `slice()` of a `Buffer`
    // would share its memory.
    return new Uint8Array(this.bytes.subarray(at, at + length));
  }

  private open(count: number, perEntry: number, depth: number): void {
    if (depth >= this.maxDepth) {
      throw limit(`the value nests more than ${this.maxDepth} containers`, {
        limit: "maxDepth",
        value: this.maxDepth,
      });
    }
    if (++this.containers > this.maxContainers) {
      throw limit(`the value holds more than ${this.maxContainers} arrays and maps`, {
        limit: "maxContainers",
        value: this.maxContainers,
      });
    }
    // Each entry takes at least one byte, so counts that together go beyond the bytes left can't be
    // true. Checked one by one, a few nested heads would each allocate for all of those bytes.
    this.owed += count * perEntry;
    if (this.owed > this.bytes.length - this.position) this.short();
  }

  private array(count: number, depth: number): unknown[] {
    this.open(count, 1, depth);
    const result: unknown[] = new Array(count);
    for (let index = 0; index < count; index++) {
      this.owed--;
      result[index] = this.value(depth + 1);
    }
    return result;
  }

  private map(count: number, depth: number): Record<string, unknown> {
    this.open(count, 2, depth);
    const result: Record<string, unknown> = {};
    for (let index = 0; index < count; index++) {
      const at = this.position;
      this.owed--;
      const key = this.value(depth + 1);
      if (typeof key !== "string") {
        throw invalid(`the map key at byte ${at} isn't a string`, { offset: at });
      }
      if (Object.hasOwn(result, key)) {
        throw invalid(`the map key "${key}" at byte ${at} appears twice`, { offset: at });
      }
      this.owed--;
      define(result, key, this.value(depth + 1));
    }
    return result;
  }

  value(depth: number): unknown {
    const at = this.position;
    const type = this.u8();
    if (type < 0x80) return type;
    if (type >= 0xe0) return type - 0x100;
    if (type < 0x90) return this.map(type & 0x0f, depth);
    if (type < 0xa0) return this.array(type & 0x0f, depth);
    if (type < 0xc0) return this.string(type & 0x1f);
    switch (type) {
      case 0xc0:
        return null;
      case 0xc2:
        return false;
      case 0xc3:
        return true;
      case 0xc4:
        return this.binary(this.u8());
      case 0xc5:
        return this.binary(this.u16());
      case 0xc6:
        return this.binary(this.u32());
      case 0xca:
        return this.float(4);
      case 0xcb:
        return this.float(8);
      case 0xcc:
        return this.u8();
      case 0xcd:
        return this.u16();
      case 0xce:
        return this.u32();
      case 0xcf:
        return this.u64();
      case 0xd0: {
        this.need(1);
        const value = this.view.getInt8(this.position);
        this.position += 1;
        return value;
      }
      case 0xd1: {
        this.need(2);
        const value = this.view.getInt16(this.position);
        this.position += 2;
        return value;
      }
      case 0xd2: {
        this.need(4);
        const value = this.view.getInt32(this.position);
        this.position += 4;
        return value;
      }
      case 0xd3:
        return this.i64();
      case 0xd9:
        return this.string(this.u8());
      case 0xda:
        return this.string(this.u16());
      case 0xdb:
        return this.string(this.u32());
      case 0xdc:
        return this.array(this.u16(), depth);
      case 0xdd:
        return this.array(this.u32(), depth);
      case 0xde:
        return this.map(this.u16(), depth);
      case 0xdf:
        return this.map(this.u32(), depth);
      default:
        throw invalid(
          `the byte 0x${type.toString(16)} at byte ${at} starts a type that the container doesn't hold`,
          { offset: at },
        );
    }
  }
}

/**
 * Decodes one MessagePack value.
 *
 * @param bytes The bytes, which must hold exactly one value.
 * @param limits The bounds of the value.
 * @returns The value: `null`, booleans, numbers, strings, `Uint8Array` copies, arrays, and plain
 *   objects.
 * @throws RackError `AI_INVALID` for bytes outside the container's subset, input that ends early
 *   or goes on after the value, and `AI_LIMIT` beyond a bound.
 */
export function decode(bytes: Uint8Array, limits?: DecodeLimits): unknown {
  const { maxBytes, maxDepth } = bounds(limits);
  if (bytes.length > maxBytes) {
    throw limit(`the value takes more than ${maxBytes} bytes`, {
      limit: "maxBytes",
      value: maxBytes,
    });
  }
  const reader = new Reader(bytes, maxDepth, limits?.maxContainers ?? Number.POSITIVE_INFINITY);
  const value = reader.value(0);
  if (reader.position !== bytes.length) {
    throw invalid(`${bytes.length - reader.position} bytes follow the value`, {
      offset: reader.position,
    });
  }
  return value;
}

// --- Frames in a stream -----------------------------------------------------------------------

/** The size of the head of each type byte, and the payload it announces: 0 for none. */
function headOf(type: number): { size: number; payload: "none" | 1 | 2 | 4; entries?: 1 | 2 } {
  if (type < 0x80 || type >= 0xe0) return { size: 1, payload: "none" };
  if (type < 0x90) return { size: 1, payload: "none", entries: 2 };
  if (type < 0xa0) return { size: 1, payload: "none", entries: 1 };
  if (type < 0xc0) return { size: 1, payload: "none" };
  switch (type) {
    case 0xc0:
    case 0xc2:
    case 0xc3:
      return { size: 1, payload: "none" };
    case 0xc4:
    case 0xd9:
      return { size: 2, payload: 1 };
    case 0xc5:
    case 0xda:
      return { size: 3, payload: 2 };
    case 0xc6:
    case 0xdb:
      return { size: 5, payload: 4 };
    case 0xca:
      return { size: 5, payload: "none" };
    case 0xcb:
      return { size: 9, payload: "none" };
    case 0xcc:
    case 0xd0:
      return { size: 2, payload: "none" };
    case 0xcd:
    case 0xd1:
      return { size: 3, payload: "none" };
    case 0xce:
    case 0xd2:
      return { size: 5, payload: "none" };
    case 0xcf:
    case 0xd3:
      return { size: 9, payload: "none" };
    case 0xdc:
      return { size: 3, payload: 2, entries: 1 };
    case 0xdd:
      return { size: 5, payload: 4, entries: 1 };
    case 0xde:
      return { size: 3, payload: 2, entries: 2 };
    case 0xdf:
      return { size: 5, payload: 4, entries: 2 };
    default:
      return { size: 0, payload: "none" };
  }
}

/**
 * Decodes consecutive MessagePack values from bytes that arrive in pieces, split anywhere.
 *
 * It finds where each value ends by walking its heads once, and resumes where it stopped when
 * more bytes come, so its work grows linearly with its input; it decodes a value once it is whole.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-container
 */
export class FrameDecoder {
  private buffer = new Uint8Array(0);
  private length = 0;
  /** Where the current frame starts in the buffer. */
  private start = 0;
  /** How far the scan of the current frame has come. */
  private scanned = 0;
  /** Payload bytes still to pass. */
  private skip = 0;
  /** The entries left in each open container. */
  private readonly open: number[] = [];
  private readonly maxBytes: number;
  private readonly maxDepth: number;

  /** @param limits The bounds of one value. */
  constructor(limits?: CodecLimits) {
    ({ maxBytes: this.maxBytes, maxDepth: this.maxDepth } = bounds(limits));
  }

  /**
   * Takes more bytes.
   *
   * @param chunk The bytes.
   * @returns The values that are whole now.
   * @throws RackError `AI_INVALID` for bytes outside the subset, `AI_LIMIT` for a frame that passes
   *   a bound before it ends.
   */
  push(chunk: Uint8Array): unknown[] {
    this.append(chunk);
    const values: unknown[] = [];
    for (;;) {
      const end = this.scan();
      if (end === undefined) break;
      values.push(
        decode(this.buffer.subarray(this.start, end), {
          maxBytes: this.maxBytes,
          maxDepth: this.maxDepth,
        }),
      );
      this.start = end;
      this.scanned = end;
    }
    this.compact();
    return values;
  }

  /**
   * Ends the input.
   *
   * @throws RackError `AI_INVALID` when the bytes ended inside a frame.
   */
  end(): void {
    if (this.length > this.start) {
      throw invalid(
        `the stream ended inside a frame, after ${this.length - this.start} of its bytes`,
        {
          offset: this.length - this.start,
        },
      );
    }
  }

  private append(chunk: Uint8Array): void {
    const needed = this.length + chunk.length;
    if (needed > this.buffer.length) {
      let size = Math.max(this.buffer.length * 2, 1024);
      while (size < needed) size *= 2;
      const next = new Uint8Array(size);
      next.set(this.buffer.subarray(0, this.length));
      this.buffer = next;
    }
    this.buffer.set(chunk, this.length);
    this.length = needed;
  }

  /** Moves the bytes of the frame that hasn't ended to the front of the buffer. */
  private compact(): void {
    if (this.start === 0) return;
    this.buffer.copyWithin(0, this.start, this.length);
    this.length -= this.start;
    this.scanned -= this.start;
    this.start = 0;
  }

  private tooBig(): never {
    throw limit(`a frame takes more than ${this.maxBytes} bytes`, {
      limit: "maxBytes",
      value: this.maxBytes,
    });
  }

  /** One value ended; reports whether the frame did. */
  private ended(): boolean {
    while (this.open.length > 0) {
      const last = this.open.length - 1;
      const left = (this.open[last] as number) - 1;
      if (left > 0) {
        this.open[last] = left;
        return false;
      }
      this.open.pop();
    }
    return true;
  }

  /** Scans on from where it stopped; returns the end of the frame once it is whole. */
  private scan(): number | undefined {
    const view = new DataView(this.buffer.buffer, 0, this.length);
    for (;;) {
      if (this.skip > 0) {
        const step = Math.min(this.skip, this.length - this.scanned);
        this.scanned += step;
        this.skip -= step;
        if (this.skip > 0) return undefined;
        if (this.ended()) return this.scanned;
        continue;
      }
      if (this.scanned >= this.length) return undefined;
      const type = this.buffer[this.scanned] as number;
      const head = headOf(type);
      if (head.size === 0) {
        throw invalid(
          `the byte 0x${type.toString(16)} starts a type that the container doesn't hold`,
          { offset: this.scanned - this.start },
        );
      }
      if (this.scanned + head.size > this.length) return undefined;
      let count: number;
      if (head.payload === "none") {
        count =
          type >= 0xa0 && type < 0xc0 ? type & 0x1f : type < 0xa0 && type >= 0x80 ? type & 0x0f : 0;
      } else if (head.payload === 1) count = view.getUint8(this.scanned + 1);
      else if (head.payload === 2) count = view.getUint16(this.scanned + 1);
      else count = view.getUint32(this.scanned + 1);
      this.scanned += head.size;
      const used = this.scanned - this.start;
      if (used > this.maxBytes) this.tooBig();
      if (head.entries !== undefined) {
        const entries = count * head.entries;
        if (used + entries > this.maxBytes) this.tooBig();
        if (entries === 0) {
          if (this.ended()) return this.scanned;
          continue;
        }
        if (this.open.length >= this.maxDepth) {
          throw limit(`a frame nests more than ${this.maxDepth} containers`, {
            limit: "maxDepth",
            value: this.maxDepth,
          });
        }
        this.open.push(entries);
        continue;
      }
      if (used + count > this.maxBytes) this.tooBig();
      if (count > 0) {
        this.skip = count;
        continue;
      }
      if (this.ended()) return this.scanned;
    }
  }
}
