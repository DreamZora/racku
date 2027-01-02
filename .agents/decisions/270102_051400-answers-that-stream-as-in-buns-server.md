# Decision: A call's `signal` aborts at its provider before the rack cancels the stream of its answer, and `httpHandler` sends the chunks that Bun's server sends

Status: accepted

## Background

- [Byte streams in calls between devices](261118_071155-backplane-streams.md#cancellation-and-errors) lets a provider answer a call with a stream. The rack cancels that stream at its source when:
  - its reader leaves it;
  - nothing moves on it for its idle timeout;
  - the link to its caller ends, as when that device is replaced, crashes, or is unplugged;
  - a chunk isn't bytes;
  - its caller gives up the call;
  - the call fails after all, such as by the schema of its output.
- Of these, only the caller that gives up the call aborts the provider's `call.signal`, and that after the stream is cancelled.
- A handler written for `Bun.serve` ends its work by `request.signal`, such as the timer of server-sent events. There, that signal aborts when the client leaves, when nothing is sent for `idleTimeout`, and when the server stops, and the stream is cancelled next. In a device, `httpHandler` hands on `call.signal` as the request's.
- So in a device, the timer of such a handler goes on after its client has left. Its next `enqueue` throws `TypeError: Invalid state: Controller is already closed`, which nothing catches, and the device crashes. Four clients that leave within a minute take it past the [crash limit](../../docs/reference/limits.md#supervision-and-history): it's `faulted`, and all its routes answer 503 until something replaces it.
- [The standard HTTP panel](261118_071513-http-panel-device.md#requests) has a client that disconnects cancel the call and its streams. The guide says that the request's `signal` aborts when the client goes away. Once the head of the answer has gone, the panel cancels the stream alone.
- `Bun.serve` also sends text that a handler enqueues, such as `controller.enqueue("data: 1\n\n")`. `httpHandler` takes `Uint8Array`s alone. It answers 502 when the first chunk is text and comes at once, and then lets the source go on for good, whose chunks nobody takes.
- Bun's documentation has both forms: its [guide to server-sent events](https://github.com/oven-sh/bun/blob/main/docs/guides/http/sse.mdx) enqueues text, the first at once, and its [page on streams](https://github.com/oven-sh/bun/blob/main/docs/runtime/streams.mdx) ends a wait by `req.signal`. So agents write devices in them, and nothing warns them. A device whose work ends by the `signal` even serves well until its first client leaves.

### Evidence

The Agent and the reviews probed this on 2027-01-02, on Linux with Bun 1.5.0.

- **How `Bun.serve` ends an answer.** A handler answers with a stream to which it adds an event every 20 ms, or every 2.5 s with an `idleTimeout` of 1 s:

| What ends the answer | What the handler hears, in order |
|---|---|
| The client leaves | `request.signal` aborts; the stream's `cancel` |
| Nothing is sent for `idleTimeout` | `request.signal` aborts; the stream's `cancel` |
| `server.stop(true)` | `request.signal` aborts; the stream's `cancel` |
| The request is a `HEAD` | the stream's `cancel`, without a reason |
| A chunk that it can't send, such as a number | the stream's `cancel`, with a `TypeError` |

- **A listener that closes the stream,** as the `signal` aborts, can do so in `Bun.serve`. The stream's `cancel` then comes only when chunks still wait in it.
- **What `Bun.serve` sends:** text, as UTF-8, also as a `String` object, and the bytes of an `ArrayBuffer`, of a `SharedArrayBuffer`, and of each view of one, such as a `Uint8Array` or a `Uint16Array`. It breaks the connection at any other chunk: a number, an object, a `Blob`, `null`, and `undefined`.
- **racku 1.2.0.** A device answers in the same way, and as its `signal` aborts, it clears its timer and closes the stream. Each of these crashed it, as `sled` and as `chassis`:

| What ends the answer | What the device hears |
|---|---|
| Behind the HTTP panel: the client leaves, or the request is a `HEAD` | `cancel`, `RACK_CANCELLED` |
| Behind the HTTP panel: nothing comes for `idleTimeout` | `cancel`, `RACK_TIMEOUT` |
| Behind the HTTP panel: the panel is restarted | `cancel`, `RACK_LINK_DOWN` |
| A call of another device: the reader leaves | `cancel`, `RACK_CANCELLED` |
| A call of another device: nothing moves for `streamTimeout` | `cancel`, `RACK_TIMEOUT` |
| A call of another device: that one is restarted | `cancel`, `RACK_LINK_DOWN` |
| A call of another device: the caller gives up once it has the answer | `cancel`, and then the `signal`, `RACK_CANCELLED`, where closing the stream throws |

- **Four clients** that left such a device within 6 s, one after the other, left it `faulted` on 1.2.0. Its other route then answered 503.
- **Other forms on 1.2.0,** behind the HTTP panel, as the client leaves:

| The answer | What happened |
|---|---|
| An `async` generator of bytes or of text | it stopped |
| The stream of another server, from `fetch` | it stopped |
| A stream with a transform, such as `pipeThrough(new TextEncoderStream())`, whose source ends by the `signal` | the device crashed |
| A `direct` stream of Bun's, which ends by the `signal` | it went on for good |
| A stream of text, whose first chunk comes at once, as in Bun's guide to server-sent events | the client got 502, and the source went on for good |
| A stream of text, whose first chunk comes later | the client got the head alone, and the device crashed |
| The generator of Bun's page on streams, which waits for a message with the `signal` | the wait went on, and with it the generator and its listener, until the next message |

- **Other chunks on 1.2.0.** One that `Bun.serve` can't send either got 502 when it came at once, and the source went on for good. Later, it broke the connection, and the device crashed. But a later `undefined` ended the answer as if it were whole.
- **What the log says on 1.2.0.** The panel warns of a request that fails, such as by a first chunk that can't go. It says nothing of a response body that fails once it streams, or that moves nothing for `idleTimeout`: the client's connection breaks, and Bun prints the error with its stack to the standard error of the process, each time.
- **An answer with a stream, and with headers that HTTP refuses,** got 502 on 1.2.0, and its source went on, since the panel left the stream uncancelled, with a reader that nobody used. Only a device that implements `http/v2` by hand can give such headers.
- **Both rules below, as a prototype,** on 1.2.0, and on the line that brings connected racks: the device heard its `signal` abort in each of these cases, with the code that `cancel` had before, and none of the ways to end an answer crashed it, in either form. It was `online` after the four clients. Each source of the other forms stopped, the client got the text, and the example of Bun's guide worked as it stands there. Of the 42 tests that it adds to the suites of streams and of the HTTP panel, 33 fail on the code from before, and the other 9 hold what was right. Two tests from before now look at the `signal` and at the log as well, and fail there, too.
- **What the first rule breaks.** The first review found two devices that work on 1.2.0, and that crash with the prototype as a client leaves. Under `Bun.serve`, both fail in the same way, the first with an unhandled rejection, and the second as the `enqueue` of its timer throws:
  - One passes its `signal` to a `fetch`, answers with one branch of the body's `tee()`, and fills a cache from the other. On 1.2.0 the cache fills. With the prototype the other branch fails too, and the device lacks a `catch` for that.
  - One closes its stream in a listener of the `signal`, inside a `try`, and clears its timer in `cancel` alone. On 1.2.0, `cancel` comes, and the `signal` stays silent. With the prototype, the listener closes the stream, no `cancel` comes, and the next `enqueue` of the timer throws.

## Decision

- **Before the rack cancels the stream of a call's answer, it aborts the call's `signal` at the provider, with the same error.** So the `signal` says that nobody takes the answer any more, and `signal.reason` says why:

| What ends the answer | The code |
|---|---|
| The caller gives up the call, or the reader leaves the stream | `RACK_CANCELLED`, or the code of a `RackError` with which the reader cancels the stream |
| Nothing moves for the stream's idle timeout | `RACK_TIMEOUT` |
| The caller's device is replaced, restarted, or unplugged, or it crashes | `RACK_LINK_DOWN`, or `RACK_DEVICE_FAULT` when it crashed |
| The connection to the caller's rack breaks | `RACK_CANCELLED`, since the [switch](261226_183908-connected-racks.md#calls), which made the call in this rack, gives it up |
| A chunk isn't bytes | `RACK_INVALID_OUTPUT` |
| The call fails once its provider has answered with a stream, such as by the schema of its output | `RACK_CANCELLED`, or `RACK_INVALID_OUTPUT` for an answer that can't leave a child process |

- **The `signal` comes first, and the stream's `cancel` next,** as in `Bun.serve`, also where the caller gives up the call. So a listener of the `signal` can still close the stream. The `cancel` then comes only when chunks still wait in it.
- **Also where `Bun.serve` cancels the stream alone:** for a `HEAD` request, and at a chunk that can't go.
- **A stream that the provider has locked itself,** such as with a reader, fails the call with `RACK_INVALID_OUTPUT`, as before. The rack can't cancel it, so the `signal` alone says so, with the `RACK_CANCELLED` of the table's last row.
- **It doesn't abort:**
  - once the source has ended, or failed, by itself;
  - after an answer without a stream, or when the implementation throws;
  - when the provider's own instance ends, such as by a hot swap, whose streams the rack cuts after `drainTimeout`. That instance hears its `deactivate` and `powerOff`, and then ends with all that runs in it.
- **`httpHandler` sends the chunks that `Bun.serve` sends:** text, as UTF-8, and the bytes of an `ArrayBuffer`, of a `SharedArrayBuffer`, and of each view. They count toward its `streamThreshold` by their bytes. A `String` object, which nobody makes on purpose, stays out.
- **Any other chunk goes on to the rack,** also one that comes at once. The rack fails the stream with `RACK_INVALID_OUTPUT`, and tells its source so by the `signal` and the `cancel`. The client's connection breaks, as with `Bun.serve`.
- **The HTTP panel warns of each response body that fails as it streams,** at its first chunk or later, since the client gets no more than a connection that breaks. The warning, `a response body failed`, has the route target, the code, and the error. Like the panel's [warnings of requests that fail](261122_011655-security-review-fixes.md#the-http-panel-and-listeners), it comes at most once a minute for each code and route target, and says how many came since the last one. Two cases are apart:
  - A body that moved nothing because its client took nothing more gets the warning that a body sent whole has for that, `a client stopped reading its response`.
  - A client that leaves is no failure, and gets none.
- **The panel cancels a stream that it can't pass on,** because HTTP refuses the answer's headers, with `RACK_INVALID_OUTPUT`, and so its source hears of it.
- **The streams of connectors stay streams of bytes,** as [`stream()`](../../docs/guides/data.md#streams) says, since the device at the other end reads them as such.
- **Between [connected racks](261226_183908-connected-racks.md#calls),** whose implementation isn't on `main` yet, the cancel of a stream goes on to the provider with its code, and aborts the `signal` there. The uplink has a step that would get in the way, and leaves it out: once the `signal` of its own caller aborts, it also gives up a call that has its answer already. With that step, the provider would hear `RACK_CANCELLED` in place of the code.
- **Nothing else changes.** `httpHandler` hands the same `signal` on as the request's, and the HTTP panel goes on to cancel the stream when its client leaves, which now aborts that `signal`.

## Alternatives

- **The stream's `cancel` first, and the `signal` next.** The second device that the rule breaks would go on working. But one that closes its stream as the `signal` aborts would crash, since closing a stream that is cancelled throws. That is the form that `Bun.serve` serves.
- **The panel gives up the call when its client leaves,** as its decision says. That covers this case alone. A panel that is replaced, a client that gets nothing for `idleTimeout`, and every caller but the panel would still crash the device.
- **`httpHandler` gives each request a `signal` of its own,** which also aborts as the answer's stream is cancelled. That covers HTTP alone, and costs each request one more controller and a signal that joins two, where [the panel's speed](261118_195832-faster-panel-responses.md) counts.
- **Leave it, and have the guides ask for a `cancel` in each stream's source, and for bytes.** Who doesn't read that has a device that works in each test, and goes down in service. The usual form has to be safe by itself.
- **Wait for the next major version,** or have an option turn the rule on, since it can break a device that works. Until then, each device in the form of Bun's documentation would go down in service, and whoever needs the option doesn't know of it.
- **Abort the `signal` as each call ends,** as Go's HTTP server ends the context of a request. A device that counts the clients that left by its `signal` would count each one. A call that a provider starts with its `signal` and doesn't wait for, such as a note in a log device, would be cancelled.
- **Abort it also as the provider's own instance ends,** as `server.stop(true)` does. A server that stops leaves its process running, with all that its handlers started. An instance has its `deactivate` to stop that, which comes before the rack cuts its streams, and then its `powerOff`, and its thread ends with all that still runs in it. A listener would run right before that, and what it starts would be cut. The devices below that it has called hear of its end as their links to it end.
- **Go on answering 502 when the first chunk can't go.** The source has to hear of it by the `signal`, or the device crashes at its next `enqueue`. Only the rack can abort that, and it knows nothing of a stream that `httpHandler` refuses. Passing the chunk on takes no code of its own, and treats it as a later one. A client can do no more with a 502 than with a connection that breaks, and who runs the rack reads the reason in its log, either way.
- **Have the panel hold back the head until the first chunk has come,** so that it can answer 502 when that fails. A client of server-sent events then wouldn't see its connection open before the first event, which can come much later, and the panel would need a limit for the wait.
- **Leave the log as it is, where Bun prints each body that fails.** That goes to the standard error of the process, with a stack of racku's own code and without the route, and reaches neither `events()`, nor `rack ctl`, nor the dashboard.
- **Take text in the streams of connectors too.** A receiving device gets bytes, so a sender of text that isn't encoded is as likely a mistake as not, and the contract says what goes. A handler's `Response` has no such contract but Bun's.

## Impact

- **A provider hears more.** What it started with its `signal`, such as a call below or a request to another server, ends as the reader leaves the answer, and not only as the caller gives up the call. Until now, it went on for nobody, unless the stream's `cancel` ended it. A provider whose work has to go on after its reader has left doesn't pass its `signal` to that work, as for a caller that gives up today.
- **A device below,** to which a provider passes its `signal`, hears `RACK_CANCELLED` as that aborts, as for every caller that gives up its call. Where the provider passed on the cancel of its stream as well, that device heard the cancel's own code until now, such as `RACK_TIMEOUT`.
- **In racku itself:** the AI device's request for a chat's stream now ends by the `signal`, where the stream's `cancel` ended it before. The runs of `agentHost()` don't depend on the `signal` of a call.
- **Compatibility.** The reference promises a call "its signal", and no more. The guide to the HTTP panel says that the `signal` aborts when the client goes away, and that this cancels the call at the device, which becomes true while an answer streams. So both can come in a minor version. Its notes say what can break:
  - Work that a provider starts with its `signal` now ends as well when the reader of its answer leaves, or takes nothing for the idle timeout, and when that reader's device goes. The notes name the two kinds of device that [Evidence](#evidence) has, which count on a `signal` that stays silent then.
  - `signal.reason` can have codes other than `RACK_CANCELLED` and `RACK_TIMEOUT`: `RACK_LINK_DOWN`, `RACK_DEVICE_FAULT`, `RACK_INVALID_OUTPUT`, and one of the reader's own.
  - A chunk that can't go breaks the connection, where it got 502 when it came at once.
- **Goals,** as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since clients that leave while a device answers them no longer take down one that is written as for `Bun.serve`. A handler that waits before it makes its stream, and ends that by the `signal` alone, still crashes its device when the client left during the wait, as under `Bun.serve`: no listener hears of a `signal` that has aborted already. So the guide's example ends its work with its stream.
- **Who runs the rack** sees in its log, and with it in `events()` and on the dashboard, which route's answers break, and why, for every stream that fails behind the panel and not only for a first chunk. What Bun prints stays as it is.
- **Cost:** none for a call whose answer doesn't stream, and a check of each chunk's type in `httpHandler`, which it has today. The log gets at most one more entry a minute for each code and route target.
- **Tests:**
  - Each row of the table in [Decision](#decision), in both forms of the device, with what the `signal` and the `cancel` hear, and in which order, also for a source that closes its stream; and that the `signal` stays silent in the cases listed there.
  - Each way to make an answer without an end that [Evidence](#evidence) has, behind the panel. Its source stops, and its device goes on.
  - Each kind of chunk, at once and later, also against Bun's own server, and each kind that can't go.
  - The panel's warnings: of a chunk that can't go, at once or later, of a body that fails after its head, of one that moves nothing because its device sends nothing, and of one whose client takes nothing; one for many, and the number of the others in the next one; and none when the client leaves, asks for the head alone, or when the panel is replaced.
  - A stream whose answer has headers that HTTP refuses, whose source hears of it.
  - The guide's example, whose device stays `online` after more clients have left than the crash limit allows.
  - The same `signal`, with its codes, across connected racks.
- **Documentation:** the guide to the HTTP panel, with [Requests](../../docs/guides/http.md#requests), which also says what the log's `a stream chunk must be a Uint8Array` means for a response body, [Observation](../../docs/guides/http.md#observation), and a section on server-sent events; [Streams](../../docs/guides/data.md#streams); the [limits of the panel](../../docs/reference/limits.md#the-http-panel); and the JSDoc of `CallContext` and `httpHandler`.

## Decision process

- **Start:** on 2027-01-02, the last review of the implementation of [connected racks](261226_183908-connected-racks.md) found that a device whose handler ends its work by the `signal` goes on, or crashes, once the reader of its answer has left, and that one rack of 1.2.0 alone does the same. On 2026-12-10 the user had asked that known defects be fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too").
- **Read:** the decisions that [Background](#background) and [Decision](#decision) name; `serve()` and `drop()` in `src/worker.ts`, `src/streams.ts`, `src/std/http.ts`, `src/std/http-panel.ts`, `src/ai/device.ts`, and the uplink and the switch in `src/racks/`; the guides; and Bun's documentation.
- **Measured and probed:** what [Evidence](#evidence) has, in worktrees under `.scratch/`: under plain Bun, on 1.2.0, and with the prototype, in both forms of the device.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2027-01-02: both rules.
- **Round 1,** on 2027-01-02, by a fresh agent on Claude Opus 5.6, the drafter's model, which got draft 1, the linked decisions, the code, 1.2.0 and the prototype in worktrees of their own, and the probes with their outputs, and not the Agent's conclusions. Its verdict: one `signal`, aborted first, for every caller, is right, and no alternative is better, but its findings 1 to 6, which it held blocking, need changes and another round. It said that the decision goes to Fable, since the first rule breaks devices that work on a released version. Its twelve findings:
  1. (blocking) A first chunk that can't go was to be cancelled without the `signal`. A handler that stops by the `signal` alone then crashes its device, where 1.2.0 answers 502 and goes on. → Such a chunk goes on to the rack, like a later one, as the reviewer proposed and tried.
  2. (blocking) "Nothing else changes" wasn't so for connected racks: the uplink gave up the answered call ahead of the stream's cancel, and the provider heard `RACK_CANCELLED` in place of each other code. → [Decision](#decision) says that the uplink leaves that out.
  3. (blocking) The provider hears `RACK_CANCELLED` when the connection to the caller's rack breaks, and not the code with which the connection ended. → The row is corrected, and a row of its own.
  4. (blocking) "Whatever the reason" had an exception: a provider whose own instance is replaced hears neither. → Stated, with a test.
  5. (blocking) Two devices that work on 1.2.0 crash with the rule. → [Evidence](#evidence) and [Impact](#impact) name both, and the release notes will.
  6. (blocking) "Whatever ends the connection" in Background contradicted the first table of Evidence. → Corrected.
  7. The `cancel` does come after a listener has closed the stream, while chunks still wait in it. → Said.
  8. A later `undefined` ended the answer as if it were whole on 1.2.0. → In Evidence, and fixed by the second rule.
  9. `Bun.serve` also sends a `SharedArrayBuffer` and a `String` object. → The first is taken, and the second named as left out.
  10. No probe showed the last row of the table, and an answer that can't leave a child process has another code. → The prototype has the row now, with a test, and the row has that code.
  11. A client that leaves while the handler waits, before it answers, still crashes a device in the usual form, as in plain Bun. → [Impact](#impact) says so, and the guide's example no longer ends by the `signal`.
  12. A device below hears `RACK_CANCELLED`, where it heard another code. → In [Impact](#impact).
- **Draft 2,** by the Agent, on 2027-01-02, with these changes, and with the prototype brought in line with them. One case was added: a stream that the provider has locked. The alternatives of the `cancel` first, of a later major version, and of the 502 are new, too.
- **Round 2,** on 2027-01-02, by a fresh agent on Claude Fable 5.2, the review model that the user designated, which got draft 2, the record so far, the linked decisions, the code with the prototype, 1.2.0, and the probes with their outputs, and not the Agent's conclusions. It ran the new tests, six whole suites, and probes of its own. Its verdict: both rules are right, all twelve findings of the first round are settled, and no other place cancels an answer's stream; accept once its findings are made, of which the first, a change of substance, comes back to it for one more round. Its six findings:
  1. (blocking) A first chunk that can't go failed without a word in the rack's log, where 1.2.0 answers 502 and warns; the draft said that the reason is in the rack's output. In its probe, three clients in a row got a connection that broke, and neither the log nor `events()` had anything of it. The panel should warn of each streamed response body that fails, with the code and the route target. → [Decision](#decision) has the warning, with its tests, and the alternative is corrected.
  2. The notes named two devices, where the class is wider, and `signal.reason` can carry more codes. → [Impact](#impact) says both.
  3. The sentence on the uplink's step could be read as the opposite. → Split.
  4. The codes for a stream that the provider has locked were missing. → Named.
  5. Aborting as the provider's own instance ends was decided against, and not weighed. → In [Alternatives](#alternatives).
  6. The error `a stream chunk must be a Uint8Array` now reaches authors of handlers, whose chunks can be text. → The guide says what it means for a response body.
- **Draft 3,** by the Agent, on 2027-01-02, with these changes, and with the warning in the prototype. Two details of it are the Agent's: the warning of a client that stopped reading, which bodies sent whole had already, and none for a client that leaves. While it tried the ways in which a body fails, the Agent found that the panel left a stream uncancelled when HTTP refuses the answer's headers, which the draft corrects as well. The alternatives of a head that waits, and of a log left as it is, are new.
- **Round 3,** on 2027-01-02, by the agent of round 2, which got draft 3, what had changed since draft 2, and the code, and not the Agent's conclusions. It ran the suites of the HTTP panel, of streams, and of the guides, and probes of its own on each way in which a body fails. Its verdict: nothing blocks, its six findings are settled by the text and by the code, each body that fails gets one of the two warnings, and the right one, and their number is bounded; accept once one sentence is corrected, without another round. That sentence of [Evidence](#evidence) had the panel of 1.2.0 leave a stream whose headers HTTP refuses without a reader. The panel had taken one, which nobody used. → Corrected.
- **Open questions:** there was none.
- **Accepted by the Agent** (Claude Opus 5.6), on 2027-01-02, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. The grounds: on 1.2.0, clients that leave take a device down for good that is written as Bun's own documentation has it, and nothing warns its author; the rule is that of Bun's server, which holds for every reader of an answer, and not for the panel alone; Fable, whose conclusion binds, holds both rules right; no alternative covers as much, or breaks less; and the two kinds of device that it can break are named, and fail under Bun's server as well.
- **Not checked:** macOS and Windows, on which CI runs the tests; Bun later than 1.5.0, whose server could end an answer in other ways; and whether a device outside this repository counts on a `signal` that stays silent.

## Implementation

- Built on 2027-01-02, in the commit after the one that accepts this decision.
- **The `signal`.** In `src/worker.ts`, `serve()` keeps a `Served` for each call until the call's streams have ended. Its `abort()` aborts the `signal`, and then cancels the streams. The caller's cancel, the deadline, and the end of a link go through it. For every other reason, `onCancel` of `StreamOptions` in `src/streams.ts` runs right before the sending end of a stream cancels its source, and `cancelStreams()` tells `serve()` of each stream of a result that fails.
- **The chunks.** In `src/std/http.ts`, `bytesOf()` gives the bytes of a chunk, or none for one that can't go. At such a one, `bodyOf()` has the body stream, and `rest()` passes the chunk on as it is.
- **The panel.** In `src/std/http-panel.ts`, `watched()` says how a body ended, and whether Bun was asking for more then, which tells a device that sends nothing from a client that takes nothing. `warnOf()` and `warnOfStalled()` log it. `handle()` makes the `Headers` of an answer before anything reads its stream, so that it can still cancel that.
- **Connected racks.** `src/racks/uplink.ts` passes on the cancel of an answer's stream, and nothing of the call.
- **Tests,** by [Impact](#impact): in `test/streams.test.ts`, between two devices, and in `test/http-panel.test.ts`, behind the panel. `test/fixtures/devices/endless.ts` has an answer without an end in each form of [Evidence](#evidence), and `streamer.ts`, `web.ts`, and `big.ts` beside it have the rest. The chassis passes run both files with child processes. `test/guides.test.ts` has the guide's example, and `test/racks.test.ts` the `signal` across racks.
- **Mutations:** 53 changes of one line to this code, one at a time. A test fails for each.
- **Costs:** none that shows. Version 1.2.0 and this code ran in turn, five times each, on a Linux workstation. A call between two devices took 10.9 µs with both. The panel gave 74,700 small answers a second with 1.2.0, and 76,800 with this code. An answer of 1 MiB in 1,000 chunks took 2.52 ms, and 2.56 ms.
