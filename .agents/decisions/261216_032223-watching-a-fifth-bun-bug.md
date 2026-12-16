# Decision: Watching a fifth Bun bug, by which a Worker under bun test calls none of its process listeners for its own errors, and exits with code 0 after an uncaught exception

Status: proposed

## Background

- The bridge of a `chassis` instance, `src/chassis/bridge.ts`, which runs in a Worker of the rack's process, catches its own failures with `process.on("uncaughtException")` and `process.on("unhandledRejection")`: it ends its child, by a kill of the child's process group, for which it then waits, on Linux and macOS, and by a kill of the child, whose job object ends the rest, on Windows; and it ends the instance with the crash detail `bridge failed: <error>`, as [Ending and crashes](261210_082430-chassis-form.md#ending-and-crashes) and [A message that its receiver can't take](261212_081412-strings-across-a-process.md#a-message-that-its-receiver-cant-take) decide. A frame that code in the child writes to its channel, and that Bun can't take, is such a failure.
- P2's second stage found that under `bun test`, Bun 1.4.4 doesn't call those listeners: the Worker ends instead, and the main thread takes the path of [a bridge that ends too soon](261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon). The chassis decision's [Implementation](261210_082430-chassis-form.md#implementation) records its probe. So in a rack that a `bun test` process starts, such a frame gives the crash detail `bridge exited with code 0: <error>` and the warning of a bridge that ended too soon, and, on Linux and macOS, the child stays a zombie until the test process ends; under `rack start` it gives `bridge failed: <error>`. `docs/reference/reports.md#the-log` and `docs/reference/limits.md` say so, and the tests of the bridge's catch run a rack under `rack start`.
- The same cause leaves a Worker that an uncaught exception ends with exit code 0 under `bun test`, where outside `bun test` it exits with code 1, as round 1 of this decision's review found. A `sled` device's Worker runs in the rack's process, so in a rack that a `bun test` process starts, a `sled` device's crash by an uncaught exception names `exited with code 0: <error>`, in the log, the slot's error, and the error of the call that it fails, where under `rack start` it names code 1, as the reference's example of `events()` has it. A `chassis` device's Worker runs in its child, which `bun` runs, so its crash by an uncaught exception names code 1 there too, as `test/chassis.test.ts` holds.
- In Bun's default mode, a Worker that ends on a late rejection that nothing handles, one after its entry module has loaded, exits with code 0 outside `bun test` as well, by a behavior of Bun's own, apart from this bug, as round 2 found. A device's code runs after the entry of its Worker, the Worker host or the bridge, has loaded, so its rejections are late. A Worker that calls `process.exit(n)` exits with `n` in both.
- racku's tests that match the code of a `sled` device's crash in their own process accept any code, such as in `test/log-messages.test.ts` and `test/chassis-values.test.ts`. `test/hotplug.test.ts` holds code 3 for a device file that calls `process.exit(3)` while it loads, in the error of a file left out and of a failed start. The reference states the bridge's half, and not the code's.
- In a rack that a `bun test` process starts, a `sled` device whose own code takes its errors with `process.on("uncaughtException")` crashes on such an error, where under `rack start` it serves on: through racku's `start()`, such a device that threw in a task took the error and served on under `bun`, and crashed with `exited with code 0: <error>` under `bun test`, as the drafter probed after round 2, and round 3 again.
- On 2026-12-16 the Agent asked the user whether to record the bridge's half as a fifth Bun bug under watch, as the other four are, in the repository only. The user answered: "Bun的这个问题也记录下来" ("Record this Bun problem too").
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: observability, since the crash details and the log of a rack that a test starts differ from those under `rack start`, for a `sled` device's crash by an uncaught exception and for a failure of a bridge itself; and maintainability, since builders test their racks under `bun test`, where a `sled` device that takes its own errors crashes on them.

### What Bun has on 2026-12-16

- **Its code.** In `src/jsc/VirtualMachine.rs` of `bun-v1.4.4`, `isBunTest` is a static of the whole process (line 38), which `bun test` sets (`src/runtime/cli/test_command.rs`, line 1837).
  - With it set, `uncaught_exception`, from line 2144, and `unhandled_rejection_owned`, from line 4482, check it (lines 2163 and 4503), add one to their VM's own `unhandled_error_counter`, pass the error to that VM's `on_unhandled_rejection`, and return. They so skip `Bun__handleUncaughtException` and `Bun__handleUnhandledRejection`, which call the `process` listeners, and, for an uncaught exception, the line that sets the exit code to 1 (line 2215).
  - A Worker has a VM of its own, so the flag holds in it too. The `on_unhandled_rejection` that a Worker sets (`src/jsc/web_worker.rs`, line 724) is its error handler, from line 1143: it posts the error to the parent as an `error` event (line 1216), runs the Worker's `exit` listeners (line 1231), and requests the Worker's termination (lines 1232 and 1245), on which the Worker's loop stops (lines 958 to 961). So the Worker ends, with its exit code still 0.
  - That handler ends a Worker outside `bun test` too, whenever no listener takes an error: an uncaught exception has set the exit code to 1 by then (line 2215), while a late rejection that nothing handles reaches it without a code, in Bun's default mode (lines 4305, 4587, and 4588), so that such a Worker exits with code 0 outside `bun test` as well.
  - Bun's `main` at `25b69b447`, of 2026-12-16, keeps both checks (lines 1783 and 3901), and calls the listeners first only while a test or hook imported from `"vitest"` runs on that VM's thread (`is_running_vitest_entry`).
- **Its documentation.** `docs/test/runtime-behavior.mdx` of `bun-v1.4.4` and `bun-v1.4.5`, under "Custom Error Handling", shows `process.on("uncaughtException")` and `process.on("unhandledRejection")` in a test setup file as handlers that work. On Bun's `main`, the section adds that while a test or hook from `bun:test` or `@jest/globals` runs, an error that nothing handles fails the test and the listeners aren't called, "as in Jest", and that from `"vitest"` the listeners come first. Neither version of the section says anything about Workers.
- **Its issues.**
  - #16424, open since 2025-01-16, of Bun 1.1.42: a Worker's `onerror` doesn't keep the Worker from ending. Its author added on 2025-01-22: "`process.on("uncaughtException")` actually does work, just not in tests. See: https://github.com/oven-sh/bun/issues/10226." So an open issue of Bun's has named the listeners' half since then, in a comment, though its title is about `onerror`.
  - #10226, closed on 2026-11-24, asked how a test can assert an uncaught error; Bun's answer points to the `"vitest"` path of its canary, and keeps the Jest behavior for `bun:test`.
  - No other issue names it, by the searches that the record lists.
- **Its pull requests.** Three pull requests of Bun's bot, `robobun`, would fix both halves, and none was merged; a fourth, still open, would fix the exit code's:
  - #35829, "worker: report a Worker error that no listener took as the parent's uncaught error", of 2026-07-25, whose diff also limits both checks to the main thread; closed as stale on 2026-11-17, since it conflicts with `main`.
  - #36445, "worker_threads: run worker uncaughtException/unhandledRejection listeners under bun test", of 2026-07-30, which names both halves, the listeners and the exit code 0, with the cause above, and limits both checks to the main thread; closed on 2026-10-29 after 90 days without activity, with comments and reviews by bots only.
  - #49448, "bun test: send a Worker's uncaught errors to its own process listeners", of 2026-11-22, with a change of `docs/test/runtime-behavior.mdx`; closed as stale on 2026-12-14, since it conflicts with `main`, with its branch kept "to pick it up again". It says "No user issue reports this", that three merged tests of Bun's work around it, that `bun run` and Node.js 26.3.0 call the listeners and exit with code 1, and that what it changes for tests that start a Worker needs "a maintainer's yes". Under "Not changed here", it lists that "A late unhandled rejection with no listener ends a worker with `'error'` and exit code 0, under `bun run` and under `bun test`. Node.js gives 1 (#45575)", and its comment of 2026-11-22 gives the same in a table. #45575, which would have set that code to 1, was closed unmerged on 2026-11-25, and #49539 carries its worker half on.
  - #49539, "process: 'exit' listeners see exit code 1 after an unhandled rejection", of Bun's bot, a draft, open since 2026-11-24, which GitHub finds mergeable, and which no one has reviewed: "the part of #45575 … plus its worker half, on main". It sets the exit code to 1 at the start of the Worker's error handler, so that, as it says, "Inside `bun test`, a Worker's `close` code after an uncaught error is 1 (main: 0)", and a late rejection that nothing handles ends a Worker with code 1, in a `bun test` process and outside it. It would fix the exit code's half of this bug, and not the listeners'.
  - #44844, "docs(test): say that bun test does not call process error listeners", closed unmerged on 2026-11-02, calls the test runner's precedence intended on the thread that runs the tests ("The runtime is as intended"), and says that "#36445 proposes to run the listeners of a Worker under `bun test`", with which its text "stays correct with or without". Bun's bot closed it as superseded by #44833, which brought the `"vitest"` path.
- **Its tests.** `test/js/node/worker_threads/worker_threads.test.ts` at `25b69b447` works around it: it runs a test in a subprocess "so the test runner's unhandled-error hook doesn't intercept the worker's uncaught exception" (line 625), leaves a case out for it (line 973), and says "inside `bun test` a worker's uncaught error counts as handled" (line 2647).

### The bug, as racku reproduces it

A record in the sections of Bun's bug template, like those of [the other four](261124_100308-watching-a-fourth-bun-bug.md), to file, or to add to #16424, #49448, or #49539, only at the user's word.

**Title:** Under `bun test`, a Worker's own `process.on("uncaughtException")` and `process.on("unhandledRejection")` never run, and a Worker that an uncaught exception ends exits with code 0

#### What version of Bun is running?

1.4.4 (38afee6c8); also 1.4.5 (a7733435c), and the canary `1.5.0-canary.1+25b69b447`.

#### What platform is your computer?

Linux 7.0.0-48-generic x86_64, Ubuntu 26.04.1 LTS

#### What steps can reproduce the bug?

`worker.ts`:

```ts
// The Worker's own handler should get the error that the Worker throws from a task, and the
// Worker should run on, as its interval keeps it alive.
process.on("uncaughtException", (error) => {
  postMessage(`its handler caught: ${error.message}`);
});
setInterval(() => {}, 1_000);
setTimeout(() => {
  throw new Error("thrown from a task");
}, 0);
```

`watch.ts`:

```ts
// What the parent sees of the Worker within 500 ms, and of its end.
export async function watch(): Promise<string[]> {
  const seen: string[] = [];
  const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
  worker.addEventListener("message", (event) => seen.push(`message: ${event.data}`));
  worker.addEventListener("error", (event) =>
    seen.push(`error event: ${/error: (.*)/.exec(event.message)?.[1] ?? event.message}`),
  );
  const closed = new Promise<void>((resolve) => {
    worker.addEventListener("close", (event) => {
      seen.push(`close, code ${(event as Event & { code?: number }).code}`);
      resolve();
    });
  });
  await Bun.sleep(500);
  seen.push("terminate()");
  worker.terminate();
  await closed;
  return seen;
}
```

`main.ts`:

```ts
import { watch } from "./watch.ts";

console.log(await watch());
```

`repro.test.ts`:

```ts
import { expect, test } from "bun:test";
import { watch } from "./watch.ts";

test("a Worker's process.on('uncaughtException') gets the error that it throws", async () => {
  const seen = await watch();
  console.log(seen);
  expect(seen[0]).toBe("message: its handler caught: thrown from a task");
});
```

Run `bun main.ts`, and `bun test ./repro.test.ts`. Then, for the exit code, run both again with `./bare-worker.ts` in place of `./worker.ts` in `watch.ts`, where `bare-worker.ts` is `worker.ts` without its listener; there only the printed line counts, since the test's assertion expects the message of a listener that `bare-worker.ts` doesn't have:

```ts
// No process listener: the Worker's error is uncaught.
setInterval(() => {}, 1_000);
setTimeout(() => {
  throw new Error("thrown from a task");
}, 0);
```

#### What is the expected behavior?

Both print what `bun main.ts` prints. With `worker.ts`, the Worker's own listener gets the error, and the Worker runs on until `terminate()`:

```
[ "message: its handler caught: thrown from a task", "terminate()", "close, code 0" ]
```

With `bare-worker.ts`, the Worker ends with code 1, as #49448 says that Node.js ends it:

```
[ "error event: thrown from a task", "close, code 1", "terminate()" ]
```

#### What do you see instead?

With `worker.ts`, `bun test` prints this, and the test fails:

```
[ "error event: thrown from a task", "close, code 0", "terminate()" ]
```

The Worker's listener never runs; the parent gets an `error` event, whose `message` is the error as Bun prints it, with its source lines, from which `watch.ts` takes the error's own message; and the Worker ends on its own, with code 0, though its interval would keep it running.

With `bare-worker.ts`, `bun test` prints the same, with code 0:

```
[ "error event: thrown from a task", "close, code 0", "terminate()" ]
```

#### Additional information

- Three variants of `worker.ts` give the same under `bun test`, and what they should under `bun`:
  - with `void Promise.reject(new Error("a rejection"))` in place of the throw, and `process.on("unhandledRejection")` beside the listener: under `bun`, that listener gets the rejection; under `bun test`, neither listener runs, and the Worker ends with code 0;
  - with the throw in a `message` listener of the Worker, on a message from the parent: the same as the task's;
  - with an `error` listener of the Worker's own that calls `preventDefault()`: under `bun test`, it runs, and the Worker ends all the same, as #16424 has it; under `bun`, the Worker's `process.on("uncaughtException")` gets the error, and the `error` listener doesn't run.
- The exit code differs for an uncaught exception only. Without listeners, a Worker that ends on a late rejection that nothing handles, one after its entry module has loaded, exits with code 0 under `bun` as well, in Bun's default mode, unlike Node.js, as #49448 lists under "Not changed here"; a rejection while the entry module loads ends the Worker with code 1 under both, and so does a late one with `--unhandled-rejections=throw` or `strict`, as probes found. A Worker that calls `process.exit(3)` exits with code 3 under both.
- The same holds with Bun 1.4.5 and with the canary `1.5.0-canary.1+25b69b447`, on that canary with `test` and `expect` imported from `"vitest"`, and on 1.4.4 with `bun test --isolate` and `--parallel`.
- Without an `error` listener on the parent, `bun test` reports nothing of the Worker's error: a test that starts that Worker without the listener, and asserts nothing, prints `[ "close, code 0", "terminate()" ]`, and passes. With the listener, a test that starts such a Worker passes too: the error counts in the Worker's own VM, not in the test runner's.
- The cause: `isBunTest`, which `bun test` sets, is a static of the whole process (`src/jsc/VirtualMachine.rs`, line 38, at `bun-v1.4.4`). With it set, `uncaught_exception` and `unhandled_rejection_owned` (lines 2163 and 4503) pass the error to their VM's `on_unhandled_rejection` before they call the `process` listeners, and before an uncaught exception sets the exit code to 1 (line 2215). A Worker's VM has the flag too, and its `on_unhandled_rejection` is the Worker's error handler (`src/jsc/web_worker.rs`, from line 1143), which posts the error to the parent as an `error` event and ends the Worker (lines 1216, 1232, and 1245): so the Worker ends with code 0, its listeners unasked.
- On the thread that runs the tests, Bun means the test runner to come first, as Jest does, as #44844 and the documentation on Bun's `main` say; there, a test file's own `process.on("uncaughtException")` doesn't run either, and the test fails. A Worker runs no test, though, and the test runner counts nothing of the Worker's error: so in a Worker, the precedence takes the Worker's own handler and exit code, and gives the runner nothing.
- No `process` listener of a Worker runs under `bun test`. A graph of `Bun.ModuleGraph`, whose `onError` Bun asks before the test runner, takes an error that the graph's code throws, or a rejection that it leaves, and the Worker runs on, as probes on the three builds found; an error that Bun raises outside a graph, such as that of a frame on a child's IPC channel that Bun can't take, doesn't reach it, even under `bun`. Otherwise, a program that needs a Worker's listeners runs outside `bun test`, such as in a subprocess that the test starts, as Bun's own tests do.

## Decision

### Nothing goes to Bun

- The Agent files no issue about it, and comments on no issue or pull request of Bun's, without the user's word, as for [the other bugs](261119_031624-watching-bun-bugs.md#not-reported-yet). A comment on #16424, #49448, or #49539, and a request to reopen #49448, are reports too, and wait for the user's word as well.

### What racku does

- The bridge keeps its listeners, and gets no workaround. Under `bun test`, a failure of the bridge's own ends its Worker, and the main thread takes the path of a bridge that ends too soon, which the details decision defines. On Linux and macOS, it kills the child's group, warns, and waits for the group within the instance's end, and the child stays a zombie until the test process ends. On Windows, it warns, the child's host ends its own process as its channel closes, and the job objects end the rest. The fault stays in its instance either way; what differs is the crash's detail, the warning, and, on Linux and macOS, the zombie.
- For a rack that a `bun test` process starts, this decision comes first over "Only a defect of racku's ends a bridge so" of the details decision, in [A bridge that doesn't end, or ends too soon](261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon) and in [Bounds](261211_025602-chassis-details.md#bounds): there a failure of the bridge itself ends it too, as that decision's Implementation records.
- A `sled` device's crash keeps naming the code that Bun gives its Worker: under `bun test`, code 0 for a crash by an uncaught exception. racku's tests that match the code of a `sled` device's crash in their own process keep accepting any code, and none holds code 0.
- `docs/reference/reports.md#the-log` states both halves in one paragraph after the crash details of a `chassis` device, with the releases of Bun on which they were seen, 1.4.4 and 1.4.5, which the watch extends: in a rack that a `bun test` process starts, Bun's test runner calls no `process.on("uncaughtException")` or `process.on("unhandledRejection")` of a Worker of the rack's process, neither a bridge's nor one that a `sled` device's own code registers, and such a Worker that an uncaught exception ends exits with code 0, where outside `bun test`, such as under `rack start`, it exits with code 1. So there a `sled` device's crash by an uncaught exception names `exited with code 0: <error>`, while a `chassis` device's names code 1, since its Worker runs in its own process; a `sled` device whose own code takes its errors with such a listener crashes on them; and a failure of a bridge itself gives `bridge exited with code 0: <error>`, where outside `bun test` it gives `bridge failed: <error>`. In Bun's default mode, a crash by a rejection that nothing handles names code 0, and one by `process.exit(n)` names `n`, in a `bun test` process and outside it alike. The crash detail `bridge exited with code <n>` points to that paragraph, in place of its own sentence on `bun test`, and so does the warning of a bridge that ended before it reported its child's exit.
- `docs/guides/testing.md#crashes-and-hangs` says that under `bun test`, where the bench runs, a device's own `process` listeners don't run, so that it crashes on an error that they take outside `bun test`, and links to that paragraph.
- No test holds what the paragraph says that `bun test` changes, or a rejection's code: they are Bun's behavior, which the reproduction above and its variants hold, and a test of them would fail on the day a release changes them, as Alternatives says. Tests hold the rest of it: a `chassis` device's crash by an uncaught exception names code 1 in a test's own process, and one by `process.exit(3)` names code 3 (`test/chassis.test.ts`), and a frame gives `bridge failed: <error>` under `rack start`. The documentation's tests go by section, as [Tests that hold the documentation](261119_055008-documentation.md#tests-that-hold-the-documentation) has them, and "The log" and "Crashes and hangs" have theirs.
- racku's tests of the bridge's catch keep running a rack under `rack start`, as "a frame that the bridge can't take" in `test/chassis.test.ts` does, and stay there after a fix, since they hold the side of `rack start`. Their comment names this record and the releases of Bun on which the bug was seen, as the versions decision asks of code that exists for a bug of Bun's; this record names the bug. `src/chassis/bridge.ts` names it where it registers the listeners.

### Watching

- The bug joins the watch of [the other four](261124_100308-watching-a-fourth-bun-bug.md#watching), by its rules: when the user asks, and when work moves racku to a newer Bun release, the Agent reads the two checks of `src/jsc/VirtualMachine.rs`, the Worker's error handler of `src/jsc/web_worker.rs`, the section "Custom Error Handling" of `docs/test/runtime-behavior.mdx`, #16424, #49448 and its branch, #49539, and Bun's issues and pull requests on it since; runs, with that release, the reproduction above, both halves, and the variants that the paragraph also states, a late rejection without listeners and `process.exit(3)`; adds that release to those that the paragraph and the comments name, where they hold there; and tells the user what changed.
- The reproduction stays in this record, not in the tests: it tests Bun.
- When a Bun release calls a Worker's listeners under `bun test`, or ends such a Worker with code 1 after an uncaught exception, as #49539 would, the paragraph names that release as the first that doesn't do as it says, and the comments of the bridge and of the test say so. A release with #49539 also ends a Worker with code 1 after a late rejection that nothing handles, which the paragraph then states for that release.
- racku requires no Bun release for this bug, so no decision on its minimum Bun version follows from a fix: racku's code and tests need no change, since the tests of the bridge's catch run under `rack start`, and those that match the code of a `sled` device's crash in their own process accept any code.

### Until 2027-01-19

- The watch of this bug ends with the others' on 2027-01-19: the Agent then runs the reproduction again, and brings the state of all five back to the user.

## Alternatives

- **Report it, as an issue of Bun's, or on #16424, #49448, or #49539.** Bun's maintainers would learn that the bug reaches programs, and not only Bun's own tests, which #49448 says no user had reported. The user had the other bugs watched before any report, and reports wait for the user's word; this record holds the report ready.
- **Not a bug, but Bun's design.** Bun means the test runner to come before the `process` listeners on the thread that runs the tests, as #44844 says, and as Bun's `main` documents. But the flag that carries that precedence holds for the whole process, and a Worker runs no test: the test runner counts nothing of the Worker's error, so the Worker only loses the handler and the exit code that it has outside `bun test`, and that #49448 says Node.js gives it. Bun's bot proposed the fix three times, and Bun's own tests work around it, as Background says. The documentation of 1.4.4, which shows the listeners working in a test setup file, is weaker support, since it doesn't hold on the thread that runs the tests either. The record states Bun's side, so that a report can say why a Worker differs from that thread.
- **A workaround in the bridge: an `error` listener that names the cause.** Under `bun test`, the Worker's own `error` listener runs before the Worker ends, so the bridge could end its child there and report `bridge failed: <error>`. The Worker ends all the same, as #16424 has it, so the bridge still couldn't wait for the group, and the main thread would still take its part of the path of a bridge that ended too soon. It would add a second path of failure to the bridge, for test runs only, which needs tests of its own, while racku's own tests already run the bridge's catch under `rack start`, and the reference states the difference. Declined: the fault stays contained without it, and one path is simpler to keep right.
- **A workaround in the bridge: a graph of `Bun.ModuleGraph`, whose `onError` takes the bridge's errors.** Bun asks a graph's `onError` before the test runner, so it would take what the bridge's own code throws, under `bun test` too. But the error of a frame on the child's IPC channel that Bun can't take doesn't reach it, even under `bun`, as rounds 1 and 3 of this decision's review found, and that frame is the failure that the bridge's catch is for. Declined: it would change how the bridge's code runs, and leave that failure as it is.
- **Hold code 0 in racku's tests.** A test that a `sled` device's crash by an uncaught exception names code 0 under `bun test` would show a fix of Bun's, but it would fail on the day a release fixes the bug, in CI's job on the latest Bun, though racku's code would be right. The reference names the releases on which the behavior was seen, so that it stays true when a later release changes it, and the watch runs the reproduction and extends those releases instead; the tests keep accepting any code.
- **Have the tests that start racks start them in a subprocess.** It would hide the difference in racku's own tests, but builders' tests, and the bench, start racks in the test's process. The tests of the bridge's catch already run under `rack start`; the others need no change.

## Impact

- `docs/reference/reports.md#the-log`: the paragraph on a rack that a `bun test` process starts, after the crash details of a `chassis` device; the crash detail `bridge exited with code <n>`, which points to it in place of its own sentence on `bun test`; and the warning of a bridge that ended before it reported its child's exit, which points to it.
- `docs/guides/testing.md#crashes-and-hangs`: a sentence on a device's own `process` listeners under `bun test`, with a link to the paragraph.
- `src/chassis/bridge.ts`: the comment where the bridge registers its listeners names this bug, and what the main thread does under `bun test`.
- `test/chassis.test.ts`: the comment of "a frame that the bridge can't take" names this record, and the releases of Bun on which the bug was seen.
- `AGENTS.md`: the line on Bun's bugs under "Current state" names this record.
- No other change to the code or the tests.
- Follow-up: the watch, until 2027-01-19.

## Decision process

- **2026-12-16, what started it.** P2's second stage found the bridge's half, and recorded it in the chassis decision's Implementation; the reference states it. P2's verifier left watching or reporting it to the user. The Agent asked the user, in its report on P2, whether to record it as a fifth Bun bug under watch, by a decision, with nothing sent upstream. The user answered on 2026-12-16: "Bun的这个问题也记录下来" ("Record this Bun problem too"). A decision records each watched bug, as the earlier watch decisions do.
- **2026-12-16, what was read, run, and searched for the draft.**
  - Read: the three files of the four watch decisions; the chassis decision's Ending and crashes and Implementation; the details decision's A bridge that doesn't end, or ends too soon; the strings decision's A message that its receiver can't take; `src/chassis/bridge.ts`; "a frame that the bridge can't take" in `test/chassis.test.ts`; `docs/reference/reports.md#the-log` and `docs/reference/limits.md`.
  - Run, with Bun 1.4.4 on Linux, x64, in a scratch directory: the reproduction above under `bun` and `bun test`; the variants that the bug's record lists, through a copy of `watch.ts` that posts the variant's name to the Worker first; and a test file's own `process.on("uncaughtException")` under `bun test`. The same with Bun 1.4.5, from npm's `@oven/bun-linux-x64@1.4.5`, and with the canary `1.5.0-canary.1+25b69b447`, from the release `canary` of `oven-sh/bun`, which also ran the reproduction with `test` and `expect` from `"vitest"`.
  - Read on GitHub, without writing anything there: `src/jsc/VirtualMachine.rs` at `bun-v1.4.4` and at `main` (`25b69b447`); `src/runtime/cli/test_command.rs` at `bun-v1.4.4`; `docs/test/runtime-behavior.mdx` at `bun-v1.4.4`, `bun-v1.4.5`, and `main`; #10226 and #44844, with their closing comments, and #16424's first post, but not its comment.
  - Searched: `gh search issues --repo oven-sh/bun` with `uncaughtException`, which listed #16424, #10226, and others about the main thread; and with `worker uncaughtException "bun test"`, `Worker process.on uncaughtException test runner`, `worker unhandledRejection bun test`, `uncaughtException worker not called`, `bun test worker error event uncaught`, `uncaughtException worker`, `worker test runner error`, `Worker uncaught bun test`, and `worker_threads uncaughtException`, each as one argument, which GitHub took as a phrase, so that each found nothing; and `gh search code --repo oven-sh/bun` with `onUnhandledRejection`, and `isBunTest.store`. No search of pull requests.
- **Draft, 2026-12-16, by the Agent (Opus 5.5).** It recorded the listeners' half only, said that no issue of Bun's names it, and found no pull request. The drafter held that it doesn't go to Fable: it changes no behavior of racku, only comments, a sentence of the reference, and `AGENTS.md`; it changes no security rule; it breaks nothing; and its tradeoff is clear by the goals' order, since the fault stays contained either way, and a second path of failure in the bridge would serve test runs only.
- **Round 1, 2026-12-16.** A fresh agent on Opus 5.5, which hadn't drafted the decision, was given the decision with its record so far, the rules of the review and the record, the decisions, code, tests, and reference that it cites, Bun's repository on GitHub to read, and the drafter's scratch files and Bun builds, without the drafter's conclusions. It read them; read `src/jsc/web_worker.rs` and `test/js/node/worker_threads/worker_threads.test.ts` of Bun's, #35829, #36445, #49448, #44844, #45575, #42032, and #49571, and Bun's types of `Bun.ModuleGraph`; searched Bun's issues and, with `gh search prs --repo oven-sh/bun isBunTest worker`, its pull requests; ran the reproduction and its variants on the three builds, and probes of its own, in a scratch directory that it removed; and ran `bun run check:decisions`. Every output of the reproduction matched the draft, and so did the code and documentation of Bun's that it cites. It held that the decision doesn't go to Fable, as its findings correct facts and add sources, and the new alternative doesn't make the tradeoff unclear, and that nothing in it is left for the user, since it reports nothing outside `DreamZora/racku` and keeps reports waiting for the user's word. Its findings, as it numbered them:
  - 1, blocking: "No issue of Bun's names a Worker's listeners under `bun test`" contradicts #16424, which the record says was read: its author wrote on 2025-01-22 that the listener works, "just not in tests". Made: Background quotes the comment, the claim went, and the watch reads #16424.
  - 2, blocking: Bun's pull requests for this bug were missing, since only issues were searched: #36445, #35829, and #49448, all of Bun's bot, all closed unmerged, #49448 on 2026-12-14 with its branch kept; #44844's word on #36445; and the three workarounds in Bun's own tests. Made: Background lists them, and Alternatives uses them; the watch reads #49448 and its branch; the record lists the searches.
  - 3, blocking: the same check leaves a Worker that an uncaught error ends with exit code 0, where `bun` gives 1, so that a `sled` device's crash in a rack that a test starts names code 0; and "Nothing else changes" once Bun fixes it was wrong. Its probes: a Worker without listeners ended with code 1 under `bun` and 0 under `bun test`; a `sled` device's crash through racku's `start()` named code 1 under `bun` and 0 under `bun test`, on 1.4.4 and the canary; a `chassis` device's named code 1 in both. Made: the bug's record has both halves, Background states the effect on `sled` devices, the reference states it, and the watch's step for a fix covers it.
  - 4, blocking: "No workaround keeps the Worker running" is false: under `bun test`, the `onError` of a graph of `Bun.ModuleGraph` took a Worker's thrown error and rejection, and the Worker ran on; the error of a corrupt frame on a child's IPC channel didn't reach it, even under `bun`, so the decision's conclusion for the bridge holds. Made: the statement names the graph and its limit, and Alternatives declines the graph for the bridge.
  - 5: a test that starts such a Worker passes without an `error` listener on the parent too, and nothing then reports the error. Made.
  - 6: the counter that "counts the error" and the test runner's count read as a contradiction. Made: the record names the VM's own counter, and says that the test runner counts nothing.
  - 7: "Neither version says anything about Workers" is wrong of the page, which mentions a worker outside the section. Made: "neither version of the section".
  - 8: the main thread's kill of the group and its wait hold on Linux and macOS only. Made: the Decision says what it does on Windows.
  - 9: "not for filing" disagreed with "holds the report ready". Made: the record is to file, or to add to #16424 or #49448, only at the user's word.
  - 10: the record so far: "the four watch decisions" are three files; `test_command.rs` wasn't listed as read; the searches and the variants' sources were missing; it needs its open questions and what wasn't checked before acceptance; and the line of `AGENTS.md` opens with workarounds, which this bug has none of. Made, except the line of `AGENTS.md`, which comes with the implementation.
  - The drafter checked findings 1 to 3 before making them: #16424's comment, the states and texts of #35829, #36445, #49448, and #44844, the lines of Bun's tests, `web_worker.rs` and `VirtualMachine.rs` at `bun-v1.4.4`, and a Worker without listeners under `bun` and `bun test`, with code 1 and 0; and a test without an `error` listener on the parent, for finding 5. The changes go beyond wording, so a further round reads them.
- **Round 2, 2026-12-16.** A fresh agent on Opus 5.5, which had neither drafted nor reviewed the decision, was given the same, with the record so far. It read them, and `src/instance.ts`, `src/worker.ts`, the tests that hold a crash's code, `docs/guides/testing.md`, and `docs/guides/faults.md`; read Bun's `VirtualMachine.rs` and `web_worker.rs` at `bun-v1.4.4` and `25b69b447`, its documentation at the three versions, its tests, #16424, #10226, #49571, and #44170, and #35829, #36445, #49448, #44844, #44833, #45575, and #42032, with their comments and reviews; searched Bun's issues with separate keywords, `worker uncaughtException test`, `worker unhandledRejection test`, `worker exit code 0 test`, `worker isBunTest`, `Worker process.on test runner`, `worker error bun test exitCode`, `worker_threads uncaughtException`, and `worker uncaught exception bun test listener`, which found no other issue that names it; ran the reproduction as the decision gives it, both halves, its variants, and probes of its own on the three builds, among them racks through racku's `start()` with `test/fixtures/devices/probe.ts` crashing by a throw, a rejection, and `process.exit(3)`, as `sled` and `chassis` devices, under `bun` and `bun test`, in a scratch directory that it removed; and ran `bun run check:decisions`. It found round 1's findings resolved as the record says, and every output and source that it checked as the decision gives them, but for the findings below. It held that the decision doesn't go to Fable, as its findings correct facts and sharpen the paragraph without changing the choice, and that nothing in it is left for the user, since it reports nothing outside `DreamZora/racku`, keeps every report waiting for the user's word, and records the exit code's half within the user's "Record this Bun problem too", as both halves come of one cause. Its findings, as it numbered them:
  - 1, blocking: the exit code's half holds for a crash by an uncaught exception only, so that the draft's paragraph would have been false: a Worker that ends on a rejection that nothing handles exits with code 0 under `bun` too, by Bun's default mode (`VirtualMachine.rs`, lines 4305, 4587, and 4588), as #49448's comment of 2026-11-22 and its "Not changed here" say, and `process.exit(n)` gives `n` in both. Its racks through `start()` named codes 1, 0, and 3 for a `sled` device's throw, rejection, and exit under `bun`, 0, 0, and 3 under `bun test`, and 1, 0, and 3 for a `chassis` device's in both. Made: every statement of the code's half names a crash by an uncaught exception; Background, the bug's record, and the paragraph state a rejection's code 0 and that of `process.exit(n)`; and the statement of the tests that accept any code names those that match a `sled` device's code, and `test/hotplug.test.ts`'s code 3.
  - 2, blocking: the draft gave the wrong reason why the Worker ends: the Worker's `on_unhandled_rejection` (`web_worker.rs`, line 724) is its error handler, from line 1143, which posts the error to the parent (line 1216), runs its `exit` listeners (line 1231), and requests its termination (lines 1232 and 1245), on which its loop stops (lines 958 to 961); that handler ends a Worker outside `bun test` too, whenever no listener takes an error. Made.
  - 3: the paragraph left out that a `sled` device whose own code takes its errors with `process` listeners serves on under `rack start`, and crashes in a rack that `bun test` starts; it reasoned so from the reproduction, without a probe through racku. Made, after the drafter's probe below.
  - 4: the watch: (a) it should read the Worker's error handler too; (b) it should say that racku raises its minimum Bun version for no release of this bug; (c) a rejection's code 0 is Bun's apart from this bug, and stays in the reference. Made.
  - 5: the open questions and what wasn't checked should be written before round 3, which reads them, with this round's entry. Made.
  - 6: no test holds the paragraph's statements on `bun test`, by design, which the documentation's tests allow, since they go by section; the decision should say so, and name what tests hold. Made.
  - 7, of wording: (a) lines 2163 and 4503 are those of the checks, and the functions start at 2144 and 4482; (b) the bug's record cited this decision's review and "the checks above", where it should stand alone; (c) on Windows, the bridge kills the child, whose job object ends the rest, and waits for no group; (d) "outside `bun test`, such as under `rack start`", since `rack dev`, an executable, and `start()` under `bun` behave as `rack start` does. Made.
  - Beside the decision, it noted Bun's open issue #45365, by which an exited child of `Bun.spawn` is sometimes never reaped inside `bun test` on macOS, which may matter for the `chassis` tests on macOS; the Agent reports it to the user, and it stays outside this decision.
  - The drafter checked findings 1 to 3 before making them: Bun's default mode and its default handler of rejections, and the Worker's error handler and loop, at `bun-v1.4.4`; #49448's comment and "Not changed here", and #45575's state; a Worker that ends on a rejection without listeners, with code 0 under `bun` and `bun test`, and one that calls `process.exit(3)`, with code 3 in both, through copies of the reproduction; the tests of racku's that hold a crash's code; that the functions of Bun's that the paragraph rests on have no branch by platform; and, through racku's `start()` with Bun 1.4.4, a `sled` device whose code registers `process.on("uncaughtException")` and throws in a task: under `bun`, it took the error, served on, and had no crash; under `bun test`, it crashed with `exited with code 0: <error>`, was reset, and served on. The changes go beyond wording, so a third round reads them.
- **Round 3, 2026-12-16.** A fresh agent on Opus 5.5, which had neither drafted nor reviewed the decision, was given the same, with the record so far, and the versions decision. It read them, and `src/chassis/host.ts`, `test/reset.test.ts`, and the fixtures of the chassis tests; read Bun's `VirtualMachine.rs`, `web_worker.rs`, `Execution.rs`, documentation, and tests, which matched the drafter's copies byte for byte, at every line that the decision cites; read #16424, #10226, #49571, and #35829, #36445, #49448, #44844, #45575, #44833, #49539, #50830, #43927, #34661, #48675, #42032, and #46007, with the diffs of #35829 and #49539; searched Bun's issues with separate keywords, and its pull requests with `isBunTest worker`, `worker uncaughtException bun test`, `worker unhandledRejection bun test`, `worker listeners bun test`, `is_main_thread isBunTest`, and `worker exit code bun test`; ran the reproduction as the decision gives it, both halves, its variants, a late rejection, `process.exit(3)`, `"vitest"` on the canary, `bun test --isolate` and `--parallel` on 1.4.4, `Bun.ModuleGraph` on the three builds, and racks through racku's `start()` with `sled` and `chassis` devices crashing by a throw, a rejection, and `process.exit(3)`, a `sled` device with its own listeners, and a corrupt frame, in a scratch directory that it removed; and ran `bun run check:decisions`. Every output and source matched the decision, but for the findings below, and round 2's findings were resolved as the record says. It held that the decision doesn't go to Fable, since it changes no security rule, breaks nothing, and the tradeoff of its findings is clear, unless the drafter declined its first finding; that by its content nothing in it is left for the user; and that its first finding needs a change beyond wording, so that by the count of rounds the decision is left for the user. Its findings, as it numbered them:
  - 1, blocking, of substance: Bun's open draft #49539, mergeable and without a review, was missing: it carries #45575's worker half on, sets the exit code to 1 at the start of the Worker's error handler, and so would end a Worker with code 1 after an uncaught exception under `bun test`, which fixes the exit code's half and not the listeners', and after a late rejection that nothing handles under `bun` too, which would make the paragraph's code 0 of a rejection false; the sentences on #45575 and on the three pull requests left that out, and the watch's "pull requests on it since" wouldn't take up a pull request opened before 2026-12-16. Made: Background lists #49539, its state, and its effect, and corrects both sentences; the watch reads it, and its step for a fix says what a release with it changes.
  - 2, of substance, but its last part of wording: nothing would notice a Bun release that makes the paragraph false, since it named no release, the watch doesn't fire on a release, and CI's job on the latest Bun passes, as the tests accept any code; the watch ran both halves only, though the paragraph also states a rejection's code and that of `process.exit(n)`; and Alternatives said that racku "would be right", where its reference wouldn't. Made: the paragraph names the releases on which it was seen, 1.4.4 and 1.4.5, which the watch extends, with the comments; the watch runs the variants of a late rejection and of `process.exit(3)` too; and Alternatives says that racku's code would be right.
  - 3, of wording, and not to be declined, since it contradicted the probe: the test without an `error` listener on the parent passes only if it asserts nothing. Made.
  - 4, of wording, and not to be declined, since it was broader than its source: the code 0 of a rejection holds for a late rejection, in Bun's default mode: a rejection while a Worker's entry module loads ends it with code 1 under both, and `--unhandled-rejections=throw` or `strict` gives a late one code 1; a device's code runs after its Worker's entry has loaded, so its rejections are late. Made, in Background, Bun's code, the bug's record, and the paragraph.
  - 5, of wording: `test/hotplug.test.ts` holds code 3 for a device file that calls `process.exit(3)` while it loads, in the error of a file left out and of a failed start, not for a crash, and `test/chassis.test.ts` holds a `chassis` device's crash by `process.exit(3)`. Made.
  - 6, of wording and links: the decision departs from the details decision's "Only a defect of racku's ends a bridge so" without saying so. Made: the Decision says that it comes first there, for a rack that a `bun test` process starts.
  - 7, of links: the warning of a bridge that ended before it reported its child's exit points to the crash details, which would only point on to the paragraph, and Impact didn't list it. Made.
  - 8, of wording: the run with `bare-worker.ts` reuses the test's assertion, which fails on a Bun that fixes the bug too, so only the printed line counts there. Made.
  - 9, of substance, and optional: `docs/guides/testing.md` says that a device crashes when its code lets an exception go uncaught, while under `bun test`, where the bench runs, a device that takes its errors with `process` listeners crashes too. Made: the guide's section says so, and links to the paragraph.
  - 10, of wording: the versions decision has code that exists for a bug of Bun's name the bug and the release, while the decision had the test's comment name Bun's test runner without a release. Made: the comment names this record and the releases on which the bug was seen, and stays after a fix.
  - The drafter checked #49539's state, its diff's setting of the exit code in the Worker's error handler, and its words on a Worker's code inside `bun test`, before making finding 1, and found the lines of the details decision that finding 6 names. No round may review these changes, so the decision was left for the user, with that reason in a section `## Open questions`, which went when the user sent the decision back.
- **2026-12-16, sent back by the user.** The Agent reported the decision to the user in Chinese as left for the user: what it decides, both halves of the bug and their effects on racku, Bun's state, the change of round 3 that left it so, which no round had read, and the work that waits on it. It offered three answers: to send the decision back, which it recommended, so that the count of rounds starts again and a fresh reviewer reads round 3's changes; to accept it; or to change it. It also said that P3's test of a frame through the bench, which holds what a test's process shows of a bridge's own failure, runs against the decision's stance that no test hold code 0, and that the next round takes that up. The user answered: "bun哪个问题按你的建议来" ("For that Bun issue, go with your suggestion"), which sends the decision back. By [The review](261210_204253-agents-accept-decisions.md#the-review), its rounds count from one again; the rounds after this entry are numbered on from 4.
- **Open questions:** round 3, the last of the first count, left the decision for the user, since it needed changes beyond wording and links, and the user sent it back, as the entry above says. Rounds 1 to 3 raised no other question.
- **2026-12-16, added by the Agent: P3's test of a frame through the bench.** P3 of the `chassis` form, which landed on `chassis-form` after round 3, holds in `test/bench.test.ts` (`008821e`), through the bench in a test's own process, on Linux and macOS, what a frame that the bridge can't take shows there: the crash detail `bridge exited with code 0: TypeError: Unable to deserialize data.`, the warning of a bridge that ended too soon, the zombie, and the device serving again. P2's review had asked that a test hold those rows of the reference, and the Agent passed that on to P3 before this decision was drafted. So the Decision's "No test holds what the paragraph says that `bun test` changes" no longer holds for the bridge's half, and that test would fail on CI's job on the latest Bun once a release lets the bridge's listeners run, or ends its Worker with code 1, as #49539 would, which is what "Hold code 0 in racku's tests" in Alternatives weighs for a `sled` device's crash. The decision's next round, if the user sends it back, takes both up.
- **Not checked so far:**
  - Every probe ran on Linux, x64, only: the reproduction, its variants, and the probes of the drafter and of rounds 1 to 3. What the paragraph says for macOS and Windows rests on Bun's code of the two checks and of the Worker's error handler, which has no branch by platform; #49448 says that macOS and Windows weren't measured.
  - The zombie that a failure of a bridge itself leaves under `bun test` was seen on Linux only.
  - `Bun.ModuleGraph`'s `onError` was probed by rounds 1 and 3, on Linux only.
  - Node.js wasn't run: what the record says of it comes from #49448.
  - The changes that round 3 asked for, which no round has read.
