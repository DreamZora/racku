/**
 * A chassis host for the tests, which the command seam of `src/chassis/entries.ts` starts in place
 * of racku's: it runs racku's host, `src/chassis/host.ts`, with the Worker host of `src/worker.ts`,
 * and adds the one fault that its first argument names, which racku's own host never makes; with
 * `silent` and `exit`, whose faults come before its first message, it stands in racku's host's
 * place instead, and runs none of it. `extra-field`, `silent`, `forge`, and `close-then-exit` are
 * among the faults that the decision on the tests' faults adds to the details decision's list:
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
 *   input is `"malformed"`;
 * - `ignore-close`: nothing when its channel closes, so that it runs on until something ends it,
 *   as a host that can't run then, such as a stopped one, would;
 * - `stop-counters`: no more counters once a call to `echo` whose input is `"stop-counters"` came,
 *   as a host whose main thread stops would send none;
 * - `close-then-exit`: once a call to `echo` whose input is `"close"` came, it closes its channel,
 *   and exits with code 3 100 ms later, without its own end on the close, as a child whose channel
 *   closes before its exit, which a crash can bring when Bun reports the close first;
 * - `no-job`: on Windows, it passes racku's host the name of a library that doesn't exist for its
 *   job object, so that racku's own `dlopen` fails, and racku's own fallback and warning run, as
 *   where `bun:ffi` can't load `kernel32.dll`; the decision on chassis children on Windows adds it
 *   to the list.
 *
 * It runs only as a bridge's child, as racku's host does, and ends when its channel closes, but
 * with `ignore-close`.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
 * @decision .agents/decisions/261216_002012-chassis-test-faults.md#decision
 * @decision .agents/decisions/261217_044107-chassis-children-on-windows.md#where-it-comes-first
 */
import { runChassisHost } from "../../../src/chassis/host.ts";
import { bunBuild } from "../../../src/chassis/wire.ts";

const fault = process.argv[2];
const workerUrl = new URL("../../../src/worker.ts", import.meta.url).href;

/**
 * The library that `no-job` names for the job object, which no system has, and which the test of
 * the fault expects in the host's warning.
 */
const NO_SUCH_LIBRARY = "racku-test-no-such-library.dll";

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

/**
 * Runs `act` when the bridge sends a call to `echo` whose input is `input`, and has the host take
 * the call as well, or with `instead`, not.
 */
function onEcho(input: string, act: () => void, instead = false): void {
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
      const echo = k === "data" && m?.t === "call" && m.member === "echo" && m.input === input;
      if (echo) act();
      if (!(echo && instead)) listener(envelope);
    });
    return process;
  }) as typeof process.on;
}

/** Sends, in place of a call to `echo` whose input is `"malformed"`, an envelope of no kind. */
function malformOnEcho(): void {
  const send = process.send?.bind(process) as Send | undefined;
  onEcho("malformed", () => send?.({ k: "bogus" }), true);
}

/** Takes nothing that `process.on` registers for `event`, which then never runs its listener. */
function ignore(event: string): void {
  const on = process.on.bind(process) as (event: string, listener: unknown) => void;
  process.on = ((name: string, listener: unknown) => {
    if (name !== event) on(name, listener);
    return process;
  }) as typeof process.on;
}

/** Sends nothing once the channel has closed, where racku's host would have ended itself. */
function quietAfterClose(): void {
  const send = process.send?.bind(process) as Send | undefined;
  if (send === undefined) return;
  process.send = ((message: unknown) => {
    try {
      return send(message);
    } catch {
      // A closed channel: what the host sends goes nowhere.
      return false;
    }
  }) as typeof process.send;
}

/** Sends no counters once a call to `echo` whose input is `"stop-counters"` came. */
function stopCountersOnEcho(): void {
  const send = process.send?.bind(process) as Send | undefined;
  if (send === undefined) return;
  let stopped = false;
  process.send = ((message: unknown) => {
    if (stopped && (message as { k?: unknown } | null)?.k === "counters") return true;
    return send(message);
  }) as typeof process.send;
  onEcho("stop-counters", () => {
    stopped = true;
  });
}

/**
 * Closes the channel on a call to `echo` whose input is `"close"`, and exits with code 3 100 ms
 * later; its own end on the close, which would kill the child at once, is left out.
 */
function closeOnEcho(): void {
  ignore("disconnect");
  quietAfterClose();
  onEcho("close", () => {
    setTimeout(() => process.disconnect?.(), 0);
    setTimeout(() => process.exit(3), 100);
  });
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
  case "ignore-close":
    ignore("disconnect");
    quietAfterClose();
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  case "stop-counters":
    stopCountersOnEcho();
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  case "close-then-exit":
    closeOnEcho();
    runChassisHost({ workerUrl, build: bunBuild() });
    break;
  case "no-job":
    runChassisHost({ workerUrl, build: bunBuild(), jobLibrary: NO_SUCH_LIBRARY });
    break;
  default:
    console.error(`the test host has no fault ${fault}`);
    process.exit(1);
}
