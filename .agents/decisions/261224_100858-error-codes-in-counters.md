# Decision: Each counter of errors keeps the first 100 error codes apart, and racku's own always, and counts further ones together

Status: accepted

## Background

- `metrics()` counts failures by error code. A device counts those of each member that it provides, a caller those of each member that it calls, by [Call and event metrics](261116_035534-call-metrics.md#reading), and the main thread those of the calls from outside the rack, by [Counters for calls from outside the rack](261117_185225-outside-call-metrics.md#decision). The streams of a member's calls have such a counter of their own.
- A device gives its errors codes of its own. One that puts an id into them, such as `ORDER_17_NOT_FOUND`, adds a key to each of these counters with every such failure, and nothing bounds the keys. The main thread's stay as long as the device is in the rack. So a defect in one device slowly takes the memory of its callers, and of the rack.
- Each read of the counters takes longer too, and holds up the main thread. The dashboard reads them every 2 seconds.
- [Limits](../../docs/reference/limits.md) begins: "Every queue, backlog, retry, record, and wait in racku has a fixed bound". This record has none. The ports and members of the devices in the rack bound the counters' other keys.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since a fault has to stay in its device, and every record has a bound; and observability, since the codes that say what goes wrong have to stay readable.

### Evidence

With Bun 1.4.4 on the Linux workstation, on 2026-12-24, on `main` at `1c9d59a` and with the build of this decision. A device fails each call from outside the rack with a code of its own (`codes.ts`).

| Calls | `main`: the process grew by | A reply of `metrics()` | It took | With this decision |
|---|---|---|---|---|
| 10,000 | 42 MiB | 0.4 MiB | 5 ms | 42 MiB, 1 ms |
| 200,000 | 123 MiB | 7.8 MiB | 97 ms | 57 MiB, 1 ms |
| 1,000,000 | 407 MiB | 39.8 MiB | 680 ms | 58 MiB, 1 ms |

## Decision

- **Each counter keeps the first 100 error codes that it counts apart,** and counts a failure with a further one under `other`. A code that it keeps goes on counting under its own.
- **racku's own codes count apart at any time.** So a device that has used up the 100 hides neither its timeouts nor the calls refused for overload.
- **A code longer than 256 characters counts under its first 255 and `…`,** in the way that [a report cuts one](261210_222701-error-data-in-reports.md#the-bound).
- **An error with a code that isn't text counts as `RACK_DEVICE_FAULT`,** as JavaScript code can make one, and as it reaches the other end of the call. So both ends count the same.
- So a counter holds at most 113 keys, 100, racku's 12, and `other`, of at most 256 characters each, and its numbers still add up to the failures. This holds for every counter of errors, in both forms, and no option changes it.
- A caller still gets the whole code with its error.

Why 100: the codes of one member are the kinds of its failures, of which the devices of racku and of its examples have few. A device that has more than 100 has most likely put something else into them.

### Failure modes

| Failure | What happens |
|---|---|
| A device gives each error a code of its own | A counter shows the first 100, and the others under `other` |
| It then fails in a new way, with a code that means a kind | This counts under `other` too, and the callers get the code all the same. A swap that repairs the device starts only its own counters again. Those of its callers start again with their next instances, and the main thread's once the device leaves the rack |

- **Observation:** `other` in `errors` says it. The reference says there what to do: give the errors of one kind one code, and put what differs into their message or data.

### Tests

- `test/metrics.test.ts`: 120 codes, one of them of 300 characters, each through a call from outside the rack, a call between devices, and a stream. The provider's counter, the caller's, the main thread's, and those of the streams each keep 100 apart and count the others together, a code that they know and one of racku's own still count under their own, and the long one is cut. In another, a stream's reader cancels with an error whose code is a number: both ends count `RACK_DEVICE_FAULT`, and the call ends.
- `test/reference.test.ts`: the bounds that `docs/reference/limits.md#supervision-and-history`, `docs/reference/reports.md#metrics`, and `docs/guides/devices.md#data-and-errors` name are the ones that the code has, and the codes that count apart at any time are all those of racku's that `docs/reference/errors.md#codes` lists.

## Alternatives

- **Say in Limits that the codes have no bound.** A defect in one device would go on taking the memory of the main thread.
- **Drop the oldest code, or the rarest, for a new one.** The counter would follow what fails now. But a count that is dropped is lost, and readers, such as the dashboard, take the difference of two reads.
- **Refuse a code that holds an id.** No pattern tells an id from a kind, and devices that run on 1.1.0 would fail.
- **Have connectors declare their codes.** The contract would bound them, and callers would know them. But every connector would have to change, only for a counter.
- **racku's own codes like any other.** It is simpler. But a flood of codes then hides a timeout that first comes after it.
- **An option for the 100,** as `logLimit` raises [the log budget](261223_192543-log-budget.md#the-option). Past the 100, only the split by code is lost, and no device is known that needs more.

## Impact

- For users, only where a counter had more than 100 codes, or one of more than 256 characters, or that isn't text: `errors` counts the further ones under `other`, the long one under its start, and the last under `RACK_DEVICE_FAULT`.
- `countError()` and `errorCounts()` in `src/metrics.ts` take the place of four copies of the count, in `src/worker.ts`, `src/backplane.ts`, and `src/streams.ts`. `RackErrorCode` in `src/errors.ts` comes from a list of the codes, and stays the same type.
- Documentation: `docs/reference/reports.md#metrics`, `docs/reference/limits.md#supervision-and-history`, and `docs/guides/devices.md#data-and-errors`, where authors read which codes to give their errors.
- **The version:** it comes in a minor version, whose release notes state the change for users. It isn't a breaking change by [The version, and what it promises](261122_005312-first-formal-release.md#the-version-and-what-it-promises): the shape of `metrics()` stays, a record of numbers by code, and the reference of 1.1.0 already promises a fixed bound for every record. [The log budget](261223_192543-log-budget.md#the-version) isn't one either, on four conditions. The first three hold here too. The fourth, a documented way to raise the bound, isn't needed: an entry past that budget is lost, while a failure past this bound still counts, and its caller gets the whole code.

## Decision process

- **2026-12-24, the start.** A reviewer of another decision found the gap: 20,000 codes gave a reply of `metrics()` of 458 KB. The user had asked for the defects still open to be fixed: "还有未修复的缺陷也需要修复" ("defects not fixed yet need fixing too").
- **What was read.** The two decisions on the counters, `src/metrics.ts`, each place that counts an error, and the check of a `metrics()` reply in `src/protocol.ts`. Also the other records that the rack's main thread keeps for as long as it runs, in `src/rack.ts` and `src/backplane.ts`: the devices, the files, or the history bound each, or it is cleared, but for two that [round 1](#decision-process) found. `Instance.inFlight` kept each call from outside the rack that its device never answers, which a plain fix of its own bounds. And the ports that a device's listeners got, in `#ports` in `src/rack.ts`, grow with an instance that declares ports or host names which none before it had, by 16 at most each time. They stay so, since [a later instance keeps them](261118_070617-panels-as-devices.md#port-0), and no loop of a device's fills them.
- **Prototype,** 2026-12-24, by the Agent, on Opus 5.6, on `1c9d59a`. Its first form counted the further codes under `RACK_OTHER`. A test of the reference failed, which wants a row among the error codes for every `RACK_` code in the source, and this is none that an error has. Hence `other`. Each of 11 parts, taken out or changed on its own, makes the new test fail (`pool.ts`). The whole suite gave 2,463 pass, 13 skip, and no failure, and the chassis pass 616 pass, and no failure.
- **First draft,** 2026-12-24, by the Agent, on Opus 5.6.
- **Round 1**, 2026-12-24, by a fresh agent on Opus 5.6, the drafter's model, which got the draft with its record, its sources, the rules, the build at `08d8f49`, `main` beside it, and the drafter's two scripts, and not the Agent's conclusions. The Agent stopped it once, as the last call of its clean-up had waited for some two hours, and had it go on to its report without that call. Its verdict: another round, a short one, and not to Fable, since the tradeoff is clear, no security rule changes, and it holds this no breaking change. All seven findings were made, the first two of them blocking:
  - 1, blocking: `countError()` threw for an error whose code isn't text, before the call counted as finished. After `queueLimit` such calls, a need refused every other one for good (`overload.ts`, `nontext.ts`, `getter.ts`). Made as proposed, with a test, and [Decision](#decision) says it.
  - 2, blocking: [The version](#impact) called on the ruling for the log budget, one of whose four conditions doesn't hold here: a documented way to raise the bound. Made as proposed.
  - 3, against its source: the record said that every other record of the main thread is bounded or cleared, and two aren't (`unsettled.ts`: 20,000 calls that a device never answers left 198 MiB on `main`). Corrected above.
  - 4: `limits.md` promised 100 codes beside racku's own, and racku's own take places among the 100 when they come first. Corrected, with a comment in the code.
  - 5: nothing held the list of racku's codes in the code to the reference. A test does now.
  - 6: three wordings that said more, or less, than the code does. Made.
  - 7, optional: the guide where authors choose their codes didn't say that the errors of one kind need one code. It does now.
  - Beside this decision, it found two defects of `main` that have plain fixes of their own: a call whose input has a getter that always throws never ended, and the panel's record of the warnings that it holds back grew with each code that a device made up with the prefix `RACK_`.
- **Second build and draft**, 2026-12-24, by the Agent, on Opus 5.6, `02fd817`, moved onto four plain fixes of `main`, at `3997ee4`, which touch the same files. Two of them are those that round 1 led to; the others bound the calls and the subscriptions that wait at a provider whose event loop is blocked. Each of 14 parts, taken out or changed on its own, makes a test fail (`pool.ts`). The numbers of [Evidence](#evidence) are of this build before that move. The whole suite, with Bun 1.4.4: 2,472 pass, 13 skip, 0 fail. `bun run test:chassis`: 625 pass, 0 fail.
- **Round 2**, 2026-12-24, by another fresh agent on Opus 5.6, which got the draft with its record, the first draft and the first round's report with its scripts, the sources, the rules, the build at `02fd817` with the four fixes below it, `main` beside it, and the drafter's scripts, and not the Agent's conclusions. Its verdict: accept after changes of wording and of the build only, and not to Fable, since the tradeoff is clear, no security rule changes, and it isn't a breaking change. All eight findings were made. Two are on this decision, and neither is blocking:
  - 6: an input that can't be read, since a getter of it throws an `Error`, counted under `RACK_DEVICE_FAULT` at a need, and under `RACK_INVALID_INPUT` from outside the rack, though the rule is one for every counter. The fix of the calls that never ended has both count `RACK_INVALID_INPUT` now, and [Decision](#decision) says "an error with a code that isn't text".
  - 8: the commit of the build has to add its section on the implementation, and to correct the path of `errorCounts()` in [the decision on the reports](261210_222701-error-data-in-reports.md#implementation). It does both.
  - The other six are on the four fixes, 1 and 2 of them blocking. By the fix of the calls that wait at a provider, 1: a call whose input makes another as it is read shared its id, so one got the result of the other; 2: a drain ended while calls that their callers had given up still ran; 3: a call that a `chassis` provider's bridge refuses made room for others that the provider hadn't taken; and 4: two references and the guide didn't say what counts. 5: a getter that throws `null` still left its call unfinished. 7: the guide on HTTP didn't say which codes share a warning. All were made, 1, 2, 3, and 5 with tests: 1, 3, and 5 as the reviewer proposed them, and 2 by having a drain wait for the calls from outside the rack before it asks the instance, where the reviewer's asked it again after.
- **The build after that review**, 2026-12-24, by the Agent, on Opus 5.6: `6fa1df4`, moved onto the four fixes as changed, at `dce4cb3`. In this decision's part, only the line changed in which a need counts a failed call. Each of its 14 parts, taken out or changed on its own, still makes a test fail (`pool.ts`), and so does each of the 21 parts of the four fixes (`links/mut/pool.ts`). The whole suite, with Bun 1.4.4: 2,486 pass, 13 skip, 0 fail. `bun run test:chassis`, also with `--alternate`: 637 pass, 0 fail each.
- **The reviewer's look at the changes**, 2026-12-24: round 2's reviewer checked them, above all the new order of a drain, at which its proposal differed. It ran 14 ways into a drain in both forms (`drains.ts`), and each ended as on `main`; the numbers of its scripts for the findings came out right; and 12 suites next to the change, and the chassis pass of seven, had no failure. It found nothing blocking, and held the four fixes ready to land and its verdict on this decision unchanged. It asked for one wording: a note on [the implementation of the links](261116_024226-backplane-links.md#implementation) named results among what a drain takes last, where only pieces of streams are left. Made.
- **Open questions.** None.
- **Not checked so far:** macOS and Windows, though no part of the change reads a system.
- **Accepted by the Agent, 2026-12-24**, by [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#who-accepts). Two rounds reviewed it, each by a fresh agent, and every finding is resolved. The second accepted it after changes of wording and of the build only, which are made. No question is open, and nothing in the decision is left for the user. It breaks no documented API, changes no security rule, and its tradeoff is clear: past the first 100 codes of a counter, only their sum is left, in place of a rack whose memory one device can fill.

## Implementation

- Built on 2026-12-24: `countError()` in `src/metrics.ts` counts an error, in a counter that `errorCounts()` there makes, with the bound `CODES_MAX` and the key `OTHER_CODES`. `src/worker.ts`, `src/backplane.ts`, and `src/streams.ts` call it. `RACK_CODES` in `src/errors.ts` lists racku's own codes, of which `RackErrorCode` is made.
- Tests: `test/metrics.test.ts` and `test/reference.test.ts`, as [Tests](#tests) has them.
- The documentation: `docs/reference/reports.md#metrics`, `docs/reference/limits.md#supervision-and-history`, and `docs/guides/devices.md#data-and-errors`.
