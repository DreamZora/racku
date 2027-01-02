# Decision: A hot swap goes on with the new instance when the old one hangs or dies, and the event-loop watchdog watches an instance until it ends, but for the hooks that it runs

Status: accepted

## Background

- A device can hang, such as in a library that an input sends into an endless loop. The change that fixes it is then asked for while it hangs, since that's when someone notices. But a hot swap of a device that hangs fails, and the change is lost: the rack waits `hookTimeout`, 30 s by default, for the old instance to answer `deactivate`, ends it, discards the new instance, which stood ready, and brings the device back with the firmware that hangs, or, on probation, with the known-good one.
- In the fourth round of trials, on 2026-12-27, the app `thumbs` met this with a `chassis` device that calls a C library. Its log says so, and so does issue #36: `rack ctl reload` failed after 30 s, though the watchdog was set to 3 s, and an image that waited behind the one that hung was taken for a bad one. The app's agent expected "The watchdog to end a stuck instance during a change too, and the change to apply". It went around it with `swap: "cold"`, which has every later change stop the device before the new one starts, and with a `hookTimeout` of 2 s for the whole rack.
- Two rules bring this about:
  - [Watchdog](261117_062959-watchdog.md#two-kinds-of-watchdog) has the watchdogs watch "to the start of `deactivate`", and a retiring instance bounded "by `drainTimeout`". The rack stops checking as it asks for `deactivate`, and a device that hangs never starts it. So from the moment that a change needs the old instance's answer, nothing notices that it hangs, but `hookTimeout` and `drainTimeout`, one after the other.
  - [Ending instances and stuck threads](261117_185131-ending-instances.md#failed-hot-swaps) has a hot swap fail whose old instance doesn't answer. It rejected "Finish a hot swap with the new instance when the old one hangs", since a swap that fails keeps the old firmware, "and the operator can swap again once the slot has reset".
- That reason doesn't hold here. A swap that fails goes back so that the device goes on serving, with its state. When the old instance hangs, the rack ends it all the same, and nothing is left to go back to: the state is gone, and the calls in flight are lost, whichever firmware starts next. What the way back brings is, as a rule, the firmware that hangs, on which the next bad input waits.
- The other paths go on already: a cold swap, a restart, and a group replacement start the new instance without the state of an old one that didn't answer. And for an old instance that crashes during a hot swap, [Resets](261115_222025-p0-api-details.md#resets) decided it on 2026-11-15: "the swap skips the steps that need the old instance". The code follows that before `deactivate`, and in the listeners' stop where no state is handed over, but in `deactivate`, the drain, and `snapshot` the swap fails.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since a device that hangs is down until its fix runs; and the direction that the user set on 2026-12-10, software that agents change while it runs, for which a change must apply also when the device needs it most.

### Evidence

**The code** at `14a29a9`:

- `hook()` of `src/instance.ts` calls `#unwatch()` before it sends `deactivate`, and `#watch()` once `activate` has been answered.
- `#swapSlot()` of `src/rack.ts` needs the old instance in five steps: `deactivate`, the stop of its listeners, the drain, `snapshot`, and, after a failure, `activate` again. Where it doesn't answer the first in time, or doesn't confirm the second, the rack ends it without trying more.
- `hold()` of `src/backplane.ts` asks those consumers to hold their calls that have a link to a living instance of the slot. A bite deletes these links at once. So it holds nothing of the other devices once the old instance is gone, though `release()` goes by the wires, which stay.
- As an instance ends, the rack first has its calls in flight fail, and ends its links. So a device that calls again as soon as its call has failed finds neither the old instance nor a hold, and what another device keeps of its events for the old instance goes with the link.
- An old instance that dies as the new one starts, and whose thread is stuck, fails the swap only before the new one's `powerOn`, or where the new one's listeners bind alone. But "elsewhere, the swap goes on", by [Failure modes](261226_221627-listener-handover.md#failure-modes) of the listeners' handover, accepted on 2026-12-27.
- Without a state handover, the new instance activates, and its listeners listen, before the old one's stop, and the old one's drain comes after the switch. So the old instance can get lost before, during, and after the new one's `activate`.
- The counters that an instance shares with the rack, among them the feeds of its watchdogs, reach the rack from a `chassis` child every 100 ms, from the child's main thread, behind the messages that this thread carries. So they are late, but come also while the device's own thread hangs.
- An instance that the rack has replaced gets no crash counted, and emits no `fault` event, when a watchdog bites it: the log has the bite, and its calls fail.

**Measured** on 2026-12-28, on Linux, on `14a29a9` and on the second prototype of this decision, one run of each case, with `watchdog` at 1 s, `hookTimeout` at 6 s, and `drainTimeout` at 1 s:

- **How long an operation took,** in seconds, before and after; F means that it failed. In a `chassis` device, a hang in native code took as long as one in a loop. In the operations marked \*, which take no state, the last column is a hang in `powerOff`.

  | The hang | Operation | before `deactivate` | in the drain | in `snapshot` |
  |---|---|---|---|---|
  | in a loop | hot swap | 6.1 F → 0.9 | 7.1 F → 1.2 to 1.4 | 12.1 F → 6.9 |
  | | cold swap, restart\* | 6.1 → 0.9 | 7.1 → 1.2 to 1.4 | 6.1 → 6.1 |
  | | unplug\*, `stop()`\* | 6.0 → 0.9 | 7.0 → 1.2 | 6.0 → 6.0 |
  | in native code, `sled` | hot swap | 12.1 F → 6.9 | 13.1 F → 7.2 | 18.0 F → 12.9 |
  | | cold swap, restart\*, unplug\* | 12 F → 6.9 F | 13 F → 7.2 F | 12 F → 12 F |
  | | `stop()`\* | 12 → 6.9 | 13 → 7.2 | 12 → 12 |

- **What served after a hot swap:** before, the old firmware again, or nothing, since a stuck thread left the `sled` device `faulted`. After, the new firmware every time, in the `sled` device beside its stuck thread.
- **With `watchdog: 0`,** every operation took as long as before, and every hot swap gave the new firmware.
- **What was lost in a hot swap** of a device in a loop, whose new instance took 2.5 s to test itself. Another device called it every 20 ms, and once more as soon as a call had failed; a third sent it an event every 10 ms. The bite came after 1.0 s, and in a `chassis` device after 1.25 s:

  | | Calls that failed, of those made until the bite | of those made after it | of those made again at once | Events lost until the bite | after it |
  |---|---|---|---|---|---|
  | `sled`, before | 50 of 50 | 78 of 78 | 128 of 128 | 99 | 155 |
  | `sled`, after | 50 of 50 | 0 of 78 | 0 of 50 | 99 | 0 |
  | `chassis`, before | 63 of 63 | 68 of 68 | 131 of 131 | 124 | 134 |
  | `chassis`, after | 63 of 63 | 0 of 66 | 0 of 63 | 124 | 0 |
- **Beside a stuck thread** of a `sled` device that shares its port, on Linux, 193 of 400 new connections got no answer within 1 s.

## Decision

### What the watchdogs watch

- **The event-loop watchdog** watches an instance from the end of its first `activate` until the instance ends, also while it drains, waits for a hook, or retires. It counts nothing while a hook that the instance has **begun** runs, which `hookTimeout` bounds, as before. So a `deactivate` or a `snapshot` that itself takes long, also one that blocks its thread for longer than the watchdog's timeout, isn't bitten.
- **The watchdogs that a device arms** watch until the device begins `deactivate`, at which they disarm, as before, but not from the moment on that the rack asks for it.
- So an instance that hangs is bitten between 1 and 1.25 times the timeout after its last feed, whether an operation waits for it or not: in a hot swap, a cold swap, a restart, a group replacement, and an unplug, as it retires, and as the rack stops.
- **How the rack knows that a hook has begun:** the Worker host counts the hooks that it begins, of every kind, in one counter of the memory that it shares with the rack, and the rack numbers the hooks that it asks for. While one is unanswered, a check looks whether the counter has reached its number. That holds for a `chassis` child too, whose counter comes late: a look at whether it has moved would take the hook before for this one.

### When the old instance of a hot swap is gone

A swap begins once the rack has built the new firmware and read what it declares. From then on, `status()` shows `swapping`, and an old instance is gone when:

1. It crashes, or a watchdog bites it, at any step before the calls switch.
2. It doesn't answer `deactivate` within `hookTimeout`, or doesn't confirm that its listeners have stopped. The rack ends it, as before.
3. Before its state is handed over, its drain outlasts `drainTimeout`, or `snapshot` isn't answered within `hookTimeout`, and then it doesn't answer a plain request of the rack either, within `hookTimeout`. The rack asks for its counters, as `metrics()` does, and ends it when no answer comes. If it answers, it can serve, and goes back into service with its state, as before.

### What the swap does then

It goes on with the new instance, which stands ready or is about to:

1. **The calls in flight** at the old instance fail with `RACK_DEVICE_FAULT`, as at every bite and crash. Its listeners' connections end with it.
2. **New calls and events wait** for the new instance, as [Calls and events once the old instance is gone](#calls-and-events-once-the-old-instance-is-gone) has it.
3. **The new listeners** listen once the new instance has passed its `selfTest`, before it activates, and the requests that come from then on wait for it, as calls do. Until then, connections are refused, as in a reset.
4. **The old thread:** before the new instance activates, the rack waits until the old one's thread, or process, has ended, for at most `hookTimeout`. So whatever the old one still held is free, as a rule.
5. **Beside a stuck thread,** one that hasn't ended by then, the swap goes on all the same, as [Failure modes](261226_221627-listener-handover.md#failure-modes) of the listeners' handover has it for one that dies as the new one starts. Now that holds also for one that gets stuck at `deactivate`, or later. Until the thread ends, `status()` lists it, a later swap of the device is refused, and a crash of the new instance leaves the device `faulted`, by [Stuck threads](261117_185131-ending-instances.md#stuck-threads). Two cases still fail the swap with `RACK_SWAP_REJECTED`, which names the thread, and leave the device `faulted`, as the listeners' handover has it:
   - a thread that is stuck before the new instance's `powerOn`;
   - one that holds a port at which a listener of the new instance binds alone.
6. **The new instance activates,** without `restore` where the old one was gone before it had given its state, takes the calls, and is on probation, as after every update. Once it has activated, nothing waits for the old one's thread any more, but a listener that binds alone.

**When the new instance fails** after that, there is nothing to go back to. The swap rejects with the new instance's failure, and the device recovers as after any crash: a reset with the old firmware, a fallback with those that share its probation, or `faulted` at the crash limit.

**An old instance that can't go back into service** when a swap fails, since it doesn't activate or listen again, goes the way of a bite, as one that is lost before the switch does. The swap then rejects without waiting for that one's thread.

### Calls and events once the old instance is gone

- While an operation replaces a device, by a hot swap, a cold swap, a restart, or as one of a group, the device's new calls and the events for it wait for the new instance from the moment on that the rack takes the old one out of service, whatever the step, until the new one is installed, or this device's replacement has failed. So a reload holds them no longer while it goes on with other devices. They wait as in every handover: `queueLimit` bounds them, and each call waits for its own timeout at most.
- The rack has them wait before it has the calls in flight fail. So a device that calls again as soon as its call has failed with `RACK_DEVICE_FAULT` waits, too.
- The calls of a device that the same operation replaces fail at once instead, as before. That device finishes its calls before any new instance starts, which a call that waits for one would never let it do.
- When the replacement fails, the calls that waited fail with `RACK_LINK_DOWN`, and the events are dropped, as in a reset.
- For a device that was down before the operation began, nothing changes until the step at which the operation holds its calls itself: until then they fail. From that step on, the calls of other devices wait now too, where only those from outside the rack did.

### What still fails a hot swap

- An old instance that can go on serving, which goes back into service with its state, as before:
  - one whose `deactivate` or `snapshot` throws;
  - one whose drain outlasts `drainTimeout`, or that doesn't answer `snapshot` in time, but whose event loop runs, such as one whose `snapshot` waits for something that doesn't come;
  - one that finds another program in the way of its listeners' return, by [The check before the old instance stops](261226_221627-listener-handover.md#the-check-before-the-old-instance-stops).
- A new instance that fails, while the old one lives.
- A bite or a crash from before the swap begins: the rack resets the device then, as at any other time. A swap asked for once the instance of that reset serves replaces it. One that comes while the device still resets, also one whose build the bite fell into, is refused with `RACK_SWAP_REJECTED`, `<device> is resetting; try again later`, as before.
- A swap asked for while a thread of the device is already stuck: it is refused, by [Stuck threads](261117_185131-ending-instances.md#stuck-threads), as before.

### What an operator sees

- **The swap succeeds.** Its result, its event, and its record in the history are those of every hot swap.
- **The log** says why the old instance is gone, as an error with a `fault` event before the event of the swap: the bite or the crash, as always; or `<device>: the old instance`, with `did not answer deactivate within <n> ms`, `did not confirm within <n> ms that its listeners stopped`, or `stopped answering in the state handover`. A thread that gets stuck adds its entry and its own `fault` event, with `reset: false`, as wherever one does.
- **The state:** when the old firmware hands its state over, the new one takes it, and the old instance was gone before it gave it, the log warns `<device>: the new instance starts without the old one's state`. So it does for a cold swap and a group replacement, unless the old one was asked for its `snapshot`, whose failure the log has already. It doesn't for a restart, which takes no state by design, nor for a device that was down before the operation began.
- **`status()`** shows `swapping` until the new instance serves, as in a cold swap, and the old one's `error`.
- **The crash counts,** but the crash limit applies only if the operation fails. So the `fault` event has `reset: true`, since the device comes back without an operator, and `status()` doesn't show `faulted` meanwhile. The same goes for a crash or a bite while a cold swap, a restart, or a group replacement of the device runs. An operation that succeeds clears the device's count and its `error`, as before. One that fails past the limit leaves the device `faulted`, with a second `fault` event, whose `reset` is `false`, and the log's `<device> faulted after <n> crashes within <s> s`.
- **An instance that is on its way out for good** and that a watchdog bites, as one that retires, is unplugged, or stops with the rack, is logged, and its calls fail. Nothing counts, as before for one that crashes there.

### Failure modes

| Failure | Detected by | Outcome | Bound |
|---|---|---|---|
| The old instance hangs in JavaScript before it begins `deactivate`, before its listeners stop, in its drain, or before it begins `snapshot` | the event-loop watchdog | It is ended, and the swap goes on | 1.25 times the watchdog's timeout after its last feed |
| It hangs in `deactivate` itself, or in the stop of its listeners with watchdogs off | the rack | The same | `hookTimeout` |
| It hangs in `snapshot` itself | the rack, then the watchdog or the unanswered request | The same | `hookTimeout`, then the watchdog's timeout or `hookTimeout`, whichever comes first |
| Its drain takes long, or its `snapshot` waits, but its event loop runs | its answer to the request | The swap fails, and it serves on with its state | `drainTimeout` or `hookTimeout`, and one answer |
| It hangs in native code | as above | The same as in JavaScript, and in a `sled` device the swap goes on beside the stuck thread | `hookTimeout` more, for the thread |
| The same, before the new one's `powerOn`, or where a listener of the new one binds alone | the rack | The swap fails with `RACK_SWAP_REJECTED`; the device is `faulted` until a swap or a restart after the thread's end | the same |
| A stuck thread still has a listener that shares its port | `status()`, which names it | The new instance listens beside it. The stuck one still gets a part of the connections, and on Windows every new one, which it never answers | until the thread ends |
| The new instance fails once the old one is gone | its hook, or its exit | The swap rejects, what waited fails, and the device recovers as after a crash | `hookTimeout` for each hook; then as for a reset |
| Calls pile up while the new instance starts | `queueLimit`, and each call's timeout | `RACK_OVERLOADED`, or `RACK_TIMEOUT`, as in every handover | 10,000 calls for each need, 30 s for each call, by default |
| A retiring instance hangs | the event-loop watchdog | Its calls fail with `RACK_DEVICE_FAULT`, and it is ended | the watchdog's timeout, where it was `drainTimeout` and `hookTimeout` |
| Watchdogs are off | the rack | As above, by the timeouts alone | `hookTimeout` for each unanswered request |

### Bounds

- A hot swap of a device that hangs takes the new instance's start; then at most 1.25 times the watchdog's timeout; then the end of the old thread, for at most `hookTimeout`; and then the new instance's `activate`. With the defaults, a device that began to hang in a loop as the swap began is replaced after 10 to 12.5 s, where the swap failed after 30 s. One that native code holds in a `sled` device is replaced 30 s later, where it stayed `faulted`.
- The longest wait for an old instance is the one for a `snapshot` that blocks its thread: `drainTimeout` at most for its drain, `hookTimeout` for the hook, and then the watchdog's timeout or `hookTimeout`. With the defaults that is up to 52.5 s.
- One counter of 4 bytes in the shared memory of each instance, one write for each hook, and one read more at a check while a hook is unanswered. No message of the protocol changes.

### Documentation

- The guide to updates: [The swap sequence](../../docs/guides/updates.md#the-swap-sequence), what the swap does when the old instance is gone, in place of its last sentence; and [What a hot swap hands over](../../docs/guides/updates.md#what-a-hot-swap-hands-over), what is lost then: the calls in flight, the state, and the events that had come to the old instance.
- The guide to faults: [Crashes](../../docs/guides/faults.md#crashes), that calls wait when a change is under way; [Hangs and watchdogs](../../docs/guides/faults.md#hangs-and-watchdogs), when the watchdogs watch; [Stuck threads](../../docs/guides/faults.md#stuck-threads), that a hot swap under way goes on beside one, and when it doesn't; and [Faults in native code](../../docs/guides/faults.md#faults-in-native-code), that a change applies also while the device hangs.
- The guide to listeners, [Swaps and faults](../../docs/guides/listeners.md#swaps-and-faults): when the new instance listens once the old one is gone.
- [Limits](../../docs/reference/limits.md): the wait for an old instance's thread, the request after a drain or a `snapshot` that timed out, and `hookTimeout`, `drainTimeout`, and `watchdog` where a swap waits for them.
- [Reports](../../docs/reference/reports.md): the entries of the log, `reset` of the `fault` event, and `swapping`.
- [Concepts](../../docs/concepts.md#faults), and [Design](../../docs/design.md#supervision-that-ends-in-a-defined-state): that the rack starts no instance beside a thread that is stuck, but for a hot swap that was under way.
- The skill: a sentence that a fix for a device that hangs is applied like every other change.

### Tests

- In both forms, with a `watchdog` of 1 s and a `hookTimeout` that the test never waits for, a device that hangs in a loop before `deactivate`, in its drain, and in `snapshot`, and one that retires: a hot swap applies, a cold swap, a restart, and an unplug go on, and `stop()` ends.
- The same in native code: a `chassis` device's swap applies; a `sled` device's goes on beside the stuck thread, also one stuck at `deactivate`, but fails before the new one's `powerOn`, and where a listener binds alone.
- With `watchdog: 0`: each of the three ways to be gone, by the timeouts.
- What isn't bitten: a `deactivate`, and a `snapshot`, that blocks its thread for longer than the watchdog's timeout. And in a `chassis` device, a hang right after a failed swap, and then an unplug or a stop, which a late counter must not hide.
- What still fails: a drain and a `snapshot` that time out in an instance whose event loop runs, after which the old one serves with its state; and a `deactivate` and a `snapshot` that throw.
- A crash of the old instance at each step: the new one's `powerOn` and `selfTest`, `deactivate`, the listeners' stop, the drain, `snapshot`, and after the new one's `activate`.
- Calls of another device, and from outside the rack: those in flight; one that is made again as soon as such a one has failed; those that wait, from the old one's end on, while the new one loads, powers on, and tests itself, and reach the new one; and those that wait for one that fails. The same while the new instances of a cold swap, a restart, and a group load, and when one fails to. And the events of a device below, of which the new instance gets every one from the old one's end on.
- The warning about the state, in a hot swap, a cold swap, and a group; none in a restart, nor where a firmware takes no state.
- A new instance that fails once the old one is gone: a reset, a fallback, one of a shared probation, and the crash limit, at which the device ends `faulted`, but not before.
- What `status()`, the `fault` event, and the history show.
- Deliberate breaks of each rule, each of which must make a test fail.

### What this comes first over

- In [Watchdog](261117_062959-watchdog.md):
  - [Two kinds of watchdog](261117_062959-watchdog.md#two-kinds-of-watchdog): that the event-loop watchdog watches "to the start of `deactivate`", and that a retiring instance is bounded by `drainTimeout` alone; and for the device's own, that the start is the device's.
  - [Biting](261117_062959-watchdog.md#biting): that "the device resets" once the Worker has closed, and that calls fail meanwhile, where a hot swap goes on; and that a stuck thread leaves the slot `faulted`, and "Two instances of the device never run at the same time", beside such a thread in a hot swap.
- In [Ending instances and stuck threads](261117_185131-ending-instances.md):
  - [Failed hot swaps](261117_185131-ending-instances.md#failed-hot-swaps): that the slot recovers from the same firmware when the old instance didn't answer `deactivate`. What it says of one that doesn't activate again stays.
  - [Stuck threads](261117_185131-ending-instances.md#stuck-threads): the two threads that it allows, "a stuck thread and the instance that ran beside it", are now also those of a swap that went on. And [Tests](261117_185131-ending-instances.md#tests), that a hot swap of a device hung in JavaScript fails, and one hung in native code leaves the slot `faulted`.
- [The swap sequence](261112_035943-hot-swap.md#the-swap-sequence), step 5: that a failure of step 3 brings the old instance back, when it is gone.
- [Resets](261115_222025-p0-api-details.md#resets): that the calls of a device that crashed fail until it serves again, where an operation replaces it; and that the slot is marked faulted at the crash limit, before the swap has failed.
- [What a subscriber still misses](261226_001038-events-across-swaps.md#what-a-subscriber-still-misses): "what waits for the subscriber as it crashes, what a provider emits while the subscriber is down", and in [Bounds](261226_001038-events-across-swaps.md#bounds) that nothing waits for a device that is down after a crash. Where an operation replaces the device, only what had come to it is lost.
- [Failure modes](261118_070617-panels-as-devices.md#failure-modes) of the panels, and [Failure modes](261226_221627-listener-handover.md#failure-modes) of the listeners' handover: that the swap fails when the old instance doesn't confirm the stop of its listeners. And in the latter, for a thread that doesn't end, what is said of one that dies as the new one starts holds until the switch.
- [Cold swaps](261116_233956-cold-swaps-and-restarts.md#cold-swaps), step 2: that calls are held from the old instance's stop on, when that one has ended before.
- [Passive fallback](261117_005743-fallback-rollback-and-history.md#passive-fallback): that a device on probation falls back when it hangs, where a swap goes on with newer firmware.
- [After a crash](261224_055131-starting-once-providers-run.md#after-a-crash): that a device isn't down in a hot swap. It is, from the old instance's end until the new one serves.
- [Crash details](261211_025602-chassis-details.md#crash-details) of the chassis form, and [A crossing and the watchdog](261215_024251-keys-across-a-process.md#a-crossing-and-the-watchdog) of the keys across a process: that the watchdogs are checked only "to the start of `deactivate`".

## Alternatives

- **Only check the watchdogs for longer.** The bite would come in time. But the swap would fail as before, and the change be lost.
- **Only go on after `hookTimeout`.** No counter. But with the defaults a change would wait 30 s for a device that the rack ends after 10 to 12.5 s whenever no change is asked for, and an app would go on lowering `hookTimeout` for the whole rack.
- **Watch only until the device begins `deactivate`,** as draft 1 had it. A device that hangs in its drain, as when the bad input still waited in its queue, or before `snapshot`, would lose the change after `drainTimeout` and `hookTimeout`, and one that hangs as it retires would hold the operation for both.
- **Keep the watchdog watching through every hook.** No counter, too. But a `deactivate` that works for long without a pause, such as one that writes a large file, would be bitten, where `hookTimeout` allows it today.
- **A message as the device begins a hook,** instead of a counter. It would have to cross the relays of the `chassis` form, with its shape checked at each, for what one more number in memory says.
- **Look at the event loop's counter instead of asking,** once a drain or a `snapshot` has timed out. No request. But with `watchdog: 0` nobody would read that counter, a `chassis` child's comes late, and code of the device's own can feed it, while an answer shows what the rack needs: that the instance answers.
- **Take a drain or a `snapshot` that times out for the end of the old instance.** One rule less. But an instance whose event loop runs can go on serving, with its state, which going on would throw away. `restart()` does that for one who asks.
- **Fail the swap beside a stuck thread,** as draft 1 had it, for an old instance that is bitten at any step. One rule for all stuck threads. But the new instance stands ready, and failing keeps the device `faulted` until the native call returns and an operator acts, where going on serves. Nothing is worse for it: no thread comes on top, since both run already. The stuck thread runs none of the device's JavaScript any more, only the call that it is in. A device whose calls must never overlap those of another instance declares `swap: "cold"`, as it has to for a hot swap that goes well without a state handover, in which the old instance finishes its calls beside the new one. One that hands its state over never had two instances at work in such a swap, since the old one drains before the new one activates ([What a hot swap hands over](261116_233956-cold-swaps-and-restarts.md#what-a-hot-swap-hands-over)). Beside a stuck thread it now has, as it could since the listeners' handover, which decided it so for a thread that gets stuck while the new one starts.
- **Start a new instance beside a thread that was stuck before the swap was asked for,** so that a change also applies to a `sled` device that native code has already taken down, which is when an operator notices. But there, no instance stands ready: each swap, restart, and reset would start a thread beside the stuck ones, where the refusal bounds a device to two. What holds the one thread can hold the next one as well, such as a lock of the library. A `chassis` device has no such thread, since its process can be ended.
- **Don't wait for the old thread at all,** before the new instance activates. It would serve sooner beside a thread that is stuck. But a thread that ends within milliseconds, as after every hang in JavaScript, can hold a file or a lock until then, and the new one's `activate` would fail for it.
- **Start over as a cold swap,** with the new instance discarded, and booted again once the old one is gone. The same outcome, later, and with one more way to fail.
- **Let new calls fail until the new instance serves,** as in a reset. A caller hears at once that the device is down. But the new instance is on its way, and a cold swap, which leaves the device without an instance for as long, has its callers wait.
- **Have them wait only from the swap's next step on,** as the second prototype first had it: before the new one's `powerOn`, after its `selfTest`, or in the handover. When the new instance fails, fewer callers have waited in vain. But an old instance that ends while the new one powers on or tests itself had 78 calls fail and 153 events lost in the 1.5 s until that was over, and a caller couldn't tell which of the two it would get.
- **Have calls wait after every crash,** so also in a reset without an operation. The same rule everywhere. But a device that fails as it starts resets again and again, up to its crash limit, while its callers would wait for nothing, and nobody has asked for it.
- **An option of the operation, such as `swap(name, { force: true })`.** An operator would have to know that the device hangs, which the rack knows better, and an agent would have to learn of the option from a failure.
- **Leave it to `restart()`,** which goes on already. That's what one does who knows. But `reload()` and `rack dev` choose the kind of swap themselves, and an agent that reads "deactivate timed out" finds no reason there to restart.

## Impact

- **A change to a device that hangs applies,** whichever step of the swap the hang meets, in both forms when it hangs in JavaScript, and in a `chassis` device also when native code holds it. An app needs neither `swap: "cold"` nor a short `hookTimeout` for that.
- **In a `sled` device that native code holds,** it applies only when the rack ends the old instance once the new one has powered on, and no listener of the new one has to bind alone. A swap asked for after the bite finds the device `faulted`, with a stuck thread, and is refused until that has ended. A library that can hang belongs in a `chassis` device, as [Faults in native code](../../docs/guides/faults.md#faults-in-native-code) has it.
- **A change asked for while the device resets** after a bite is refused, as before, and applies when it is asked for again.
- **The calls that wait behind the one that hangs still fail,** now at the bite, with `RACK_DEVICE_FAULT`, as the one that hangs does, so a caller can't tell them apart. That was the issue's good image, taken for a bad one, and this decision doesn't change it. The guide says how a caller finds the input that ends a device, in [Inputs that end a device](../../docs/guides/faults.md#inputs-that-end-a-device): it sends such a device one call at a time.
- **A swap that rejected before resolves now,** with the new firmware on probation, when the old instance hung or died. A program that took the rejection as a sign of a hang finds that in the `fault` event and the log. The guide describes the old outcome, but the reference promises neither, so this can come in a minor version, whose release notes state it.
- **What is lost then,** though the swap succeeds: the calls in flight, the state, and the events that had come to the old instance. For a device in a loop, these are the calls and events of the time until the watchdog bites, 10 to 12.5 s by default. A device whose subscribers must not miss events keeps them itself, as the guide to updates has it.
- **Callers of a device whose old instance is gone wait,** where they failed at once, while an operation replaces it. When the new instance fails, they have waited in vain, for as long as its steps took, or for their own timeouts.
- A device that hangs, and whose old firmware is on probation, no longer falls back when a swap is under way: the swap's firmware takes its place, with the known-good firmware behind it.
- `stop()`, an unplug, a cold swap, and a restart of a device that hangs end sooner, after the watchdog's timeout instead of `hookTimeout`. So does a hot swap whose old instance hangs as it retires.
- A device whose event loop is blocked for longer than the watchdog's timeout, by work that would end, is bitten also while an operation waits for it, or as it retires, as it is without one. So a last long call of a retiring instance, such as a large SQLite query, needs a `watchdog` that allows it, as it does before the swap.
- A new instance can run beside a stuck thread of its device in more cases than before, of which an operator learns from `status()`, the log, and the `fault` event.
- `src/protocol.ts` gets a counter more, which both sides of a rack share, so no version of the one meets another of the other.

## Decision process

- **Start:** issue #36, from the fourth round of trials, which the user reported as finished on 2026-12-27: "Trial workflow finished". The user wants known defects fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too"), 2026-12-10.
- **Read:** the issue and the trial's log, `.agents/trials/thumbs/TRIAL.md`; `#swapSlot()`, `#powerDown()`, `#stopForReplacement()`, `#unplugSlot()`, `onBite()`, `onExit()`, `#crashed()`, `#recover()`, and `#unlisten()` of `src/rack.ts`; the watchdogs, `hook()`, and `request()` of `src/instance.ts`; `runHook()` of `src/worker.ts`; the layout of the shared memory in `src/protocol.ts`, and its copies in `src/chassis/`; `hold()`, `release()`, and `disconnect()` of `src/backplane.ts`; the decisions that [What this comes first over](#what-this-comes-first-over) names; and the guides that [Documentation](#documentation) names.
- **Prototyped and measured,** for draft 1: a prototype on `b054bca`, in a worktree under `.scratch/`; two probes, `probe.ts` and `beside.ts` in `.scratch/d1/`, on both; and the whole suite on the prototype.
- **What the Agent weighed before the draft:** whether the new instance may activate beside a stuck thread; whether an unanswered `snapshot` goes on too; and whether the calls that come after the old instance's end fail or wait.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-27. It had the watchdogs watch until `deactivate` begins, the swap go on for an old instance lost until then, and the swap fail beside every stuck thread.
- **Round 1,** on 2026-12-27, by a fresh agent on Claude Opus 5.6, the drafter's model, which got draft 1 with its record, the issue, the linked decisions, the guides, the code, the prototype, and the probes, and not the Agent's conclusions. It ran the probes again on copies of both versions, and wrote further ones. Its verdict: the direction is right and the measurements hold, but the decision shouldn't be accepted as drafted; and to Fable, since beside a stuck thread there was no clear tradeoff, and the draft reversed a rule accepted the same day. Its seventeen findings, of which it held 1 to 5 blocking, and said that 1, 6, 8, 9, and 10 contradict their sources. The Agent checked each, and made each:
  1. (blocking) "No decision has it so" was false: [Failure modes](261226_221627-listener-handover.md#failure-modes) of the listeners' handover has the swap go on beside a thread that gets stuck once the new instance has powered on. → The sentence is gone, and the accepted rule stays.
  2. (blocking) Three reasons against activating beside a stuck thread didn't hold. → The swap goes on beside one, also one stuck at `deactivate`, but for the two cases of the accepted rule. The finding would have the swap fail also where the thread still has a listener that shares its port. It goes on there too, as the accepted rule has it: on Linux and macOS the new instance gets some or all of the connections, and on Windows, where it gets none, the failure would leave all of them to the stuck thread as well.
  3. (blocking) The calls of other devices weren't held: 50 of 50 failed. → They are found by their wires, from a step that the text names, and it says what they get when the new instance fails.
  4. (blocking) A device that hangs in its drain or in `snapshot` still lost the change. → The event-loop watchdog watches until the instance ends, and the rack asks an instance whose drain or `snapshot` timed out.
  5. (blocking) An old instance can get lost after the new one's `activate`, which the draft didn't decide. → Nothing waits for its thread from then on, but a listener that binds alone.
  6. "Starts again from its old firmware" was wrong on probation and at the crash limit. → Both places say how it recovers.
  7. In a `chassis` device, the late count of an earlier `deactivate` ended the watch of the next one. → The rack compares the counter with the number of the hook that it asked for.
  8. An old instance that dies in the listeners' stop didn't fail the swap where no state is handed over, and [Resets](261115_222025-p0-api-details.md#resets) had decided the case of a crash. → Background says both, and the rule is a ground.
  9. The retirement after a hot swap has no `deactivate`, so the draft's rule didn't reach it. → The event-loop watchdog's watch does.
  10. The warning about the state was wrong for a restart, and for what a cold swap logs. → It is decided for each.
  11. [What this comes first over](#what-this-comes-first-over) left out seven places. → It names them, but for the test at `261117_185131`:77, which stands under Tests there.
  12. What `status()` and the events show meanwhile was open, and `status()` could show `faulted` in a swap that went on. → Both are decided.
  13. The bounds left out the hooks' own hangs, and the wait for the old thread. → They have both.
  14. Impact left out the lost events, and that the guide documents the old outcome. → It has both.
  15. The list of documents missed two sections of the guide to updates, the limits, and the reports. → It has them, and the skill's sentence is named.
  16. Six cases had no test. → They have.
  17. Two sentences and a code: the rack can't end every child process; and a swap beside a stuck thread fails with another code than a cold swap. → The first is gone, and the code is the accepted rule's.
- **A second prototype,** on `14a29a9`, on 2026-12-28, by a subagent on the Agent's brief: the changed rules in both forms, with `test/hung-swaps.test.ts`, 34 tests that take 25 s. On Linux, the whole suite passes on it, 3,191 tests, and so does the chassis pass, 1,184. Of 46 changes that each break one of its rules, made one at a time, the new tests notice each. The Agent then broke 14 rules of its own choice, of which the tests noticed 13. The last one, the state that a device shows once its swap has failed without its old instance, has a test since, and so has the hold of a subscriber's events: 36 tests, which notice 51 changes. It showed what the rules left open, which the draft has since: the second `fault` event of an operation that fails past the crash limit; when the new listeners listen; what becomes of an old instance that doesn't come back after a failed swap; which log line a cold swap has for a lost state; and that the calls of a device can't wait for one that the same operation replaces. The Agent read the whole prototype, and found that the calls in flight failed before anything waited, so that a device that called again at once failed again. Hence the order in [Calls and events once the old instance is gone](#calls-and-events-once-the-old-instance-is-gone), and one rule for every operation.
- **Draft 2,** by the Agent, on 2026-12-28, with the results of that prototype.
- **Round 2,** on 2026-12-28, by a fresh agent on Fable, to which round 1 had sent the decision. It got draft 2 with its record, the report of round 1, the issue, the linked decisions, the guides, the code, the second prototype, and the probes, and not the Agent's conclusions. It held each rule against the prototype's code, ran the new tests and a probe on it, and found on Linux that a thread terminated in a native call runs no JavaScript of its device once that call returns. Its verdict: the rules are right, the prototype does what the text says, and going on beside a stuck thread is the right tradeoff, since the state is lost either way; to be accepted once its eight findings are resolved, none of which changes a rule, so without a third round. It called none of them blocking, and said that 1 and 2 contradict their sources, so that they must change. The Agent checked each, and made each:
  1. Impact promised that a change applies "whichever step the hang meets", against the rule for a stuck thread before the new one's `powerOn`, and the refusals after a bite, and while the device resets. → [Impact](#impact) says when it applies, and [Alternatives](#alternatives) why nothing starts beside a thread that was stuck before.
  2. An alternative said that in every good hot swap the old instance finishes its calls beside the new one, which isn't so with a state handover. → It says for which devices that is new.
  3. [What still fails a hot swap](#what-still-fails-a-hot-swap) could be read as if the swap waited for a reset. → It is refused, and the text says so.
  4. That calls wait "until the operation ends" could be read as the whole reload. → They wait until the device's own replacement has ended.
  5. The issue's good image, taken for a bad one, had no answer. → Impact says that this stays, and what the guide has for it.
  6. Two documents that speak of stuck threads weren't in the list. → They are.
  7. What wasn't checked had no entry. → It is below.
  8. A quote began with a capital letter that its source hasn't. → Corrected.

  For the code, it asked for a word on the numbers of the hooks: a request that didn't reach the host would leave the rack's number and the host's apart. No instance goes on after such a one, and a comment says so.
- **Open questions:** there is none.
- **Not checked:** macOS and Windows, on which the suites run only in CI, and where listeners share their ports by other rules. Since the change is about how threads, processes, and listeners end, a run of `check.yml` on its branch comes before the merge, for which the Agent asks the user. Each measurement is one run of each case. The probe with the 400 connections wasn't kept.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-28, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. The grounds: a device that hangs is the one whose fix can't wait, and nothing is left there that a failed swap could go back to; Fable, whose conclusion binds, holds the rules and the tradeoff beside a stuck thread right; the prototype shows each rule at work, in both forms; and what a swap loses then, and where it still fails, is written down for those who use it.
- **Added by the Agent,** on 2026-12-28, as the change was built: the agent that built it held this text against its code, and the Agent checked in the code what it found. The code does what it did in round 2, and no rule changes. But these statements say less than it does, or something else:
  - [Calls and events once the old instance is gone](#calls-and-events-once-the-old-instance-is-gone): what waited fails, and is dropped, only when the device is left without an instance. When a cold swap, a restart, or a group goes back to its old firmware, that one's new instance takes it, as before. And of a device below that the same operation replaces, the events don't wait: what its old instance still emits once the subscriber's is gone is lost with it, as before.
  - [What the swap does then](#what-the-swap-does-then), 3: where no state is handed over, the old one can end while the new one activates. The new one then listens only once it has activated, and connections are refused until then. And 6: from then on, the device waits for nothing. But the swap's result, its event, and its record still wait until the old thread has ended, or is stuck, as in every hot swap.
  - [What an operator sees](#what-an-operator-sees): after an operation that failed, `status()` shows `resetting` until the old firmware serves again, `degraded` where the operation went back to it, or `faulted`. One that goes back clears the count, as one that succeeds does, so past the crash limit no second `fault` event comes then, and the device isn't `faulted`.
  - [Bounds](#bounds): the wait for a `snapshot` that blocks its thread is up to 50 s with the defaults, not 52.5 s, since the watchdog counts from its last check while the hook ran. It isn't the whole wait for an old instance either: `deactivate`, and the stop of its listeners, can each take up to `hookTimeout` before that.
  - [Impact](#impact), for a `sled` device that native code holds: what counts is that the new one has begun its `powerOn`, as [What the swap does then](#what-the-swap-does-then) has it, and not that it has ended it.
  - [Tests](#tests): the cases run in the `chassis` form where that changes something, and those of a hang in `snapshot` itself wait for a `hookTimeout` of 2 s. Of the 51 changes, `test/hung-swaps.test.ts` notices 50, and `test/ports.test.ts` the last one.
- **The run on macOS and Windows,** on 2026-12-28: `AGENTS.md` has the Agent ask the user before it starts a run of `check.yml` on a branch. At 03:26 PST, the Agent asked whether it might start one on this change's branch before the merge, and said that it would, if no answer had come once the code was ready. None had come at 03:57, when the three suites had passed on Linux. The Agent could wait, merge first and leave the check to the run of `main`, or start the run. It started it, by [When the user doesn't answer a question in time, the Agent chooses what it holds most suitable](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md): the change is about how threads, processes, and listeners end, in which the systems differ most; what fails there shows before it is on `main`; version 1.2.0 waits for this change; and a run changes nothing, and can be cancelled.
- **What that run showed,** added by the Agent on 2026-12-28: run 52290139286 of `check.yml`, on `44c19ec`, passed in all seven jobs, on Linux with Bun 1.5.0 and the latest release, on macOS, and on Windows, `test/hung-swaps.test.ts` and the chassis passes included. The job on macOS took 30 minutes, of the 45 after which it would have ended. The change was merged after it. So of what [Not checked](#decision-process) named, macOS and Windows are checked.

## Implementation

- Built on 2026-12-28.
- The watchdogs: `hook()` in `src/instance.ts` numbers the hooks that the rack asks for, and `runHook()` in `src/worker.ts` counts those that the instance begins, at `SHARED_HOOKS` of the shared memory (`src/protocol.ts`). While one is unanswered, `#runsHook()` compares the two numbers, and a watchdog counts nothing once the instance has begun it. `#watch()` begins after `activate`, and nothing but the instance's end, or a bite, ends it.
- `src/rack.ts`:
  - `#takeOut()` takes an instance that crashed, that a watchdog bit, or that the rack ends, out of its slot. While an operation replaces the device, it has the backplane hold the device's calls and events before it fails those in flight.
  - `#lose()` ends the old instance of a hot swap that doesn't answer, or that can't go back into service, and counts that as a crash.
  - `#swapSlot()` goes on after either. `#takeState()` drains the old instance, asks it for its state, and asks one that takes too long for its counters, which tell whether it still answers. The end of the old thread is awaited before the new `activate`, for `hookTimeout` at most, and `untilGone()` fails the swap where the thread keeps the new instance out.
  - `#replaceCold()` releases what waited when no new instance boots, and shows such a device `resetting`. `#startsWithoutState()` logs the warning, also for a cold swap and a group.
  - `#crashed()` leaves the crash limit to `#recover()` while an operation replaces the device, and `#faultAtLimit()` has its event and its log entry.
- `src/backplane.ts`: a slot has one hold at a time, whose markers everyone gets who asks for it. `hold()` finds the devices above by their wires when the slot has no instance, and leaves out those that the same operation replaces.
- Tests: `test/hung-swaps.test.ts`, which runs both forms itself, so that the chassis passes need not run it; two tests in `test/ending.test.ts` and one in `test/listeners.test.ts`, which held that such a swap fails; and a comment in `test/ports.test.ts`.
- The documentation that [Documentation](#documentation) lists.
- `net-tool.yml` built and smoke-tested the installers on Linux, macOS, and Windows at `0e2dee8`, which has this decision's changes, in run 52325907581, whose macOS job got a runner only at its second attempt, on 2027-01-01.
