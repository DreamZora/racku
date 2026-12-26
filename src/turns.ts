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
 * messages share one.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#two-kinds-of-watchdog
 */
import { takeWaiting } from "./protocol.ts";

/** How long messages are handled in a row before the event loop turns, in ms. */
export const ROW = 10;

/** How many of the messages that wait are handled at most before the event loop turns again. */
const TURN = 64;

/** A message that waits for the event loop to turn. */
interface Waiting {
  readonly port: MessagePort;
  readonly handle: (message: unknown) => void;
  readonly message: unknown;
}

/** The messages that wait, of every port, in the order in which they came. */
let waiting: Waiting[] = [];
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
 */
export function listen(port: MessagePort, handle: (message: unknown) => void): void {
  port.addEventListener("message", (event) => {
    const message = (event as MessageEvent<unknown>).data;
    if (waiting.length === 0 && !rowOver()) {
      handle(message);
      return;
    }
    waiting.push({ port, handle, message });
    if (due === 0) turn();
  });
  port.start();
}

/**
 * Takes what waits of a port that {@link listen} listens on, here and in the port itself, for a
 * message on another port that ends what this one brings, such as the end of a link.
 *
 * @returns The messages, in the order in which they were sent, which `handle` then doesn't get.
 */
export function takeAll(port: MessagePort): unknown[] {
  const messages = waiting.filter((entry) => entry.port === port).map((entry) => entry.message);
  forget(port);
  return [...messages, ...takeWaiting(port)];
}

/** Drops what waits of a port here, as closing the port drops what waits in it. */
export function forget(port: MessagePort): void {
  waiting = waiting.filter((entry) => entry.port !== port);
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
