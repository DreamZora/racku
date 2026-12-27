/**
 * How the Worker host takes the messages of its ports, so that the device's event loop still turns.
 *
 * Bun hands the messages of a port to its listener in a row, up to 1,024, for as long as one waits
 * when the last one is done. A device that serves two calls at a time always has one: while it
 * works on the first, the second waits, and the answer to the first brings the next. Until the row
 * ends, no timer of the device runs, nothing that its sockets bring reaches it, and neither does a
 * request of the rack. With calls that take 20 ms each, a row lasts 20 s, in which the event-loop
 * watchdog, which a timer feeds, would bite a device that only works.
 *
 * So a row lasts {@link ROW} ms here, or as long as the message that outlasts it. The messages
 * behind it wait, and are handled in the order in which they came, in rows between which the event
 * loop turns, until none waits. A turn costs about as much as an event, so up to {@link TURN}
 * messages share one. What only tells a device's host of the events that a link is to carry passes
 * those that wait.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#two-kinds-of-watchdog
 * @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
 */
import { takeWaiting } from "./protocol.ts";

/** How long messages are handled in a row before the event loop turns, in ms. */
export const ROW = 10;

/** How many of the messages that wait are handled at most before the event loop turns again. */
const TURN = 64;

type Handler = (message: unknown) => void;

/** A message that waits for the event loop to turn. */
interface Waiting {
  /** The port that brought it; none for the step of {@link afterAll}. */
  readonly port: MessagePort | undefined;
  readonly handle: Handler;
  readonly message: unknown;
}

/** What {@link listen} was told about a port. */
interface Listener {
  readonly handle: Handler;
  readonly passes: (message: unknown) => boolean;
}

/** The messages that wait, of every port, in the order in which they came. */
let waiting: Waiting[] = [];
/** The ports that {@link listen} listens on. */
const listeners = new WeakMap<MessagePort, Listener>();
/** How often {@link next} still runs in the turn of the event loop that runs, or else comes. */
let due = 0;
/** When the row that runs has lasted {@link ROW}, as `performance.now()` gives it. */
let ends: number | undefined;

/**
 * Listens on a port of this thread, and starts it.
 *
 * @param port The port.
 * @param handle Takes each message, in the order in which they were sent. What one message queued
 *   as microtasks has run before the next one, as with a listener of the port.
 * @param passes Whether a message is handled as it arrives, ahead of those that wait, also of its
 *   own port. It must be one whose handling takes about no time, and whose place among the others
 *   of the port doesn't matter. None is by default.
 */
export function listen(
  port: MessagePort,
  handle: Handler,
  passes: (message: unknown) => boolean = () => false,
): void {
  const listener = { handle, passes };
  listeners.set(port, listener);
  port.addEventListener("message", (event) => {
    const message = (event as MessageEvent<unknown>).data;
    if (passes(message) || (waiting.length === 0 && !rowOver())) handle(message);
    else wait(port, listener, [message]);
  });
  port.start();
}

/**
 * Takes the messages that wait in a port that {@link listen} listens on, so that they keep their
 * place: ahead of what a port brings that is listened on only now, and before the port closes.
 */
export function gather(port: MessagePort): void {
  const listener = listeners.get(port);
  if (listener === undefined) return;
  const messages = takeWaiting(port);
  for (const message of messages) if (listener.passes(message)) listener.handle(message);
  wait(
    port,
    listener,
    messages.filter((message) => !listener.passes(message)),
  );
}

/** The messages of a port that {@link listen} listens on that wait, once {@link gather} took them. */
export function waitingOf(port: MessagePort): unknown[] {
  gather(port);
  return waiting.filter((entry) => entry.port === port).map(({ message }) => message);
}

/**
 * Runs `then` once the messages that a port that {@link listen} listens on has brought are handled,
 * those that wait in the port itself included: at once when none waits. It is for the end of what
 * the port brings, which comes on another one.
 */
export function after(port: MessagePort, then: () => void): void {
  gather(port);
  const last = waiting.findLastIndex((entry) => entry.port === port);
  if (last === -1) then();
  else waiting.splice(last + 1, 0, { port, handle: then, message: undefined });
}

/**
 * Runs `then` once all that waits is handled, with what waits in these ports, which {@link listen}
 * listens on: at once when nothing waits. What comes later isn't waited for.
 */
export function afterAll(ports: Iterable<MessagePort>, then: () => void): void {
  for (const port of ports) gather(port);
  if (waiting.length === 0) then();
  else waiting.push({ port: undefined, handle: then, message: undefined });
}

/** Drops what waits of a port here, as closing the port drops what waits in it. */
export function forget(port: MessagePort): void {
  waiting = waiting.filter((entry) => entry.port !== port);
}

/** Has messages of a port handled in a later turn of the event loop, behind those that wait. */
function wait(port: MessagePort, { handle }: Listener, messages: readonly unknown[]): void {
  for (const message of messages) waiting.push({ port, handle, message });
  if (due === 0 && waiting.length > 0) turn();
}

/** Whether the row that runs has lasted {@link ROW}; a message outside of a row starts one. */
function rowOver(): boolean {
  const now = performance.now();
  if (ends !== undefined) return now >= ends;
  ends = now + ROW;
  // The row ends here at the latest: a timer runs only when the event loop turns.
  setTimeout(() => {
    ends = undefined;
  }, ROW);
  return false;
}

/** Has the first messages that wait handled once the event loop has turned. */
function turn(): void {
  due = Math.min(waiting.length, TURN);
  // An immediate for each, since what one queued as microtasks runs before the next immediate.
  for (let i = 0; i < due; i++) setImmediate(next);
}

/** Handles the first message that waits, unless the row is over. */
function next(): void {
  const first = rowOver() ? undefined : waiting.shift();
  due--;
  if (due === 0 && waiting.length > 0) turn();
  first?.handle(first.message);
}
