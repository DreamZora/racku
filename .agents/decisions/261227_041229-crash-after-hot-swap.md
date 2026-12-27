# Decision: A device whose new instance crashes right after a hot swap starts again at once, beside the old instance that still answers what came to it

Status: accepted

## Background

- A hot swap installs the new instance, and then retires the old one, which first answers the calls, the requests, and the streams that came to it, for at most `drainTimeout`, 10 s by default, as [The swap sequence](261112_035943-hot-swap.md#the-swap-sequence) has it. The operation goes on, and ends, only once the old instance has ended.
- When the new instance crashes meanwhile, the rack counts the crash at once. But it resets the device, or takes it back to its known-good firmware, only once the old instance has ended. Until then the device has no instance: calls to it fail with `RACK_LINK_DOWN`, and nothing listens at its ports. Meanwhile, `status()` goes on showing it `online`, which means that an instance serves.
- So one long request at the old instance, such as a download, a stream of events, or an answer of an AI model, keeps a device down for up to `drainTimeout`, though the rack has its known-good firmware at hand. The code of 1.0.0 and 1.1.0 waits in the same way.
- [Probation](261117_005743-fallback-rollback-and-history.md#passive-fallback) is there for the update that passes its self-test and crashes on its first requests. That is when this comes about, since the old instance still has its last ones.
- A review of [the decision on the ports of listeners](261226_221627-listener-handover.md) found it on 2026-12-27. That one ended a part of such waits, for connections that have sent nothing, and left this one to a later change.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since the rack recovers from a bad update along the path that it has for it, without waiting for work that the recovery doesn't need.

### Evidence

Measured on 2026-12-27 on Linux with Bun 1.5.0, on a machine of 32 cores that ran other programs meanwhile, on top of that decision's implementation (`p9-crash.ts <port> 0 <form> 3000`, a probe beside the prototype). The old instance of a device with a listener has a request of 3 s in flight, and the new one crashes 50 ms after it has started to serve. This is the time from the crash until a new request to the device is answered, in three rounds for each form without this decision, and in three with each of its two prototypes:

| Form | Without this decision | With it |
|---|---|---|
| `sled` | 2.90 to 2.93 s | 28 to 70 ms |
| `chassis` | 2.87 to 2.91 s | 50 to 135 ms |

The old instance answered the request that it had in flight, in every round.

With a request of 2 s, `status()`, looked at in each turn of the main thread (`p10-state.ts <port> <form> 2000`), showed the device `online`, and no firmware, for 1.86 s (`sled`) and 1.80 s (`chassis`) after the crash, and then `resetting`. With this decision, it showed `resetting` from the crash on.

A start beside the old instance uses what a hot swap does already, as the code has it:

- A hot swap runs the two instances side by side, from the new one's `powerOn` to the old one's end. Once it has installed the new one, the old one gets no more calls and events than those that were on their way, and its listeners have stopped.
- A reset, and the fallback of one device, run beside the queue of operations today. They wait for the threads of the device that the rack is ending: the crashed instance's, and the old one's only from the end of its `powerOff` on.

## Decision

### Starting again beside the old instance

- When the new instance of a hot swap crashes while the old one retires, the device resets, or falls back to its known-good firmware, as soon as the thread of the new one has ended. The old one goes on with what came to it, for at most `drainTimeout`, as after every hot swap. A device that shares its probation with others waits, as [What stays](#what-stays) has it.
- **Once.** Beside the old instance, the device starts once. When that start fails, or its instance crashes, too, the next one waits until the old instance has ended, as every one did before. A device can hold something that only one instance can have, such as a lock on a file, without declaring `swap: "cold"`. Its start beside the old instance then fails, and so would each further one: within a second it would reach the crash limit, and be `faulted`, where it serves again today once the old one has ended.
- **A failure for want of a provider isn't that one,** a start that fails or an instance that crashes while a device that this one uses is down, or has been since that start began. The old instance has nothing to do with it. The next start comes when [After a crash](261224_055131-starting-once-providers-run.md#after-a-crash) has it, and beside the old instance again. What a device uses, and what is no such reason, is as there: a failure while only a device that is `faulted`, or one that uses this one in turn, is down uses up the one start.
- **Cold.** Firmware that declares `swap: "cold"` never starts beside another instance, so it waits for the end of the old one. The new firmware of a hot swap doesn't declare it. But the known-good one can, when the swap replaced a later version than that.
- **A device that waits** has the old instance wait no longer for connections that have sent no request. By [Requests that come to an instance that has left service](261226_221627-listener-handover.md#requests-that-come-to-an-instance-that-has-left-service), an old instance waits for these for up to 1 s, and so far no longer than until the new one has ended. Where the device starts beside it, it now waits for them as after any hot swap, since nothing waits for its end.

### What stays

- **The operation** goes on, and ends, only once the old instance has ended. `swap()` and `reload()` answer then, and what waits in the queue comes then, such as another swap, an unplug, and the rack's stop. So none of these meets an instance that no slot has.
- **A device that shares its probation with others,** as after an update that changed a contract between them, goes back in an operation of its own, which comes after that of the swap, since the operations ahead of it can change what goes back with it. So it is down until the old instance has ended, and in a reload until its further steps have, as before, whether others go back with it or not.
- **Crashes** count as before, a start that fails beside the old instance among them.
- **Events** go on as after any hot swap: the subscribers get those that the old instance still emits, each once, between those of the instances that come after it. As a subscriber, the device misses what comes while it is down, as after any crash, which is now the time of a start.
- **Two threads** at most, as [Stuck threads](261117_185131-ending-instances.md#stuck-threads) has it: the old instance's, and that of the one which has started again, or of a crashed one that is stuck. While a thread of the device is stuck, no other starts. The device is then `faulted`: at once when it is the thread of an instance that had started again and ran, and otherwise once the rack's wait for the old one is over, as when the start beside it gets stuck, unless the thread has ended by then.

### What an operator sees

- `status()` shows `resetting` from the crash on, also while a stuck thread keeps the device from starting, and then `online`, `degraded` after a fallback, or `faulted`. So it does for a device of a group replacement whose new instance crashes while others of the group still start, which waits for the end of the replacement, as before. And so it does for an old instance that crashes once its hot swap has failed, while the rack still ends the new one.
- While the next start waits for the old instance, the slot has the last failure as its error, and the log says at `warn` "`x` waits for its old instance to end before it starts again". `x resetting` comes once that has ended, as the start begins. For a device that shares its probation with others, `x crashed on probation; falling back to its known-good firmware` comes then, too.
- The `swap` event, the update's record in `history()`, and the log's `swapped` come as the new instance's thread ends, still before those of the fallback. When it doesn't crash, they come once the old one has ended, as before.
- The old instance's `power off` can come after the `power on` of the instance that has started again, and after a fallback with the same firmware, so the log and the events can end with `off` for a device that serves. `status()` says what runs.

### Failure modes

| Failure | Detected by | Outcome | Bound |
|---|---|---|---|
| The new instance crashes, or a watchdog bites, while the old one retires | its thread's end | The device resets or falls back beside the old one | one start: `hookTimeout` for its boot, and for each hook |
| That start fails, or its instance crashes | the start's hook, or the thread's end | It counts as a crash, and the next start comes once the old instance has ended | the later of two ends: that start's, and the old instance's, which takes `drainTimeout`, and `hookTimeout` for its `powerOff` and again for its thread |
| That start gets stuck | the rack, `hookTimeout` after it has ended the instance | It counts as a crash. Once the old instance has ended, the device is `faulted`, until a swap or a restart after the thread's end, or starts again when the thread has ended by then | — |
| The same, for want of a provider, as [Starting again](#starting-again-beside-the-old-instance) has it | the state of that one | The next start comes beside the old instance again, by the rules of [After a crash](261224_055131-starting-once-providers-run.md#after-a-crash), which also say whether the failure counts | as there |
| The known-good firmware is `cold` | what it declares | It starts once the old instance has ended | `drainTimeout`, and `hookTimeout` twice |
| The device shares its probation with others | the probation | It goes back once the operation has ended | the same, and the further steps of a reload |
| The new instance's thread is stuck | the rack, `hookTimeout` after it has ended the instance | The device is `faulted` once the old instance has ended, until a swap or a restart after the thread's end, as before | — |
| The instance that has started again gets stuck | the same | The device is `faulted` at once, until a swap or a restart after the thread's end. The old one still answers what came to it | — |
| The old instance's thread is stuck as it ends | the same | The instance that has started again serves on. The device has the stuck thread in its `status()`, as after any hot swap. When the next start still waits for the old one, the device is `faulted` instead, until a swap or a restart after the thread's end | — |
| The rack stops meanwhile | — | The stop comes after the operation, so the old instance finishes first | `drainTimeout`, and `hookTimeout` twice |

### Documentation

- The guide to faults, [Crashes](../../docs/guides/faults.md#crashes): when a device starts again whose new instance crashes right after its hot swap, that it does so once beside the old one, and what waits for that one.
- The guide to updates, [Fallback](../../docs/guides/updates.md#fallback): that a fallback doesn't wait for the old instance's calls as a rule, and that a device which shares its probation goes back once the operations before have ended, also alone.
- [The log](../../docs/reference/reports.md#the-log): the new entry, and the order of `powered on` and `powered off`.
- [Limits](../../docs/reference/limits.md): the wait for the old instance, and until when that one waits for the first requests of its connections.

### Tests

In `test/swap.test.ts`, which the chassis passes run again:

- a fallback beside the old instance, whose call still gets its answer, with the order of the records, and two crashes after that, for which nothing waits;
- the same after a watchdog's bite;
- a reset with probation off, and the next one, after a second crash, once the old instance has ended;
- a device that can't start beside the old instance, and does once that has ended;
- known-good firmware that is `cold`, which starts once the old instance has ended;
- a swap, and a stop, that come meanwhile;
- a start that fails, and an instance that crashes, while the device's provider is down, and a start that began while it was, and fails once it runs again: after each, the device starts beside the old instance again;
- a device that shares its probation with its provider, and goes back alone, once the old instance has ended.

They hold `resetting` in `status()` from the crash on, as `test/changes.test.ts` does for a device of a group, and that the log says that a device waits where one does, and only there. Further:

- in `test/ending.test.ts`: a new instance that gets stuck right after its hot swap; an old one that gets stuck as it ends, beside which the device has started again, or for which its next start waits; an instance that gets stuck beside the old one; and an old instance that crashes once its hot swap has failed, while the rack still ends the new one;
- in `test/links.test.ts`: a device that emits, whose new instance crashes, and whose next one starts beside the old one. A subscriber gets each event of the three once, in order, and calls over a link get the old one's answers;
- in `test/listeners.test.ts`: a device that crashes twice, whose next start doesn't wait for a silent connection of the old instance.

### What this comes first over

- In [the decision on the ports of listeners](261226_221627-listener-handover.md):
  - [Requests that come to an instance that has left service](261226_221627-listener-handover.md#requests-that-come-to-an-instance-that-has-left-service): that the old instance waits no longer for silent connections once the new one has ended, which holds now once the device's next start waits for the old one; that the device comes back only when that has ended; and that requests in flight at it hold the reset;
  - the row "The new instance crashes right after its hot swap" of its [Failure modes](261226_221627-listener-handover.md#failure-modes).
- In [Starting once providers run](261224_055131-starting-once-providers-run.md):
  - [After a crash](261224_055131-starting-once-providers-run.md#after-a-crash), "The first start after a crash comes at once", and the row "The provider comes back" of its [Failure modes and bounds](261224_055131-starting-once-providers-run.md#failure-modes-and-bounds): a start that waits for the old instance comes once that has ended;
  - [Operations](261224_055131-starting-once-providers-run.md#operations), "An operation on a device that waits goes ahead". So far, no device waited for its provider before the operation of its hot swap had ended. Now one can, and an operation on it comes after that one, as it did before.
- [Stuck threads](261117_185131-ending-instances.md#stuck-threads), in its list of the two threads that a device can have.
- In [Fallback, rollback, and update history](261117_005743-fallback-rollback-and-history.md), the Implementation has a device fall back "once that update has ended" when its new instance crashed while the old one still drained or powered off. It says now that such a device goes back beside the old one.
- Nothing in [Resets](261115_222025-p0-api-details.md#resets), [Passive fallback](261117_005743-fallback-rollback-and-history.md#passive-fallback), or [Biting](261117_062959-watchdog.md#biting) says when the reset after such a crash comes. That two instances of a device never run at the same time holds there for the one that a watchdog bit and the next one, and still does.

## Alternatives

- **Cut what is in flight at the old instance once the new one has crashed.** The device would be back as soon. But the crash of the new firmware would then fail work that the old one does well.
- **Go back to the old instance itself,** which still runs. The device would need no start. But its background work has stopped, its listeners have closed, the calls and the events go to its successor, and after a state handover, so has its state. Each of these would need a way back from the middle of a power-down, to spare the time of a start, some 30 to 60 ms here, and as long as its `powerOn` takes for another device.
- **End the operation at the crash,** and leave the old instance to itself. The next operation could come sooner. But the rack's stop would cut what is in flight, and an unplug of a device below would take away what the old instance still uses, unless each of them looked for such instances.
- **Start beside the old instance as often as the crash limit allows.** That is one rule less. But a device that holds something alone would be `faulted` within a second.
- **Wait only after a start that failed,** not after an instance that started and then crashed. Such a device could be back sooner. But some of what one instance holds alone shows only once the next one runs, such as in a connection that the other end closes. And the two mistakes don't cost the same: a wait that wasn't needed ends with the old instance, while crashes beside it that waiting would have spared leave the device `faulted`, until an operator comes.
- **Don't count a start that fails beside the old instance.** A device that holds something alone would then come one crash less near to its limit. But its start can also have failed for a reason of its own, and one failure more leaves it two starts, the first of which comes once the old one has ended.
- **Take a device that shares its probation back at once** where it goes back alone. But who goes back with it is known only once the operations ahead have ended, among them the further steps of the reload that replaced it, which can change it. A second way to work that out beside them would have to follow each of their steps.
- **Leave it.** The outage has a bound, `drainTimeout`. But a rack whose devices answer slowly sets a long one, and its bad updates then cost as much.

## Impact

- **For users:** a bad update that crashes on its first requests is away for the time of one start, not for as long as the old version's last requests take. One that changed a contract between devices is away as long as before.
- **For a device that holds something alone and doesn't declare `cold`:** after such a crash, `crashes` is one higher, for the start that failed, which a `fault` event and the slot's error tell. It is back as soon as before when that start fails at once. One that takes long to fail, such as a connection attempt that runs into its timeout, keeps the next one waiting also once the old instance has ended.
- The runtime gains one field of a slot, and one entry of the log. No API changes, and no option.

## Decision process

- **Start:** on 2026-12-27, a review of the code of [the decision on the ports of listeners](261226_221627-listener-handover.md#decision-process) found, as its first finding, that a new instance which crashes right after its hot swap comes back only once the old one has gone. That decision ended the wait for connections that have sent nothing, and left the wait for requests in flight to a change of its own. On 2026-12-10 the user had asked that known defects be fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too").
- **Read:** the decisions that [Background](#background) and [What this comes first over](#what-this-comes-first-over) name, with [Events across swaps](261226_001038-events-across-swaps.md), and [Cold swaps and restarts](261116_233956-cold-swaps-and-restarts.md#cold-swaps); in `src/rack.ts`, the hot swap, the retirement, the crashes, the resets, and the fallbacks; `src/instance.ts`; and the hot swap of `v1.0.0` and `v1.1.0`.
- **Measured and probed:** what [Evidence](#evidence) has, by the Agent, in worktrees under `.scratch/`: the implementation of the decision on the ports, `b188af8`, and the prototypes of this one on top of it.
- **What the Agent weighed before the draft:** its first thought was to start beside the old instance as often as the crash limit allows. A device that holds something alone, and doesn't declare `cold`, would then be `faulted` within a second, where it comes back today. So it starts once beside it, as [Starting again](#starting-again-beside-the-old-instance) has it.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-27, with a prototype, its tests, and its documents. By it, the message that has an old instance wait no longer for silent connections went, and `status()` stayed as it was until the new instance's thread had ended.
- **Round 1,** on 2026-12-27, by a fresh agent on Claude Opus 5.6, the drafter's model, which got draft 1 with its record, the prototype in a worktree of its own, the probe with its outputs, those of the test runs, and the linked decisions, and not the Agent's conclusions. It read the code, ran the test files, changed the code in five ways to see which tests notice, and wrote twelve probes. Its verdict: the rule is right, and a further round is needed, which can be short; not to Fable, since the tradeoffs are clear, no security rule changes, and nothing documented breaks. Its fifteen findings, of which it held 1, 2, and 3 blocking:
  1. (blocking) From the crash until the new thread has ended, `status()` said `online`, and a call failed with "is online". In the whole chassis pass on the prototype, one of its new tests failed for that, and in each of the reviewer's eight runs. → `resetting` from the crash on, in the code, the text, and the tests. The Agent had found the same meanwhile.
  2. (blocking) A device that shares its probation waits for the old instance also when it goes back alone, 2,800 ms in a probe, and neither the decision nor the guides said so. → They do, with a test. Why it stays so is in [Alternatives](#alternatives).
  3. (blocking) No test noticed when the start after a second crash didn't wait. → The test holds the state, and the order in which the instances start and end.
  4. A start that fails for want of a provider used up the one start beside the old instance: the device came back 2,793 ms after its provider. → It doesn't any more, and nor does an instance that crashes for that, which the finding didn't name. With two tests. In the reviewer's probe, the device is back 47 ms after its provider.
  5. What still waits was down for up to 1 s longer than before, since the message for silent connections had gone: 1,057 ms, where it took 28. → The message stays, and goes to the old instance once a start waits for it, so that a silent connection keeps nothing down longer than before: 50 ms in the same probe. With a test.
  6. A start beside the old instance that takes long to fail keeps the device down longer than before: 6,043 ms for one that takes 6 s, instead of 1,880. → [Impact](#impact) and the bounds say so.
  7. Two cases of a stuck thread were missing, and one sentence was wrong for one of them. → Both are in the table, each with a test.
  8. Nothing told an operator that a device waits for its old instance, and the log lacked the failed start that Impact named. → The log says that it waits, and Impact names the event and the error.
  9. The Tests section left out three tests, and counted wrong which ones fail without the decision. → It names all, and the count is gone.
  10. Six places of three accepted decisions weren't named. → They are, but for one that holds again since the message for silent connections stays.
  11. The draft said nothing on events, which the decision on the ports had named as a reason to leave this for later. The reviewer's probes found nothing wrong. → The text says what subscribers get, with a test.
  12. The reason for waiting covered a start that fails, and not an instance that starts and then crashes. → That one is weighed in Alternatives.
  13. After a fallback, the log and the events can end with `powered off` for firmware that serves. → The text and the reference say so.
  14. The guides left out a bound and two cases, and Limits had no row for the wait. → They have them.
  15. Three statements on when something ends weren't exact. → Corrected.
- **Draft 2,** by the Agent, on 2026-12-27, with the second prototype. The Agent then broke the code in twelve ways, one at a time, in worktrees of their own, and each was noticed in the forms that it touches. On that prototype, the whole suite gave 3,135 pass, 16 skip, and no failure. The chassis pass gave 1,182 pass, 3 skip, and one failure: "a rack started without a pending top-level await runs on when its device's data channel carries null, and a failed result with an error of null for a call in flight", in `test/channels.test.ts`. The rack of that test neither swaps a device nor has one crash. Its device answers at the very deadline at which the call is to fail, so on a busy machine the answer can come first, as it can without this decision.
- **Round 2,** on 2026-12-27, by another fresh agent on Claude Opus 5.6, which got draft 2 with its record, the report and the probes of round 1, the second prototype in a worktree of its own, the outputs behind [Evidence](#evidence) and the record, and the linked decisions, and not the Agent's conclusions. It read the whole change, ran eight test files, changed the code in five ways, and wrote seven probes, with some 500 rounds in which the new instance crashes, or an operation comes, as the old one ends. Its verdict: acceptable once its six findings are made as it words them, with no further round; not to Fable, since the tradeoffs are clear, no security rule changes, and nothing documented breaks. It found no defect in the code. None of the findings was blocking, and 1, 2, 3, and 6 said that a statement contradicts its source:
  1. The notes in [the decision on fallbacks](261117_005743-fallback-rollback-and-history.md#implementation), of which this one says that they have changed, and in [the one on the ports](261226_221627-listener-handover.md#implementation), hadn't. → They change as this decision is accepted.
  2. By the text, a failure spared the one start while any device that this one uses is down. The code doesn't count one that is `faulted`, or that uses this one in turn. → [The text](#starting-again-beside-the-old-instance) and the table say so.
  3. The start beside the old instance can get stuck itself. The device is then `faulted` only once the old one has ended, which nothing said. → [What stays](#what-stays) and a row of the table do.
  4. No test held that a provider which was down only for a part of the start spares it, too. → The review's test, in `test/swap.test.ts`.
  5. `status()` also says `resetting` for an old instance that crashes once its hot swap has failed, which neither the text nor a test had. → [Both do](#what-an-operator-sees), with the review's test in `test/ending.test.ts`.
  6. The record had eleven of the twelve changes to the code, and neither suite, and it said too much of what became of finding 5 of round 1. → Corrected, as the review words it.
- **Draft 3,** by the Agent, on 2026-12-27, with these changes and no others. Each of the two tests fails without the code that it holds, in the Agent's runs as in the review's. On that state, the whole suite gave 3,137 pass, 16 skip, 0 fail, and the chassis pass 1,184 pass, 3 skip, 0 fail. The new tests passed 18 times more in each form that they run in, nine runs at once on four cores. The test that had failed was wrong, and a change of its own corrects it: on `main`, the answer came first in 19 of 200 runs of its rack, 40 at a time.
- **Open questions:** there was none.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-27, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. Two rounds reviewed it, each by a fresh agent, and every finding is resolved. What changed after round 2 is what that one asked for, in its words, and this record.
- **Not checked:** macOS and Windows, on which CI runs once this is on `main`; and `rack dev`, executables, and the dashboard's page beside such a crash, whose code this doesn't change.
- **2026-12-27, added by the Agent:** CI has run on macOS and Windows since, and found one of the new tests wrong on Windows, as [Implementation](#implementation) has it.

## Implementation

- Built on 2026-12-27.
- `src/rack.ts`:
  - `retiring`, a field of a slot, has the instance that a hot swap has replaced, until it has ended: `old`, that instance; `ended`, its end; and `beside`, whether the device has had its one start beside it. `#swapSlot()` waits for that end, or for the end of the new instance, whichever comes first, then reports the swap, and has `#recover()` bring back a device whose new instance has crashed. It ends once the old instance has.
  - `#runReset()`, which the fallback of one device uses too, starts once beside the old instance, and then waits for `ended`, as it does at once for firmware that declares `cold`. `#countCrash()` gives the device its start beside the old instance back after a failure for want of a provider, which `#lacked()` finds.
  - `#waitsForOld()` logs that the device waits, and has `hurry()` tell the old instance so. `#runReset()` calls it, and `#recover()` for a device that shares its probation with others.
  - `#crashed()` sets the slot `resetting` when an operation still holds it.
- `hurry()` in `src/instance.ts` and `src/listeners.ts`, and `HurryRequest` in `src/protocol.ts`, are those of [the decision on the ports of listeners](261226_221627-listener-handover.md#implementation), which sent them at the end of the new instance.
- Tests: the `describe` "a new instance that crashes right after its hot swap" in `test/swap.test.ts`; five tests in `test/ending.test.ts`, on the new instance, the old one, and the one beside it, each stuck, and on an old one that crashes once its swap has failed; one each in `test/links.test.ts` and `test/listeners.test.ts`; and the state of a group's device in `test/changes.test.ts`. The old instance's call ends when the test says so, not after a time.
- Documentation: what [Documentation](#documentation) lists.
- Runs of `check.yml` on `main`, both on 2026-12-27:
  - 52164548536, at `47d6f6d`. Five of the seven jobs passed. On Windows, one test failed: "a device whose next start waits for the old instance is faulted when that one gets stuck as it ends". It had put the path of a pipe into its device's code without escaping it, so on Windows the old instance read a path that doesn't exist, and didn't get stuck. `cb2905f` corrects the test. The job on macOS got no runner.
  - 52169900433, at `cb2905f`. All seven jobs passed, the one on macOS in its second attempt, since it had got no runner in the first. Of the suite, 3,137 tests passed and 16 were left out on Linux, with both releases of Bun, 3,134 and 19 on macOS, and 3,110 and 44 on Windows. The longest jobs were macOS, 32 minutes, and `Linux, chassis`, 26.
