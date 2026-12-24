# Decision: The rack hears at once of the first 100 watchdogs that an instance arms in a second, and of later ones as the second ends

Status: accepted

## Background

- A device arms a watchdog with `scope.watchdog()`, and cancels it with `cancel()`, by [Watchdog](261117_062959-watchdog.md#two-kinds-of-watchdog). Its Worker host tells the rack's main thread of each with a message. At most 16 are armed at once, but nothing bounds how often a device arms and cancels one.
- So a loop that does both without a pause fills the memory of the main thread, which all devices share, faster than that thread reads the messages. The memory of the whole rack can run out for a defect in one device. [The log budget](261223_192543-log-budget.md#not-covered) found this, and left it to a decision of its own.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since a fault has to stay in its device, and every queue has a bound.

### Evidence

With Bun 1.4.4 on the Linux workstation, on 2026-12-24, on `main` at `1c9d59a` and with the build of this decision.

**One device** arms and cancels a watchdog without a pause, and then arms one that stays (`flood.ts`, three runs each). A rack with an idle device grows by 21 to 23 MiB as it starts, and the loop makes garbage in the device's own thread.

| The loop | `main`: the process grew by | The main thread heard of the last one after | With this decision |
|---|---|---|---|
| Without giving its thread back, 1 s | 343 to 398 MiB | 828 to 953 ms | 45 to 46 MiB, 1 to 4 ms |
| The same, 3 s | 1,040 to 1,068 MiB | 2,823 to 3,157 ms | 45 to 47 MiB, 3 to 5 ms |
| Over microtasks, 1 s | 329 to 342 MiB | 800 to 882 ms | 45 to 46 MiB, 3 to 4 ms |
| Over turns of the event loop, 1.5 s | 83 to 109 MiB | 4 to 123 ms | 45 to 47 MiB, 503 to 504 ms |

With this decision, the last one waits for its second to end: after loops of 0.2, 0.5, and 1.2 s, the main thread heard of it 501 to 804 ms later.

**41 devices** do so at once, over turns of their event loops, beside another that gets a call from outside the rack every 10 ms (`many.ts`, three runs each). On `main`, the process grew by 19 to 21 GiB in 3 s, and half of the calls took more than 270 ms. With this decision, it grew by 1.2 GiB, as beside 41 devices that only spin; half of the calls took about 1 ms, and the slowest 126 to 263 ms, against 535 to 632 ms with 1,000 watchdogs in place of the 100, and 13 to 15 ms beside the devices that only spin.

## Decision

- **The Worker host tells the main thread at once of the first 100 watchdogs that an instance arms in a second.** Of a later one, it tells as the second ends, if the device hasn't cancelled it by then. A second starts with the first watchdog that the instance arms after the last one has ended, or with those that waited for that end: they come first, and count in its 100.
- **It tells of a cancelled watchdog at once, whenever that is,** if it had told of that one, and else not at all. So the rack never takes one for armed that the device has cancelled.
- So an instance sends at most 216 such messages in a second: 100 of watchdogs that it arms, and one of each of these, and of the 16 that it can have had armed before, that it cancels. What waits for the main thread is at most two seconds' messages of each instance, since one second can start as the last one ends, and one second's more for each second that the main thread stalls. The bound holds for each instance, in both forms, and no option changes it.
- **A watchdog that waits appears in `status()`, and bites, up to 1 s later.** Its `lastFed` starts when the rack hears of it. Until then, it doesn't count for the window of the crash limit either, which is four times the longest timeout of the watchdogs that the rack knows, where that is longer than 60 s.
- **While the device blocks its event loop, a watchdog that waits can't bite.** Nothing in the device's thread then tells the rack of it, unless the loop that blocks it arms another one after the second's end. Those that the rack knows bite as before, the event-loop watchdog among them. A builder whose device arms so many, and who wants shorter blocks caught than the start option `watchdog` says, 10 s by default, arms one more as the device starts, and feeds it from a timer.

For a watchdog that an instance arms after 100 others in the same second, this comes first over:

- "`scope.watchdog(ms, name?)` arms a watchdog that bites when `feed()` isn't called for `ms` milliseconds", in [Two kinds of watchdog](261117_062959-watchdog.md#two-kinds-of-watchdog);
- "A watchdog therefore bites between 1 and 1.25 times its timeout after its last feed", in [Feeding and checking](261117_062959-watchdog.md#feeding-and-checking);
- "The limit's window is 60 s, or four times the longest timeout of the device's watchdogs if that is longer", in [Biting](261117_062959-watchdog.md#biting);
- "`status()` lists each device's armed watchdogs", and that `lastFed` is "at most a quarter of the timeout late", in [Configuration and observation](261117_062959-watchdog.md#configuration-and-observation).

Why:

- A watchdog that is armed and cancelled within a second can't bite, since the shortest timeout is 1 s. So as long as the device's event loop runs, the rack loses nothing by not hearing of it.
- The first 100 don't wait, since the rack has to know a watchdog before its job blocks the event loop.
- 100 are far more than the 16 that a device can have armed. One that arms its watchdogs as it starts, or one for each of its jobs, sees no difference below 100 jobs a second. With ten times as many, 41 devices at once hold up the calls of the others for more than half a second.
- One that waits comes first in the next second, since a device that goes on arming others can start each second before a timer does, and use up its 100. The rack would then hear of the one that waits only seconds later.

### Failure modes and bounds

| Failure | What happens |
|---|---|
| A device arms and cancels without a pause | The main thread hears of 100 in each second. If the loop never gives its thread back, the watchdogs that the rack knows bite the device as they do any that blocks |
| A work loop stops whose watchdog waits | It bites up to 1 s later than its timeout says |
| The device blocks its event loop while a watchdog waits | One that the rack knows bites, where the block lasts as long as its timeout: the event-loop watchdog, or one that the device feeds from a timer |
| It does so for less long | The rack hears of the one that waits as the event loop runs again, and it bites its timeout later. If the device cancels it first, nothing bites, though nobody fed it in time |
| A device crashes again and again, each time with a watchdog that waits, and whose timeout is longer than 15 s | The crash limit counts as if that one weren't armed: the crashes within 60 s, or within four times the longest timeout that the rack knows |

- **Observation:** `status()` lists a watchdog once the rack knows it. The log says nothing of those that the rack never hears of.

### Not covered

- **The length of a watchdog's name**, since the bound counts messages.
- **What a `sled` device's code posts on its Worker's own channel**, where the main thread drops each message unread, by [The control channel](261210_222556-worker-channels.md#the-control-channel). A loop that posts there without a pause grew the rack's process by 767 MiB in 1 s.
- **Device code that replaces built-ins of its Worker**, such as `performance.now` and `setTimeout`, by which the Worker host measures a second, as [the log budget](261223_192543-log-budget.md#not-covered) has it.

### Tests

- `test/watchdog.test.ts`, whose devices see what their own Worker host posts:
  - a device that arms and cancels 10,000 watchdogs without a pause tells the rack of 100 of them, with one timer in its own thread, and the rack then sees the one that stays;
  - one that waits for a second's end is the first of the next, while the device goes on arming others for 1.5 s: the rack hears of 100 in the first second, 100 in the next, and of the last one as that ends;
  - one armed after 100 others in the same second bites too, and while the device blocks its event loop, only once that runs again;
  - a device that arms and cancels 101, and then blocks its event loop for longer than their timeout, isn't reset;
  - while the device blocks its event loop, one bites that it armed as it started, and fed from a timer, as the guide has it, and not the one that waits;
  - the rack hears of one that waits also where a timer of the device's thread runs early, and nothing waited then;
  - one of 20 s widens the window of the crash limit once the rack knows it, and not while it waits.
- `test/reference.test.ts`: the bounds that `docs/reference/limits.md#supervision-and-history` and `docs/guides/faults.md#hangs-and-watchdogs` name are the ones that the code has.

## Alternatives

- **Have every new watchdog wait, for up to 100 ms,** and tell of a cancelled one at once if the rack knew of it. It is some 18 lines shorter, and no loop fills the memory with it either. But the rack would never hear of a watchdog that a device arms right before its job blocks the event loop: with a block of 5 s, one of 1 s bites after 1.0 s here, and never there.
- **Tell of each watchdog's present state at most once in 100 ms,** as the first prototype did. It loses the same, and a device that cancels a watchdog soon after it armed it, and then blocks for a second, was reset for the one that it had cancelled.
- **A second that only a timer ends.** It is shorter too. But no timer runs while the device blocks its event loop. Of 300 jobs, 50 a second, each with a watchdog of its own, that a device works through in one go, the rack would hear of the first 100 only.
- **Have `scope.watchdog()` throw past a rate,** as it does past 16. A device that arms one for each job would fail for the number of its jobs.
- **Have the main thread confirm each message, and hold back those past a bound.** The rack would hear of more of them while it keeps up. But a loop then keeps the main thread busy without end, as [the log budget](261223_192543-log-budget.md#alternatives) found for a log's entries.
- **Write names and timeouts into the memory that an instance shares with the rack,** where its feeds go already. No message would be needed, also while the event loop is blocked. But a name has any length, and the main thread would have to look for new watchdogs in every instance all the time.
- **An option that raises the 100,** as `logLimit` raises [the log budget](261223_192543-log-budget.md#the-option). A device that logs more than its budget loses entries, and such devices are known. One that arms more than 100 watchdogs a second loses none, and none is known. What such a device lacks while it blocks its event loop, one watchdog gives that it arms as it starts, without a change for the other devices of the rack.

## Impact

- A loop that arms and cancels watchdogs no longer takes the memory of the rack.
- The cost: `src/worker.ts` grows by 42 lines, comments included, and a device has one timer more in its own thread for each second in which it arms more than 100 watchdogs.
- Documentation: the rows of `scope.watchdog(ms)`, of the crash limit, and of this bound in `docs/reference/limits.md`, that of `crashes` in `docs/reference/reports.md#status`, `docs/guides/faults.md#hangs-and-watchdogs`, and the JSDoc of `scope.watchdog()`.

### The version

- What changes for users, and only for a watchdog that an instance arms after 100 others in the same second:
  - it appears in `status()`, and bites, up to 1 s later;
  - while the device blocks its event loop, it does neither, unless the loop that blocks arms another one after the second's end, as [Decision](#decision) says;
  - until it appears there, the window of the crash limit doesn't count it, so a device whose longest watchdog it is, of more than 15 s, resets after crashes that would have left it `faulted`.
- It comes in a minor version, whose release notes state these. It isn't a breaking change by [The version, and what it promises](261122_005312-first-formal-release.md#the-version-and-what-it-promises): the time within which a watchdog bites, and the crash limit, are bounds of [Limits](../../docs/reference/limits.md), and "A minor version may relax a bound". No type, option, error code, or report changes its shape.

## Decision process

- **2026-12-24, the start.** A review of [the log budget](261223_192543-log-budget.md) named the notices of watchdogs as a queue without a bound, and that decision left them to one of their own. The user had asked for the defects still open to be fixed: "还有未修复的缺陷也需要修复" ("defects not fixed yet need fixing too").
- **What was read.** [Watchdog](261117_062959-watchdog.md), [Checks of every message from a device's thread](261210_222556-worker-channels.md), `armWatchdog()` in `src/worker.ts`, `#onWatchdog()` in `src/instance.ts`, and what else a Worker host posts on its control port: replies, one for each request; log entries, which have their budget; questions for listeners, at most 16; and reports of listeners, each after a server was bound or its certificates were read, which takes longer than the report.
- **Prototypes,** 2026-12-24, by the Agent, on Opus 5.6, on `1c9d59a`: the first told of each watchdog at most once in 100 ms, and `flood.ts` showed a device that was reset for a watchdog that it had cancelled. One test of `test/watchdog.test.ts` failed with it too, whose device arms one in the place of one that it has just cancelled. The second told at once of the first 100 in a second. In it, a timer for each watchdog past the bound filled the device's own memory at first, by 1,043 MiB in 3 s, which `flood.ts` showed as well. The 17 tests of `test/watchdog.test.ts` and three new ones passed with it, and so did both chassis passes of the file.
- **First draft,** 2026-12-24, by the Agent, on Opus 5.6.
- **Round 1**, 2026-12-24, by a fresh agent on Opus 5.6, the drafter's model, which got the draft with its record, its sources, the rules, the build at `8245793`, `main` beside it, and the drafter's scripts, and not the Agent's conclusions. It wrote a dozen scripts, and ran the whole suite. It found the design right, and nothing simpler that keeps a fixed bound and never lets a cancelled watchdog bite. Its verdict: another round, and not to Fable, since the tradeoff is clear, no security rule changes, and it held this no breaking change once the reference says so. All nine findings were made, the first three blocking:
  - 1, blocking: a watchdog that waits could go on waiting for 2 to 6 s, in 21 of 32 runs, while the device went on arming others, since one of these started the next second before the timer ran. It proposed to tell of those that wait first whenever a second starts. Made, in code of the Agent's own, with one timer for each second in place of one that starts itself again.
  - 2, blocking: three statements were false for a device that blocks its event loop: that such a watchdog bites at most 1 s later, that the event-loop watchdog bites in its place, and that none could have bitten of which the rack never hears. With a block of 5 s, it bit 6.0 s after it was armed in place of 1.0 s, or never. [Decision](#decision), the failure modes, and the documentation say so now, and a test holds it.
  - 3, blocking: `docs/reference/limits.md` still promised a bite within 1.25 times the timeout, and the draft named no version. [The version](#the-version) is new, and both rows of the reference say what changes.
  - 4: no test held the length of the second, or finding 1. One does now.
  - 5: the 1 to 5 ms of the first table came from loops of whole seconds, which end as a second does. [Evidence](#evidence) has others too.
  - 6: the ground for 100 covered the device's side only. The measurement with 41 devices is its own, run again by the Agent.
  - 7: two alternatives were refused on weak grounds, shared memory and confirming each message. [Alternatives](#alternatives) has the grounds that it named.
  - 8: Impact claimed that no defect in a work loop takes the rack's memory. It is narrower now, and [Not covered](#not-covered) is new. Beyond this decision, it found that `metrics()` keeps a key for each new error code without a bound, which the Agent looks at on its own.
  - 9: the record lacked what wasn't checked, and [the watchdog decision's Implementation](261117_062959-watchdog.md#implementation) needs the new fact once this is built. The first is below, and the second comes with the build.
  - It also pointed to [the log budget's ruling](261223_192543-log-budget.md#the-version), which asked for a way to raise that budget, and held none needed here. [Alternatives](#alternatives) says why.
- **Second build and draft**, 2026-12-24, by the Agent, on Opus 5.6. Before it built finding 1, the Agent weighed a second that only a timer ends, which [Alternatives](#alternatives) has. Each of 18 changes to the code of the rule, such as a second of 3 s, or a timer that goes on into the next second, makes at least one of the new tests fail (`pool.ts`). The whole suite gave 2,466 pass, 13 skip, and no failure, and both chassis passes 619 pass each, and no failure. In 16 runs of the script that showed finding 1, in both forms, the rack heard of the one that waits after 1.0 s, and it bit after 2.0 s (`starve-many.ts`). Swaps, restarts, reactivations, and stops with one that waits came out right in both forms (`lifecycle.ts`). So did crashes, but for the window of the crash limit, which round 2 found.
- **Round 2**, 2026-12-24, by a second fresh agent on Opus 5.6, which got the second draft with its record, round 1's report, its sources, the rules, the build at `19175d5`, `main` beside it, and the scripts and output of both sides, and not the Agent's conclusions. It wrote ten scripts more, ran the whole suite, and tried two changes in copies of its own. It held the rule, the number 100, the second, and the structure of the build for right, and round 1's findings for resolved but for what its own say. Its verdict: another round, a short one, and not to Fable, since the tradeoff is clear, and no security rule changes. All seven findings were made, the first of them blocking:
  - 1, blocking: that only the event-loop watchdog watches a device that blocks its event loop was false. Any that the rack knows bites: one that the device armed before the 100, after 1.0 s of a block of 5 s (`told-bites.ts`), and one that it feeds from a timer beside 150 jobs a second, after 1.1 s (`poller.ts`). So the advice to lower `watchdog`, which applies to every device of the rack, was worse than need be. [Decision](#decision), the failure modes, [The version](#the-version), the guide, and the reference are corrected, with a test of the advice that the guide now gives.
  - 2: the timer of a second could run a few microseconds before that second's end. If nothing waited then, one that waited after it was told only once the device armed another one later. It never came about in 4,792 tries of the build, and in 3 to 7 of 1,844 with seconds of 5 ms. Made as proposed: the timer starts when something first waits, for the time that is left.
  - 3: one that waits doesn't count for the window of the crash limit either. A device that armed one of 60 s past 100 others, and crashed every 20.8 s, was `faulted` after 83 s on `main`, and still reset after 104 s on the build (`window.ts`). Said in [Decision](#decision), [The version](#the-version), the guide, and the reference, with a test.
  - 4: more can wait for the main thread than the draft said: 413 messages after a stall of 200 ms (`stall.ts`), since one second can start as the last one ends. [Decision](#decision) says so, as [the log budget](261223_192543-log-budget.md#bounds-and-failure-modes) does.
  - 5: [Impact](#impact) said that [Not covered](#not-covered) names what else can still take the rack's memory, and it doesn't. The sentence is gone. The reviewer found two such loops: one that subscribes to an event of another device and unsubscribes, by 282 MiB in 1 s, and one that calls another device and aborts the call, by 261 MiB. The Agent looks at them on its own.
  - 6: the first alternative was refused for what a small change removes. [Alternatives](#alternatives) has that variant, which the reviewer built, and the ground that remains.
  - 7: [Tests](#tests) claimed of one test what it doesn't check. The clause is gone, there and in the test.
- **Third build and draft**, 2026-12-24, by the Agent, on Opus 5.6, `aba7506`. Each of 22 changes to the code of the rule makes at least one of the new tests fail (`pool.ts`). The whole suite gave 2,469 pass, 13 skip, and no failure, and both chassis passes 622 pass each, and no failure. The scripts of the rounds before, on waiting for a second's end, on blocks, and on swaps, restarts, reactivations, stops, and crashes, came out as with the second build.
  - Its first form, `478f9ca`, kept the timer of a second in a field of an object, as the change that round 2 proposed did. In 18 of 700 runs of a loop over microtasks of 1.5 s, the heap of the device's own thread then grew by 484 to 673 MiB, since its garbage was collected late, which the build before did in none of 700 (`heaps.sh`). A copy of it whose timer called a function of its own, in place of a closure, did so too, in 8 of 300. The timer has a variable of its own since, with which none of 600 did.
- **The measurements** of [Evidence](#evidence), 2026-12-24, by the Agent, on the third build: `RACKU=<checkout> bun flood.ts <sync|micro|macro> <seconds>`, three at a time, and `RACKU=<checkout> bun many.ts 41 3 [idle]`, one at a time. The growth of `main` depends on what else the machine does: the first row gave 402 to 460 MiB one at a time, and 205 to 229 MiB eight at a time beside other work.
- **Round 3**, 2026-12-24, by a third fresh agent on Opus 5.6, which got the third draft with its record, the draft and the report of round 2, its sources, the rules, the build at `aba7506`, `main` beside it, and the scripts and output of both sides, and not the Agent's conclusions. Its own check with random jobs, `fuzz.ts`, followed 61,177 watchdogs in both forms, through 1,640 bites, 1,170 restarts, and 2,752 failed swaps, and missed none; it ran the whole suite, and measured the bound on what waits. Its verdict: accept, after changes of wording and of the build only, and not to Fable, since the tradeoff is clear, no security rule changes, and it is no breaking change. None of its findings was blocking. All were made but the last, which asks for nothing:
  - 1: that the rack hears nothing of one that waits while the device blocks its event loop isn't so where the loop that blocks goes on arming watchdogs (`blocked-loop-tells.ts`: after 1.0 s). [Decision](#decision) says so, but [The version](#the-version), the guide, the reference, and the JSDoc didn't. They do now.
  - 2: the reference still said that `status()` lists the installed instance's watchdogs, without the condition that the rack knows them. Corrected, there and in the JSDoc.
  - 3: two wrong changes to the rule made no test fail: a second that each told watchdog prolongs, and a cancel that is lost while another watchdog waits. Two tests of the reviewer's hold them now.
  - 4 to 6: [Impact](#impact) had two lines too many, one link led to no heading, and this record left out 300 runs of `heaps.sh`. Corrected. So is the growth of an idle rack in [Evidence](#evidence), which the reviewer had measured again.
  - 7 and 8: a verb was missing in the guide, and a stall of 400 ms would have failed one test, which bears one of 800 ms now. Both made.
  - 9, a remark: the watchdog that the guide advises can wait too, for up to 1 s, after a failed hot swap whose old instance activates again in a second whose 100 are used up. That follows from the rule.
- **The build that lands**, 2026-12-24, by the Agent, on Opus 5.6, `4acf40e`, which has these changes, none of them to the code of the rule. Each of 24 changes to that code makes at least one of the new tests fail (`pool.ts`). The whole suite gave 2,471 pass, 13 skip, and no failure, and both chassis passes 624 pass each, and no failure.
- **Open questions.** None.
- **Not checked so far:** macOS and Windows, though no part of the change reads a system.
- **Accepted by the Agent, 2026-12-24**, by [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#who-accepts). Three rounds reviewed it, each by a fresh agent, and every finding is resolved. The third accepted it after changes of wording and of the build only, which it proposed, and which are made. No question is open, and nothing in the decision is left for the user. It breaks no documented API, changes no security rule, and its tradeoff is clear: a watchdog that a device arms after 100 others in the same second bites up to 1 s later, in place of a rack whose memory one device can fill.

## Implementation

- Built on 2026-12-24: `tellArmed()` in `src/worker.ts`, through which `armWatchdog()` tells the main thread of a watchdog, and `startSecond()`, which first tells of those that wait, with the bound `WATCHDOG_RATE` in `src/protocol.ts`.
- Tests: `test/watchdog.test.ts` and `test/reference.test.ts`, as [Tests](#tests) has them.
- The documentation: `docs/reference/limits.md#timeouts`, `docs/reference/limits.md#supervision-and-history`, `docs/reference/reports.md#status`, `docs/guides/faults.md#hangs-and-watchdogs`, and the JSDoc of `ActivateScope.watchdog()` in `src/device.ts`.
