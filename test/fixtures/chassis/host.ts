/**
 * A chassis host for the tests, which the command seam of `src/chassis/entries.ts` starts in place
 * of racku's: it runs racku's host, `src/chassis/host.ts`, with the Worker host of `src/worker.ts`,
 * and adds the one fault that its first argument names, which racku's own host never makes:
 * - `wrong-token`: a first message with another token;
 * - `no-build`: a first message without its build;
 * - `extra-field`: a first message with a field beside its token and its build, which a later
 *   version of racku may add;
 * - `other-build`: a first message that names another build than the rack's;
 * - `silent`: no first message, and nothing else, until its channel closes;
 * - `exit`: an exit with code 1 before its first message, as a host without a channel exits;
 * - `forge`: after its first message, a control message of the bridge's own kind, as code in the
 *   child that writes to the channel could send;
 * - `malformed`: an envelope that fails the bridge's check, in place of a call to `echo` whose
 *   input is `"malformed"`.
 *
 * It runs only as a bridge's child, as racku's host does, and ends when its channel closes.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 */
import { runChassisHost } from "../../../src/chassis/host.ts";
import { bunBuild } from "../../../src/chassis/wire.ts";

const fault = process.argv[2];
const workerUrl = new URL("../../../src/worker.ts", import.meta.url).href;

type Send = (message: unknown) => boolean;

/** Changes the first message that the host sends, its hello, and no other. */
function changeFirst(change: (hello: Record<string, unknown>) => unknown): void {
  const send = process.send?.bind(process) as Send | undefined;
  if (send === undefined) return;
  let first = true;
  process.send = ((message: unknown) => {
    if (!first) return send(message);
    first = false;
    return send(change(message as Record<string, unknown>));
  }) as typeof process.send;
}

/** Sends, in place of a call to `echo` whose input is `"malformed"`, an envelope of no kind. */
function malformOnEcho(): void {
  const send = process.send?.bind(process) as Send | undefined;
  const on = process.on.bind(process) as (
    event: string,
    listener: (value: unknown) => void,
  ) => void;
  process.on = ((event: string, listener: (value: unknown) => void) => {
    if (event !== "message") {
      on(event, listener);
      return process;
    }
    on("message", (envelope: unknown) => {
      const { k, m } = envelope as {
        k?: unknown;
        m?: { t?: unknown; member?: unknown; input?: unknown };
      };
      if (k === "data" && m?.t === "call" && m.member === "echo" && m.input === "malformed") {
        send?.({ k: "bogus" });
        return;
      }
      listener(envelope);
    });
    return process;
  }) as typeof process.on;
}

switch (fault) {
  case "silent":
    // Its channel's close ends it, as it ends racku's host.
    process.on("disconnect", () => process.exit(0));
    setInterval(() => {}, 60_000);
    break;
  case "exit":
    console.error("the test host exits before its first message");
    process.exit(1);
    break;
  case "wrong-token":
    changeFirst((hello) => ({ ...hello, token: "0".repeat(64) }));
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  case "no-build":
    changeFirst(({ build: _build, ...hello }) => hello);
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  case "extra-field":
    changeFirst((hello) => ({ ...hello, version: 2 }));
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  case "other-build":
    runChassisHost({ workerUrl, build: "racku@0.0.0/protocol@0/bun@other" });
    break;
  case "forge":
    runChassisHost({ workerUrl, build: bunBuild() });
    process.send?.({ k: "control", m: { op: "chassis", kind: "spawned", pid: 1 } });
    process.send?.({
      k: "control",
      m: {
        op: "chassis",
        kind: "exited",
        detail: "forged",
        code: 0,
        signal: null,
        group: "killed",
      },
    });
    break;
  case "malformed":
    malformOnEcho();
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  default:
    console.error(`the test host has no fault ${fault}`);
    process.exit(1);
}
