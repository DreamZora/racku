/**
 * What the chassis relays, the bridge and the host, do with each message that they send over the
 * channel between them: they walk it, and refuse by its kind one that holds a value that can't
 * cross a process, a string too long for Bun's IPC among them, or whose objects and keys reach
 * 2^22, which Bun's IPC lists one by one before it serializes the message, once the host has
 * dropped a log notice whose message passes the bound of a log entry's message; they take an
 * error of `send()` for a refusal, Bun's error for a message too large to serialize among them, a
 * closed channel, or a failure of their own; at the relay that sends a link's events over the
 * channel, they count the events that it sends and drops, and report each dropped one as taken;
 * and they word their own warnings, whose messages they cut and whose data they write as the
 * Worker host does its own, with each name that a warning holds, an event's or a device's, cut to
 * 1,024 characters.
 *
 * A relay reads the fields of a message that it passes on only to act on it: to refuse it, or to
 * drop the data of its error, it reads the message's kind, id, and stream, an event's name, a
 * reply's id, or an error's code and message, a `down` or a `drop` request's included, whose
 * message it cuts, and whose code it refuses, when they are too long to cross; to drop a log
 * notice whose message is too long, the notice's `op` and the length of its message; to count a
 * link's events, the kind of each message and the count of each `taken`. Every other message
 * passes unread, and its receiver checks it, as for `sled`. A message whose fields that a relay
 * reads to refuse it fail is dropped, with the relay's warning, and the relay goes on.
 *
 * An error that can't cross with its message still reaches its receiver, with its code and its
 * message cut: a relay's walk refuses a string of 2^28 characters or more, which its refusal cuts
 * to at most 1,024 characters, with the note of a cut message. A `down` or a `drop` request so cut
 * crosses when it passes the walk again, and gets `RACK_INVALID_CONFIG` otherwise. An error whose
 * code is that long gets the refusal of its message's kind instead, at once, in a failed result, a
 * stream's error or cancel, and a failed reply. Only a defect of racku's makes the code of a
 * failed answer, or of a `down` or a `drop` request, so long: the answer is dropped as malformed,
 * and the request gets `RACK_INVALID_CONFIG`, which the rack ignores, so that the boot that asked,
 * or the consumer's calls on the link, fail only at their timeouts.
 *
 * A relay has no rule for a log notice's data: the Worker host writes it as JSON text, which
 * crosses a process, and the relay reads none of it. A log notice has no refusal, so one that
 * can't cross, which only code that took the device's control port, or a defect of racku's,
 * posts, is dropped as malformed, with the host's warning for the control port. So is one whose
 * message has more than 16,384 characters, the bound that the Worker host cuts every message to
 * and that `isControlNotice()` checks: the host drops it before it walks or sends it, so that
 * nothing of it crosses.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_082430-chassis-form.md#bounds
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-is-checked-and-where
 * @decision .agents/decisions/261210_222556-worker-channels.md#what-a-failed-check-does
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261211_025602-chassis-details.md#bounds
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#the-rule-for-log-data
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-too-large-to-serialize
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
import { cutMessage, cutText, LOG_MESSAGE_MAX, type WireError, writeLogData } from "../errors.ts";
import type { LogNotice, Taken } from "../protocol.ts";
import type { StreamSlot } from "../streams.ts";
import {
  CROSSING_BOUNDS,
  type CrossingBounds,
  CUT_LOG_MESSAGE_MAX,
  crossing,
  inputError,
  MESSAGE_CUT,
  NAME_MAX,
  outputError,
  replyError,
  requestError,
} from "./wire.ts";

/** A relay: the bridge, in a Worker of the rack's process, or the host, on the child's main thread. */
export type RelaySide = "bridge" | "host";

/**
 * The channel and the direction of a message that a relay sends over its channel, with what the
 * errors of its refusals name: `where` holds the names of the place, in order and whole, such as
 * a device's and a port's, or a need's, which the errors cut, each to `NAME_MAX` characters, as
 * they word their messages, whatever names a device declares.
 * - `provider`: toward a provider, on the data channel from the rack or on a link from the
 *   consumer, which carry calls;
 * - `consumer`: toward a consumer, on the data channel to the rack or, with `link`, on a link from
 *   the provider, which carry results, and on a link events;
 * - `device`: the rack's requests and answers on the control port, toward the device's Worker
 *   host;
 * - `rack`: the replies and notices of the device's Worker host on the control port, toward the
 *   rack. `requested` names the request that a reply answers: its op, or for a hook, the hook's
 *   name, as the host forwarded it.
 *
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export type Lane =
  | { to: "provider"; where: readonly string[] }
  | { to: "consumer"; where: readonly string[]; link: boolean }
  | { to: "device"; where: readonly string[] }
  | { to: "rack"; requested: (id: number) => string | undefined };

/**
 * What a relay does with a message that it would send over its channel:
 * - `send`: it sends `message` over the channel, moving the buffers `x`, and posts `back` where
 *   the message came from. For a message that can cross, `message` is the message itself. For one
 *   that can't, it is the failure that replaces a result or a reply, the message without the data
 *   of its error, whose message is cut when it was too long to cross a process, and whose code is
 *   replaced by the refusal of the message's kind when it was, or a `down` or a `drop` request with
 *   its error so cut, and holds text and numbers only; `back` is the cancel of a refused result's
 *   output stream;
 * - `back`: it sends nothing, and posts `back` where the message came from: the failed result of a
 *   refused call, with the cancel of its input stream, or the failed reply to a refused request;
 * - `event`: it drops the event, reports it as taken toward its provider with
 *   {@link LinkRelay.dropped}, and warns once for the link, with the event's name cut, as
 *   {@link droppedEvent} words it;
 * - `malformed`: it drops the message, with its warning for the channel, once for the link or the
 *   instance: a message whose fields that the outcome reads fail, one that can't cross of a kind
 *   that has no refusal, such as a log notice, or a watchdog or an ask notice whose name or host
 *   name is too long to cross, or a log notice whose message passes the bound.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
 */
export type Outcome =
  | { act: "send"; message: unknown; x: ArrayBuffer[]; back: unknown[] }
  | { act: "back"; back: unknown[] }
  | { act: "event"; event: string }
  | { act: "malformed" };

const MALFORMED: Outcome = { act: "malformed" };

/**
 * What a relay does with a message that it would send over its channel: it walks the message,
 * sends one that can cross with the buffers to move, and refuses one that can't by its kind, as
 * {@link refusal} does, such as one that holds a string too long to cross a process, or whose
 * objects and keys reach the count from which the walk refuses them, `COUNT_TOO_HIGH`. The walk
 * refuses such a message at once for an array whose length reaches what the count has left, and
 * after the listing of an object's own keys, which comes before it can count them. Toward the
 * rack, at the host, it first drops as malformed a log notice whose message passes the bound, as
 * {@link isTooLong} tells it, so that nothing of it crosses.
 *
 * @param message The message as the relay received it, a structured clone.
 * @param lane The channel and the direction of the message.
 * @param bounds The bounds from which the walk refuses a message, `CROSSING_BOUNDS` unless a test
 *   passes others.
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#where-the-relays-check
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
 */
export function outbound(
  message: unknown,
  lane: Lane,
  bounds: CrossingBounds = CROSSING_BOUNDS,
): Outcome {
  if (lane.to === "rack" && isTooLong(message)) return MALFORMED;
  const buffers = crossing(message, bounds);
  if (buffers !== undefined) return { act: "send", message, x: buffers, back: [] };
  return refusal(message, lane, bounds);
}

/**
 * Whether a message toward the rack is a log notice whose message is text of more than
 * {@link LOG_MESSAGE_MAX} characters, the bound that the Worker host cuts every message to and that
 * `isControlNotice()` checks: only code that took the device's control port, or a defect of
 * racku's, posts one. It reads a message's `op` and the length of a log notice's message only. A
 * message that isn't text passes, to the walk and to the bridge's check, which drops it.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 */
function isTooLong(message: unknown): boolean {
  if (!isRecord(message) || message.op !== "log") return false;
  const text = message.message;
  return typeof text === "string" && text.length > LOG_MESSAGE_MAX;
}

/**
 * The outcome of a message that can't cross a process, by its kind: one in which the walk found a
 * value that can't cross, a string too long to cross among them, or objects and keys whose count
 * reaches its bound, or one that `send()` refused, as {@link sendFailure} tells: with a
 * `DataCloneError` or a `RangeError`, such as one that holds a `WebAssembly.Module`, or nests
 * deeper than Bun's serializer carries, or with the `TypeError` of a message whose serialized form
 * passes Bun's cap. Nothing of such a message reaches its receiver but what the outcome sends.
 *
 * Each error that names a place, `RACK_INVALID_INPUT`, `RACK_INVALID_OUTPUT`, and
 * `RACK_INVALID_CONFIG`, names the lane's place with each name cut to `NAME_MAX` characters, so
 * that it crosses whatever names a device declares.
 *
 * - A call fails with `RACK_INVALID_INPUT`, back to its caller, and so does its input stream.
 * - A result that succeeded fails with `RACK_INVALID_OUTPUT`, sent on in its place, and its output
 *   stream is cancelled at the provider.
 * - A failed result, a stream's error or cancel, a failed reply, and a failed answer cross with
 *   their error's code and message, without its data. A message of `bounds.string` characters or
 *   more crosses cut to at most {@link CUT_LOG_MESSAGE_MAX} characters, its start and
 *   {@link MESSAGE_CUT}. A code that long can't be kept, cut or whole: a failed result, a stream's
 *   error, and a stream's cancel cross with the error of their lane in its place,
 *   `RACK_INVALID_INPUT` toward a provider and `RACK_INVALID_OUTPUT` toward a consumer, a failed
 *   reply with `RACK_HOOK_FAILED`, and a failed answer, whose codes are the rack's, is malformed.
 * - An event on a link is dropped, and reported as taken.
 * - A request of the rack fails with `RACK_INVALID_CONFIG`, back to the rack. A `down` or a `drop`
 *   request whose error's message is too long to cross crosses with that message cut and without
 *   the error's data, unless it still can't cross, walked again: the rack ignores the outcome of
 *   both, and the consumer's calls on the link then fail at once, with the crash's code.
 * - A reply of the Worker host that succeeded, such as a snapshot, fails with `RACK_HOOK_FAILED`,
 *   sent on in its place.
 * - Anything else is malformed: no message of racku's of its kind holds such a value. That holds
 *   for a log notice too, whose fields the Worker host gives as text, its data included, or as
 *   `true`, its `cut`, and whose message it cuts to the bound, past which {@link outbound} has
 *   dropped it: the host drops one that can't cross, with its warning for the control port,
 *   {@link forgedControl}. It holds for a watchdog, an ask, and a listeners notice, though the
 *   Worker host itself sends a watchdog's name or an ask's host name as long as the device gives
 *   it; its own notices hold a few objects and keys, so only code that took a port, or a defect,
 *   sends one whose count reaches the bound. So is a message whose fields that the outcome reads
 *   fail: a kind, an id, or a stream slot of the wrong type, an event's name or an error's code or
 *   message that isn't text.
 *
 * @param message The message that can't cross, as the relay received it.
 * @param lane The channel and the direction of the message.
 * @param bounds The bounds from which the walk refuses a message, `CROSSING_BOUNDS` unless a test
 *   passes others: the cut of an error's message and the refusal of its code start at
 *   `bounds.string`, and a `down` or a `drop` request so cut is walked again with them.
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
export function refusal(
  message: unknown,
  lane: Lane,
  bounds: CrossingBounds = CROSSING_BOUNDS,
): Outcome {
  if (!isRecord(message)) return MALFORMED;
  switch (lane.to) {
    case "provider":
      return towardProvider(message, lane.where, bounds);
    case "consumer":
      return towardConsumer(message, lane.where, lane.link, bounds);
    case "device":
      return towardDevice(message, lane.where, bounds);
    case "rack":
      return towardRack(message, lane.requested, bounds);
  }
}

function towardProvider(
  message: Record<string, unknown>,
  where: readonly string[],
  bounds: CrossingBounds,
): Outcome {
  switch (message.t) {
    case "call": {
      if (!isWhole(message.id) || !isStreamField(message.stream)) return MALFORMED;
      const error = inputError(where);
      const result = { t: "result", id: message.id, ok: false, error };
      return { act: "back", back: [result, ...cancelOf(message.stream, error)] };
    }
    case "stream":
      return streamWithoutData(message, inputError(where), bounds);
    default:
      return MALFORMED;
  }
}

function towardConsumer(
  message: Record<string, unknown>,
  where: readonly string[],
  link: boolean,
  bounds: CrossingBounds,
): Outcome {
  switch (message.t) {
    case "result": {
      if (!isWhole(message.id)) return MALFORMED;
      if (message.ok === false) {
        if (!isWireError(message.error)) return MALFORMED;
        const error = bare(message.error, bounds) ?? outputError(where);
        return sendOnly({ t: "result", id: message.id, ok: false, error });
      }
      if (message.ok !== true || !isStreamField(message.stream)) return MALFORMED;
      const error = outputError(where);
      const failure = { t: "result", id: message.id, ok: false, error };
      return { act: "send", message: failure, x: [], back: cancelOf(message.stream, error) };
    }
    case "event":
      if (!link || typeof message.event !== "string") return MALFORMED;
      return { act: "event", event: message.event };
    case "stream":
      return streamWithoutData(message, outputError(where), bounds);
    default:
      return MALFORMED;
  }
}

function towardDevice(
  message: Record<string, unknown>,
  where: readonly string[],
  bounds: CrossingBounds,
): Outcome {
  if (!Number.isSafeInteger(message.id)) return MALFORMED;
  if (message.op === "answer") {
    // The rack answers an ask with nothing, or with an error whose data is its own. Its codes are
    // the rack's, so only a defect of racku's makes one too long to cross.
    if (message.ok !== false || !isWireError(message.error)) return MALFORMED;
    const error = bare(message.error, bounds);
    if (error === undefined) return MALFORMED;
    return sendOnly({ op: "answer", id: message.id, ok: false, error });
  }
  if (typeof message.op !== "string") return MALFORMED;
  const cut = cutFailure(message, bounds);
  if (cut !== undefined) return cut;
  const what =
    message.op === "hook" && typeof message.hook === "string" ? message.hook : message.op;
  return { act: "back", back: [{ id: message.id, ok: false, error: requestError(where, what) }] };
}

/**
 * A `down`, a `fail`, or a `drop` request whose error's message is too long to cross a process, as
 * it crosses: with that message cut and without the error's data, when the request so cut can cross,
 * walked again. `undefined` for any other request, which gets `RACK_INVALID_CONFIG`, such as one
 * whose error's code is too long, which only a defect of racku's makes so, or whose need still
 * holds a string too long once the message is cut.
 *
 * The rack ignores the outcome of these requests, so with `RACK_INVALID_CONFIG`, the consumer's
 * calls on the link would wait until their timeouts, where they fail at once with the code of the
 * crash. The message holds a device's text, such as its name, a crash's detail, or a bite's
 * watchdog name.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
 */
function cutFailure(message: Record<string, unknown>, bounds: CrossingBounds): Outcome | undefined {
  if (message.op !== "down" && message.op !== "fail" && message.op !== "drop") return undefined;
  if (!isWireError(message.error) || message.error.message.length < bounds.string) return undefined;
  const error = bare(message.error, bounds);
  if (error === undefined) return undefined;
  const cut = { ...message, error };
  const buffers = crossing(cut, bounds);
  return buffers === undefined ? undefined : { act: "send", message: cut, x: buffers, back: [] };
}

function towardRack(
  message: Record<string, unknown>,
  requested: (id: number) => string | undefined,
  bounds: CrossingBounds,
): Outcome {
  // A reply carries no `op`, as `isControlNotice()` reads it. A notice has no refusal, a log
  // notice included, whose data the Worker host writes as text that crosses.
  // @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
  if ("op" in message) return MALFORMED;
  if (!Number.isSafeInteger(message.id)) return MALFORMED;
  const id = message.id as number;
  if (message.ok === false) {
    if (!isWireError(message.error)) return MALFORMED;
    const error = bare(message.error, bounds) ?? replyError(requested(id) ?? "a request");
    return sendOnly({ id, ok: false, error });
  }
  if (message.ok !== true) return MALFORMED;
  return sendOnly({ id, ok: false, error: replyError(requested(id) ?? "a request") });
}

/**
 * A stream's error or cancel without the data of its error, with its message cut when it is too
 * long to cross, or with `refused`, the error of its lane, in place of an error whose code is; any
 * other stream message is malformed.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
 */
function streamWithoutData(
  message: Record<string, unknown>,
  refused: WireError,
  bounds: CrossingBounds,
): Outcome {
  if (!isWhole(message.s) || (message.k !== "error" && message.k !== "cancel")) return MALFORMED;
  if (!isWireError(message.error)) return MALFORMED;
  const error = bare(message.error, bounds) ?? refused;
  return sendOnly({ t: "stream", k: message.k, s: message.s, error });
}

function sendOnly(message: unknown): Outcome {
  return { act: "send", message, x: [], back: [] };
}

/**
 * An error's code and message, without its data or any other field, as a refusal sends them on.
 * A message of `bounds.string` characters or more, too long to cross a process, is cut to its
 * start, the last character of which is `…`, and {@link MESSAGE_CUT}, {@link CUT_LOG_MESSAGE_MAX}
 * characters in all, or one fewer where the cut would fall between the two halves of a character
 * outside the Basic Multilingual Plane. A code that long can't be kept, cut or whole, since no
 * caller branches on such a code: `undefined` then, for the refusal of the message's kind.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
 */
function bare(error: WireError, bounds: CrossingBounds): WireError | undefined {
  if (error.code.length >= bounds.string) return undefined;
  if (error.message.length < bounds.string) return { code: error.code, message: error.message };
  const kept = cutText(error.message, CUT_LOG_MESSAGE_MAX - MESSAGE_CUT.length);
  return { code: error.code, message: `${kept}${MESSAGE_CUT}` };
}

/** The cancel of the stream in `slot` at the end that sends it, if the message carries one. */
function cancelOf(slot: StreamSlot | undefined, error: WireError): unknown[] {
  return slot === undefined ? [] : [{ t: "stream", k: "cancel", s: slot[1], error }];
}

/** The code of the error of `Subprocess.send()` on a closed channel, or to a child that exited. */
const CLOSED_CODE = "ERR_IPC_CHANNEL_CLOSED";

/** The messages of that error, for a later Bun that gives it without its code. */
const CLOSED: ReadonlySet<string> = new Set([
  "Subprocess.send() can only be used if an IPC channel is open.",
  "Subprocess.send() cannot be used after the process has exited.",
]);

/**
 * The message of the `TypeError`, with no code, that Bun 1.4.4's `send()` throws for a message
 * whose serialized form passes its cap of 2^31 - 1 bytes, once its serializer has walked the
 * whole message.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-too-large-to-serialize
 */
const TOO_LARGE = "Type error";

/**
 * How a relay takes an error that `send()` threw:
 * - `refused`: a `DataCloneError` or a `RangeError`, or an error named `TypeError` whose message
 *   is `Type error` and that has no `code`, which Bun throws for a message whose serialized form
 *   passes its cap of 2^31 - 1 bytes, such as one whose strings take it there. The message can't
 *   cross: it then gets the outcome of {@link refusal}, while the channel carries the next message.
 *   A `TypeError` with another message, or with a code, is a failure of the relay;
 * - `closed`: the bridge's channel has closed, or its child has exited, which can come before the
 *   bridge learns of either. The bridge drops the message and goes on: the child's end follows,
 *   and names the crash. Bun 1.4.4 throws an `Error` whose code is `ERR_IPC_CHANNEL_CLOSED` then,
 *   with one of two messages, by either of which the relay knows it;
 * - `failed`: any other error, a failure of the relay itself.
 *
 * The host's `process.send()` drops a message on a closed channel without an error.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-too-large-to-serialize
 */
export function sendFailure(error: unknown): "refused" | "closed" | "failed" {
  if (error instanceof RangeError) return "refused";
  if (isRecord(error) && error.name === "DataCloneError") return "refused";
  if (
    error instanceof Error &&
    error.name === "TypeError" &&
    error.message === TOO_LARGE &&
    !("code" in error)
  ) {
    return "refused";
  }
  if (
    error instanceof Error &&
    ((error as { code?: unknown }).code === CLOSED_CODE || CLOSED.has(error.message))
  ) {
    return "closed";
  }
  return "failed";
}

/** An end of a link at a relay: a link of its device's needs, or a link to one of its ports. */
export type LinkRole = "need" | "port";

/** A warning that a relay logs once for each link: of a dropped event, or of a malformed message. */
export type LinkWarning = "event" | "from" | "to";

/**
 * A link as one relay passes it on: the warnings that it logs once for the link, and, at the relay
 * that sends the link's events over its channel, the counts of those events, with which it reports
 * a dropped event as taken toward the provider. That relay is the bridge for a link of its
 * device's needs, and the host for a link to a port of its device. With `chassis` devices at both
 * ends of a link, the provider's host and the consumer's bridge each count and correct, and their
 * corrections add up.
 *
 * The relay counts the events that it sends over its channel, and those that it drops. It reads
 * the count of each `taken` that it passes back toward the provider: a count that is a safe
 * integer of at least 0 is valid, and its last count is the newest valid one, but no more than the
 * events that it sent. In place of each valid count, it passes its last count plus its drops, and
 * at each drop, it posts a `taken` of that sum. A `taken` whose count isn't valid passes as it
 * came, for the provider's host to drop with its warning. So the provider counts each dropped
 * event as taken, and still counts against its `queueLimit` each other event that the consumer
 * hasn't taken.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 */
export class LinkRelay {
  /** The relay that passes the link on. */
  readonly side: RelaySide;
  /** Whether the link serves a need of the relay's device, or one of its ports. */
  readonly role: LinkRole;
  /** This relay sends the link's events over its channel, so it counts and corrects them. */
  readonly sendsEvents: boolean;
  /** The events that this relay sent over its channel. */
  #sent = 0;
  /** The events that this relay dropped, which it reports as taken. */
  #dropped = 0;
  /** The newest valid count of a `taken`, but no more than {@link #sent}. */
  #last = 0;
  readonly #warned = new Set<LinkWarning>();

  /**
   * @param side The relay that passes the link on.
   * @param role Whether the link serves a need of the relay's device, or one of its ports.
   */
  constructor(side: RelaySide, role: LinkRole) {
    this.side = side;
    this.role = role;
    this.sendsEvents = side === "bridge" ? role === "need" : role === "port";
  }

  /**
   * Counts a message that the relay sent over its channel on the link, when it is an event and the
   * relay sends the link's events.
   */
  sent(message: unknown): void {
    if (this.sendsEvents && isRecord(message) && message.t === "event") this.#sent++;
  }

  /**
   * Counts an event that the relay dropped, since it can't cross a process.
   *
   * @returns The `taken` that the relay posts toward the provider: its last count plus its drops.
   */
  dropped(): Taken {
    this.#dropped++;
    return { t: "taken", count: this.#last + this.#dropped };
  }

  /**
   * What the relay passes on toward the provider for a message that comes back on the link from
   * the consumer: for a `taken` with a valid count, at the relay that sends the link's events, the
   * `taken` with its last count plus its drops; anything else, as it came.
   */
  back(message: unknown): unknown {
    if (!this.sendsEvents || !isRecord(message) || message.t !== "taken") return message;
    if (!isWhole(message.count)) return message;
    this.#last = Math.min(message.count, this.#sent);
    const count = this.#last + this.#dropped;
    return count === message.count ? message : { ...message, count };
  }

  /** Whether the link's warning of this kind is due: `true` the first time only. */
  once(warning: LinkWarning): boolean {
    if (this.#warned.has(warning)) return false;
    this.#warned.add(warning);
    return true;
  }
}

/**
 * A relay's own log entry, whose message it cuts, and whose data it writes, as the Worker host
 * does its own: the message to the bound of a log entry's message, 16,384 characters, its start
 * with `…` last when it was longer, and the data as JSON text within the bound of a device's log
 * data, by the same encoder. So the main thread's check of a log notice holds for the entry too.
 * The warnings join each name, a device's or an event's, cut to {@link NAME_MAX} characters first,
 * so that none meets the cut of the message, which stays as a guard.
 *
 * Exported for the test of its cut; racku's entry points don't export it.
 *
 * @param level The entry's level.
 * @param message The entry's message.
 * @param data The entry's data, which it writes as JSON text.
 * @returns The log notice of the entry.
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 */
export function relayEntry(level: "warn" | "error", message: string, data: object): LogNotice {
  return { op: "log", level, message: cutMessage(message), ...writeLogData(data) };
}

/**
 * The warning of a relay that dropped a malformed message from the device at a link's other end,
 * with the text of the receiver's warning for the same channel and direction, which the relay
 * logs once for the link. The main thread logs it for the relay's device. The device's name is
 * cut to {@link NAME_MAX} characters, in the message and in the data.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
 */
export function malformedFrom(device: string, side: RelaySide): LogNotice {
  const from = entryName(device);
  return relayEntry("warn", `dropped a malformed message from ${from}`, { from, relay: side });
}

/**
 * The warning of a relay that dropped a malformed message that its own device sent on a link,
 * which no receiver sees then. The relay logs it once for the link. The name of the device at the
 * link's other end is cut to {@link NAME_MAX} characters, in the message and in the data.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
 */
export function malformedTo(device: string, side: RelaySide): LogNotice {
  const to = entryName(device);
  return relayEntry("warn", `dropped a malformed message that the device sent to ${to}`, {
    to,
    relay: side,
  });
}

/**
 * The warning of a relay that dropped a malformed message that its device sent on its data
 * channel, which the relay logs once for the instance.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 */
export function malformedDeviceData(side: RelaySide): LogNotice {
  return relayEntry(
    "warn",
    "dropped a malformed message that the device sent on its data channel",
    { relay: side },
  );
}

/**
 * The error of a relay that dropped a malformed message that the rack sent on the device's data
 * channel, which only a defect of racku's sends. The relay logs it once for the instance.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 */
export function malformedRackData(side: RelaySide): LogNotice {
  return relayEntry(
    "error",
    "dropped a malformed message that the rack sent on the device's data channel",
    { relay: side },
  );
}

/**
 * The warning of a relay that dropped a message on the device's control port that its Worker host
 * doesn't send, with the text of the main thread's warning for that port, which the relay logs
 * once for the instance:
 * - the bridge, for a control message from its child that fails `isControlNotice()`, such as one
 *   of the bridge's own kind, so that nothing in the child can pose as the bridge;
 * - the host, for a message from its device's Worker host that can't cross a process and that it
 *   can't refuse, as a reply is refused: a log, a watchdog, an ask, or a listeners notice that
 *   holds such a value, or that `send()` refuses, or a log notice whose message passes the bound,
 *   which only code that took the port, or a defect of racku's, posts. The Worker host itself sends
 *   two of them with a string as long as the device gives it: a watchdog notice whose watchdog's
 *   name, and an ask of `ctx.serve()` whose host name, has 2^28 characters or more, since
 *   `ctx.serve()` asks the rack to reserve a declared port before anything binds or resolves the
 *   host name. The warning's text doesn't fit those: such a watchdog isn't armed at the rack, and
 *   no answer comes to such an ask, so the device's `powerOn` fails at the `hookTimeout`, with
 *   `RACK_HOOK_FAILED`, where `sled` answers at once.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
 */
export function forgedControl(side: RelaySide): LogNotice {
  return relayEntry(
    "warn",
    "dropped a message on the device's control port that its Worker host doesn't send",
    { relay: side },
  );
}

/**
 * The warning of the host that dropped a message that its device's code, or a library through
 * `parentPort`, posted on its Worker's own channel, which racku uses for nothing but the Worker's
 * first message, with the text of the rack's main thread's warning for a `sled` device, which the
 * host logs once for the instance. The host does for the device's Worker in the child what the
 * main thread does for a `sled` Worker, and passes the warning to the rack.
 *
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
export function foreignPost(): LogNotice {
  return relayEntry("warn", "dropped a message that the device posted on its Worker's channel", {
    relay: "host",
  });
}

/**
 * The error of the bridge that dropped a message that the rack sent on the device's control port,
 * whose fields that the bridge reads fail, or which can't cross a process and which the bridge
 * can't refuse, as it refuses a request: such as an answer that succeeded. Only a defect of
 * racku's sends one. The bridge logs it once for the instance.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 */
export function malformedRackControl(): LogNotice {
  return relayEntry(
    "error",
    "dropped a malformed message that the rack sent on the device's control port",
    { relay: "bridge" },
  );
}

/**
 * The warning of a relay that dropped an event that can't cross a process, which it logs once for
 * the link: the bridge, an event from the provider at the link's other end, and the host, an event
 * of its device to the consumer there. The event's name and the device's are each cut to
 * {@link NAME_MAX} characters, in the message and in the data, so that the message has at
 * most 2,094 characters, however long the names: an event whose name is too long to cross is one
 * that a relay drops.
 *
 * @param event The event's name.
 * @param device The device at the link's other end.
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
 */
export function droppedEvent(event: string, device: string, side: RelaySide): LogNotice {
  const name = entryName(event);
  const other = entryName(device);
  return side === "bridge"
    ? relayEntry("warn", `dropped event ${name} from ${other}: it can't cross a process`, {
        event: name,
        from: other,
      })
    : relayEntry("warn", `dropped event ${name} to ${other}: it can't cross a process`, {
        event: name,
        to: other,
      });
}

/**
 * A name, an event's or a device's, as a relay's own entry holds it: cut to {@link NAME_MAX}
 * characters, the last of them `…`, by `cutText()`, when it has more; whole otherwise, as the
 * Worker host cuts a listener's URL in the data of its own entries, and as the errors of a relay's
 * refusals cut the names of their place.
 *
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
 */
function entryName(name: string): string {
  return cutText(name, NAME_MAX);
}

/** Whether `value` is an object, not an array, whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is a safe integer of at least 0, as ids, streams, and counts are. */
function isWhole(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Whether `value` is an error that a relay can keep the code and the message of. */
function isWireError(value: unknown): value is WireError {
  return isRecord(value) && typeof value.code === "string" && typeof value.message === "string";
}

/** Whether `value` is absent, or a stream slot: a key, which is text or `null`, and a stream id. */
function isStreamField(value: unknown): value is StreamSlot | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length === 2 &&
      (typeof value[0] === "string" || value[0] === null) &&
      isWhole(value[1]))
  );
}
