/**
 * A chassis bridge for the tests, which the bridge seam of `src/chassis/entries.ts` starts in
 * place of racku's: it runs racku's bridge, `src/chassis/bridge.ts`, and holds back the bridge's
 * report that no process of its child's group runs, while the file that `RACKU_TEST_HOLD_ENDED`
 * names exists, as a bridge that doesn't end would, so that the instance is stuck until the test
 * removes the file. Without the variable, it adds no fault.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 */
import "../../../src/chassis/bridge.ts";

const held = process.env.RACKU_TEST_HOLD_ENDED;
const post = MessagePort.prototype.postMessage;

/** Whether a message is the bridge's report that its work is done. */
function isEnded(message: unknown): boolean {
  const notice = message as { op?: unknown; kind?: unknown } | null;
  return typeof notice === "object" && notice?.op === "chassis" && notice.kind === "ended";
}

async function later(port: MessagePort, message: unknown): Promise<void> {
  while (held !== undefined && (await Bun.file(held).exists())) await Bun.sleep(10);
  post.call(port, message);
}

MessagePort.prototype.postMessage = function (
  this: MessagePort,
  message: unknown,
  ...rest: unknown[]
): void {
  if (held !== undefined && isEnded(message)) {
    void later(this, message);
    return;
  }
  (post as (message: unknown, ...rest: unknown[]) => void).call(this, message, ...rest);
};
