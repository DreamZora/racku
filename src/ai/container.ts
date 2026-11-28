/**
 * The container of `racku/ai`: each value of a form as a MessagePack envelope,
 * `{ "racku.ai": 1, kind, value }`, validated against its kind's schema both ways, and streams of
 * such envelopes.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-container
 */
import type * as v from "valibot";
import { AgentStateSchema } from "./agent/form.ts";
import { ChatRequestSchema, ChatResponseSchema, ChatStreamEventSchema } from "./chat/form.ts";
import { AiErrorSchema, check, invalid, isRecord } from "./common.ts";
import { DecisionRequestSchema, DecisionResponseSchema } from "./decision/form.ts";
import { GenerationRequestSchema, GenerationTaskSchema } from "./generation/form.ts";
import { type CodecLimits, decode, encode, FrameDecoder } from "./msgpack.ts";

/** The version of the container and of the forms. */
export const CONTAINER_VERSION = 1;

const KINDS = {
  "chat.request": ChatRequestSchema,
  "chat.response": ChatResponseSchema,
  "chat.event": ChatStreamEventSchema,
  // @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
  "generation.request": GenerationRequestSchema,
  "generation.task": GenerationTaskSchema,
  // @decision .agents/decisions/261128_064409-ai-decision-formats.md#the-connector
  "decision.request": DecisionRequestSchema,
  "decision.response": DecisionResponseSchema,
  // @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-state
  "agent.state": AgentStateSchema,
  error: AiErrorSchema,
} satisfies Record<string, v.GenericSchema<unknown, unknown>>;

/** The kinds of values that the container holds. */
export type AiKind = keyof typeof KINDS;

/** Every kind, in the order of the reference. */
export const AI_KINDS = Object.keys(KINDS) as AiKind[];

function schemaOf(kind: string): v.GenericSchema<unknown, unknown> {
  if (!Object.hasOwn(KINDS, kind)) {
    throw invalid(`"${kind}" isn't a kind of the container; the kinds are ${AI_KINDS.join(", ")}`, {
      kind,
    });
  }
  return KINDS[kind as AiKind] as v.GenericSchema<unknown, unknown>;
}

/**
 * Packs a value of a form into the container.
 *
 * @param kind The value's kind, such as `chat.request`.
 * @param value The value, which must fit the kind's schema.
 * @param limits The bounds: 64 MiB and a depth of 100 by default.
 * @returns The MessagePack bytes of the envelope.
 * @throws RackError `AI_INVALID` for an unknown kind or a value that doesn't fit, `AI_LIMIT` beyond
 *   a bound.
 */
export function pack(kind: AiKind, value: unknown, limits?: CodecLimits): Uint8Array {
  check(schemaOf(kind), value, `the ${kind}`);
  return encode({ "racku.ai": CONTAINER_VERSION, kind, value }, limits);
}

function open(envelope: unknown, kind: AiKind | undefined): { kind: AiKind; value: unknown } {
  if (!isRecord(envelope) || Object.keys(envelope).length !== 3 || !("value" in envelope)) {
    throw invalid("the bytes don't hold an envelope of racku/ai", {});
  }
  const version = envelope["racku.ai"];
  if (version !== CONTAINER_VERSION) {
    throw invalid(
      `the envelope is of version ${String(version)}; this racku reads version ${CONTAINER_VERSION}`,
      {
        version,
      },
    );
  }
  if (typeof envelope.kind !== "string") throw invalid("the envelope names no kind", {});
  const schema = schemaOf(envelope.kind);
  if (kind !== undefined && envelope.kind !== kind) {
    throw invalid(`the envelope holds a ${envelope.kind}, not a ${kind}`, {
      kind: envelope.kind,
      expected: kind,
    });
  }
  check(schema, envelope.value, `the ${envelope.kind}`);
  return { kind: envelope.kind as AiKind, value: envelope.value };
}

/**
 * Unpacks a value of a form from the container.
 *
 * @param bytes The MessagePack bytes of one envelope.
 * @param kind The kind the bytes must hold, if known.
 * @param limits The bounds: 64 MiB and a depth of 100 by default.
 * @returns The kind and the value, validated against the kind's schema.
 * @throws RackError `AI_INVALID` for bytes that aren't an envelope of this version and kind, or a
 *   value that doesn't fit; `AI_LIMIT` beyond a bound.
 */
export function unpack(
  bytes: Uint8Array,
  kind?: AiKind,
  limits?: CodecLimits,
): { kind: AiKind; value: unknown } {
  return open(decode(bytes, limits), kind);
}

/**
 * A stream that packs values of one kind, one envelope after another.
 *
 * @param kind The kind of every value.
 * @param limits The bounds of each value.
 * @returns A `TransformStream` from values to bytes.
 */
export function packStream(
  kind: AiKind,
  limits?: CodecLimits,
): TransformStream<unknown, Uint8Array> {
  schemaOf(kind);
  return new TransformStream({
    transform(value, controller) {
      controller.enqueue(pack(kind, value, limits));
    },
  });
}

/**
 * A stream that unpacks envelopes from bytes split anywhere.
 *
 * @param kind The kind that every envelope must hold, if known.
 * @param limits The bounds of each value.
 * @returns A `TransformStream` from bytes to `{ kind, value }`; it fails with `AI_INVALID` when
 *   the bytes end inside an envelope.
 */
export function unpackStream(
  kind?: AiKind,
  limits?: CodecLimits,
): TransformStream<Uint8Array, { kind: AiKind; value: unknown }> {
  if (kind !== undefined) schemaOf(kind);
  const frames = new FrameDecoder(limits);
  return new TransformStream({
    transform(chunk, controller) {
      for (const envelope of frames.push(chunk)) controller.enqueue(open(envelope, kind));
    },
    flush() {
      frames.end();
    },
  });
}
