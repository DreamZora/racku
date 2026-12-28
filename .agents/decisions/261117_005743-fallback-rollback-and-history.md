# Decision: Fallback, rollback, and update history

Status: accepted

## Background

- An update can succeed and still install a defective device. A swap, cold swap, restart, or group replacement can pass `selfTest`, and the device can then crash a minute later, or on its first real call.
- In P0, a crashed device resets from the same firmware. After more than 3 crashes within 60 seconds, its slot is marked faulted. A defective update therefore takes the device down until someone fixes its file.
- The rack forgets a device's previous firmware once a swap finishes, so the only way back is to edit the files and reload.
- The firmware bundles themselves stay in `.rack/firmware/` and are never deleted. Every edit under `rack dev` adds one, about 320 KB for the counter device of the 2026-11-16 demo, including its inline source map.
- On 2026-11-17 the user asked for:
  - a fail-safe against device defects in updates, as a passive fallback or an active rollback;
  - an interface to read rollback records, keeping a bounded number of them.

## Decision

### Known-good firmware and probation

- Each device has a known-good firmware, which is what the rack falls back to:
  - At cold start, the firmware each device starts with is known-good.
  - Every later update puts the new instance on probation for `probation` milliseconds. This is a new start option, with a default of 60 000.
  - When the instance gets through probation without crashing, its firmware becomes the device's known-good firmware.
- `status()` reports each device's `knownGood` firmware hash, and `probationUntil` while its instance is on probation.

### Passive fallback

- When an instance on probation crashes, the rack does not reset it from the same firmware. It falls back instead:
  - The device starts again from its known-good firmware, fresh, as a reset does. Its slot reports `degraded`, with the crash as the error.
  - When the update was a group replacement for a contract change, the whole group falls back to its known-good firmware, in the order of a group replacement. Consumers and their provider then keep matching contracts.
- A device falls back at most once per update. If the known-good firmware crashes too, the ordinary reset rules apply, up to the crash limit.
- `probation: 0` turns passive fallback off. Crashes then always reset from the current firmware, as in P0.
- Later decisions for the watchdog, the breaker, or thermal may add other reasons to fall back. They would use the same mechanism.

### Active rollback

- `rack.rollback(name, options?)` replaces a device's firmware with an earlier one:
  - By default it goes back to the firmware the device ran before its current one. `{ to: hash }` names any firmware that the history still keeps.
  - It chooses the kind of replacement as `reload()` does. That is a hot swap when contracts match, a cold swap when the device declares `swap: "cold"`, and a group replacement when the earlier firmware changes a contract.
  - When the update being undone replaced a group, the rollback replaces the same group.
- The earlier firmware must fit the running plan, with the same needs and the same wired ports. Otherwise `rollback` fails with `RACK_SWAP_REJECTED` and changes nothing.
- A rollback restores code only. The configuration stays as the manifest gives it now.
- A rollback to the known-good firmware starts no probation. A rollback to any other firmware goes on probation like any update.

### Update history

- The rack records every update in its history, whether it succeeded or failed, including the updates that `reload()` and `rack dev` make. That covers every hot swap, cold swap, restart, group replacement, plug, unplug, rollback, and fallback.
- `rack.history(name?)` returns the records, newest first, for one device or for the whole rack:

  ```ts
  interface UpdateRecord {
    seq: number; // increases by one per record within the rack process
    time: number; // millisecond timestamp of the start of the update
    device: string;
    mode: "hot" | "cold" | "restart" | "plug" | "unplug"; // as in ReloadResult
    cause: "reload" | "swap" | "restart" | "rollback" | "fallback" | "plug" | "unplug";
    from: string | null; // firmware hash before the update
    to: string | null; // firmware hash the update installed, or tried to install
    ok: boolean;
    error?: WireError; // why the update failed, or why the device fell back
    group?: number; // seq of the first record of the same group replacement
  }
  ```

- The rollback records are the records whose `cause` is `rollback` or `fallback`.
- Bounds:
  - The history keeps at most `historyLimit` records, a new start option with a default of 256. The oldest record is dropped first.
  - A rack process keeps a firmware bundle it built while any of these needs it: a running or standby instance, some device's known-good firmware, or a kept record. It deletes the others, so `.rack/firmware/` stays bounded too, also in long `rack dev` sessions.
  - A rack never deletes bundles it did not build, so racks that share a base directory do not delete each other's firmware.
  - `rollback` can therefore reach only firmware that a kept record names.
- The history and the known-good firmware live in memory, and start empty with each rack process. Keeping them across restarts would need a decision of its own.

## Alternatives

- **Active rollback only**: no probation to configure. But a device that crashes at night stays down until someone rolls it back, which is the failure the user wants to guard against.
- **Fall back on any crash, not only during probation**: it would also cover defects that show up late. But a device that crashes for reasons outside its code, such as a full disk, would bounce to old firmware long after its update proved itself.
- **Keep every firmware bundle**: rollback could reach anything. But `.rack/firmware/` would keep growing, by one bundle per edit in `rack dev`.
- **Keep a history per device instead of one for the rack**: a busy device could not push out another device's records. But the bound would then grow with the number of devices, including `own` copies that come and go with the plan.
- **Store the history on disk**: rollback records would survive restarts. But rollback targets would also have to survive, which needs a retention policy across processes. It can come later.

## Impact

- A defective update falls back by itself within the probation window, and an operator can undo any update the history still keeps.
- Changes to P0 behavior:
  - A crash during probation falls back instead of resetting from the same firmware.
  - Firmware bundles that nothing needs are deleted.
- New public API:
  - `rollback` and `history` on the rack handle, and `UpdateRecord`.
  - `knownGood` and `probationUntil` in `SlotStatus`.
  - The start options `probation` and `historyLimit`.
- The update kinds come from [Hot swaps, cold swaps, and restarts](261116_233956-cold-swaps-and-restarts.md), and `rollback` and `history` are among its [on-demand reloads](261116_233956-cold-swaps-and-restarts.md#on-demand-reloads). [Management endpoint and the rack ctl command](261117_005821-management-endpoint.md) makes them reachable from outside the process.
- Follow-up work once this decision is accepted:
  - Probation, fallback, rollback, the history, and firmware retention in `src/rack.ts` and `src/firmware.ts`.
  - Tests:
    - a crash during probation falls back, and a crash after probation resets
    - group fallback
    - rollback, both by default and with `to`
    - a rollback that does not fit the plan is rejected
    - the history bound and its order
    - firmware deletion and retention
  - A README section on update safety.

## Implementation

- **API.** `rollback`, `history`, `UpdateRecord`, `UpdateCause`, and `RollbackOptions`, and `knownGood` and `probationUntil` in `SlotStatus` are all in `src/rack.ts`. The start options `probation` and `historyLimit` are in `src/options.ts` since 2026-12-28, when a manifest came to give them too, by [A manifest can give the start options that tune its rack](261227_205737-start-options-in-the-manifest.md).
- **Records.** Every update emits one `swap` event per device, whether it succeeded or failed, so `#record` turns those events into history records.
  - The cause travels in an `AsyncLocalStorage` context that `#operate` sets for each management operation. A fallback that a crash starts in the middle of a reload therefore keeps its own cause.
  - `time` is when the operation that made the record started.
  - A fallback's own event is a success. Its record keeps the crash as `error`, with `ok: true`.
- **Probation.** `#startProbation` runs after each successful update, unless the cause is a fallback.
  - A device whose new firmware is its known-good firmware gets no probation. That covers a rollback to known-good firmware, and a restart's consumers, which reload from the firmware they run.
  - Plugging a device makes its firmware known-good at once, as a cold start does, since there is nothing to fall back to.
  - [The rack waits timeouts and delays longer than a timer can wait](261210_222347-long-timeouts.md#where-the-rack-uses-it): `#startProbation` arms the probation's timer with `armTimer()` of `src/timers.ts`, and `unref()`. So a probation longer than 2^31 − 1 ms, about 24.8 days, lasts its whole length, where Bun's timer ended it after 1 ms and a crash then reset the new firmware instead of falling back. `test/safety.test.ts` tests a probation of 2^31 ms.
  - The devices of one update share one `Probation`, with one timer, as the Agent fixed on 2026-12-23. A later update of one of them alone starts it again for all of them. Once it has run out with each of them up, on the firmware that the probation began with, their firmware becomes known-good together, and otherwise it starts again, so a watchdog's bite no longer stops the timer. An unplug takes only its own device out. Until then, each device had a timer of its own, and such an update left it on probation alone: its crash took it back alone, to firmware of the contract before, while the rest of its group ran on with the new contract, against [Passive fallback](#passive-fallback).
- **Fallback.** `#recover` brings back every device that is down after a crash: it falls back while the device is on probation, and resets otherwise.
  - `#fallBack` resets a single device from its known-good firmware.
  - `#fallBackGroup` runs in the management queue and takes the group back through the cold engine of [Hot swaps, cold swaps, and restarts](261116_233956-cold-swaps-and-restarts.md#cold-swaps).
  - Both pass the crash on to `#reset` or `#installReplacement`, which set the slot `degraded`, with the crash as its error, when they install the known-good instance. `status()` never shows the fallback `online` while the install finishes.
  - The fallback's records come after that: `#fallBack` emits the `swap` event that `#record` turns into its record once the install and `#syncEvery()` have finished, and `#replaceCold` emits its group's once every member is installed, so `history()` holds a fallback a moment after `status()` shows it, and the known-good instances can answer calls in between. The tests that read a fallback's record with the rack handle's `history()` wait for it once `status()` shows the fallback. Until 2026-12-16, three tests of `test/safety.test.ts` read it without waiting, and each failed so on the workstation with 48 copies of it at once: the test of a probation of 2^31 ms, whose newest record was still the reload in 8 of 144 runs; the test of a crash on probation, after a call that the known-good instance had answered, in 2 of 432 runs; and the test of a group's fallback, which found neither of the group's records after two calls, in 1 of 576 runs. The two tests of `test/executable.test.ts` that read a fallback's records through `rack ctl history` read them at once too, until the Agent made them wait on 2026-12-16: against a rack whose fallback records came 1 s later, both failed at that read, and they pass now.
  - A fallback that fails leaves its record too, as the Agent added on 2026-12-16: `#reset` returns whether it installed an instance, and when it installed none, since the known-good firmware failed to start up to the crash limit, or a stuck thread of the device faulted the slot instead, `#fallBack` emits a failed `swap` event, whose record has `ok: false` and the slot's error, the known-good firmware's last failure. A fallback that the rack's stop or the device's leaving cuts short leaves none. Until then, `#fallBack` emitted its event only when the slot had an instance afterward, so such a fallback left no record, against [Update history](#update-history); by the code, so did one whose known-good instance crashed again before `#syncEvery()` finished, which now leaves its successful record, a race that no test reaches. A group's fallback already left its records, `ok: false`, through `#replaceCold`'s report of the failure. `test/safety.test.ts` tests both with a device whose known-good firmware's `powerOn` fails once a file beside it says that its resource is gone: on the workstation, the single device's test failed without the fix, and the group's passed before and after it.
  - A group's fallback names in each record the firmware that its device fell back from, as the Agent fixed on 2026-12-17: `#fallBackGroup` gives `#replaceCold` the firmware that the crash left on the crashed device's slot, as that device's `from`, as `#fallBack` gives a single device's. `#replaceCold` took each `from` from the member's installed instance, which the crash had taken, so the crashed device's records, of a fallback that succeeded or failed, had `from: null`, against [Update history](#update-history). So `rollback()` without `to`, which passes over a record whose `from` is `null` and takes a group back with its records, refused both devices after their group's fallback, as the Agent's probe found: the crashed one with `has no earlier firmware to roll back to`, and the other with `firmware null of store is no longer kept`. `test/safety.test.ts` checks `from` in the records of a group's fallback that succeeds and of one that fails, and tests a rollback after a group's fallback, which takes the group back to the firmware that it fell back from: on the workstation, each of the three tests failed without the fix.
  - Three ways in which a crash on probation didn't lead to its fallback are closed, as the Agent fixed on 2026-12-23. v1.1.0 has them too, as the Agent's probes found.
    - A group's fallback waits its turn among the management operations, and then took the group back even when a reload that came first had brought the crashed device other firmware, such as its fix. `#fallBackGroup` now decides when its turn comes: it leaves such a device alone, and one that has left the rack.
    - After a crash while an update of its slot still ran, the slot reset from the firmware on probation, and fell back only when that crashed again: a new instance that crashed while the old one still drained or powered off, or while another device of its group still started, and an old instance on probation that crashed during a swap that then failed. It now falls back once that update has ended, also over [Resets](261115_222025-p0-api-details.md#resets) for the last of them, since [Passive fallback](#passive-fallback) lets no instance on probation reset from the same firmware. Since 2026-12-27, the first of them goes back beside the old instance where it can, by [Starting again beside the old instance](261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance).
    - A group's fallback failed with `<device> is resetting; try again later` while another of its devices was resetting, or still ending after a watchdog's bite, and the group ran on with the new firmware and without probation. So it went when one device hung in native code, and its consumer crashed on the call that the bite failed. `#fallBackGroup` now waits for them, for `hookTimeout` at most, after which it fails as before.
    - `test/safety.test.ts` tests these, and the shared probation, with 11 tests, 9 of which failed without the fix on the workstation. The other two hold what worked before: a crash of the device that was not updated again takes the group back, and a fallback that finds a reset longer than `hookTimeout` fails.
- **Rollback.** `#rollback` finds the update that installed the current firmware, and its group, in the history.
  - Without `to`, that is the newest successful record that changed the device's firmware to the current one: its `to` is the current firmware, and its `from` is neither `null` nor its `to`. It passes over the records whose firmware stayed the same, such as those of a restart whose build came out the same, as one of a device whose file and the modules it imports are unchanged, and of a reload that changes only the configuration, as [A change of form](261211_025602-chassis-details.md#a-change-of-form) of the chassis form's details has it. Until 2026-12-12, it took the newest record whose `to` was the current firmware, so after such a record it refused with `already runs firmware`. `test/safety.test.ts` tests a rollback after a restart of an unchanged file, and after a reload that changes only the configuration, which also shows that the earlier firmware runs with the configuration that the manifest gives now. On 2026-12-12, both tests failed without the fix.
    - Past those records, an update that replaced a group is undone with its group. `test/safety.test.ts` tests a rollback after a contract change and a restart of the provider, which gives the provider and its consumer each a record that kept the firmware. On 2026-12-12, that test failed without the fix, with `store already runs firmware <hash>`.
    - It passes over a record by its firmware, not by its cause. A restart rebuilds the device from its file, so one after an edit that changed its build records two firmwares, and a rollback undoes it as any other update, to the firmware before it. `test/safety.test.ts` tests it. On 2026-12-12, a rule that also passed over every restart's record failed that test, with `counter has no earlier firmware to roll back to`, and the rule before the fix passed it.
  - The earlier firmware must have the same need names as the running plan. Their connectors may differ, as when a group undoes a contract change; the replacement checks them.
  - What it brings back stays wired as the device runs, as the Agent fixed on 2026-12-23, by the rule of [the wiring](261116_233956-cold-swaps-and-restarts.md#implementation) that also holds for the consumers of a restart. After a change that had failed, a rollback turned the device to the copy that the change had planned for its failed version, or failed with `RACK_MANIFEST` where the change had given a provider's port another name, against [Active rollback](#active-rollback), by which the earlier firmware fits the running plan "with the same needs and the same wired ports". 1.1.0 does so too. `test/changes.test.ts` tests it, hot and cold.
- **Firmware files.**
  - Every build goes through `#build`, which records the bundles this rack built.
  - `#collectGarbage` runs at the end of each management operation, in the queue, so it never deletes a bundle that an operation has built and not yet booted.
- **Tests:** `test/safety.test.ts`. Ten parts of the implementation were each taken out in turn, and each time at least one test failed.
- **The form of earlier firmware**, since 2026-12-23, by [the decision on the code that the manifest or a plug puts in a child process](261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in): the known-good firmware of a device has the form in which the device ran it last, `KnownGood` in `src/rack.ts`, in which a fallback starts it, and a rollback starts firmware in the form that it was given with its device.
- **The wires of a fallback**, since 2026-12-23, by [the decision on where the devices sit](261223_010700-where-devices-sit.md): `#wireFallback()` in `src/rack.ts` gives each need of the known-good firmware the first provider that [Wires](261223_010700-where-devices-sit.md#wires) lists, wherever that sits, and the devices then move to where what runs fits. A group starts its known-good firmware in the order of those wires, and so does one whose cold replacement failed.
- **The configuration of a fallback**, since 2026-12-23, by [the decision on the configurations that ran](261223_052414-configurations-that-ran.md): a fallback, of one device or of a group, starts the known-good firmware with the configuration with which that ran last, `KnownGood` in `src/rack.ts`. A rollback still starts the earlier firmware with the manifest's, but for firmware of another file than the manifest's, which gets the one that the device runs.
- **What falls back together**, since 2026-12-24, by [What falls back together](261223_033214-contracts-that-move-between-devices.md#what-falls-back-together): devices between which a contract changed share their probation, also when a reload replaced each of them on its own, and at a crash, `#goingBack()` in `src/rack.ts` takes back those that need it. The others keep their new firmware, and one that the update gave nothing new runs on, with the instance that it has. After a fallback of several devices that failed, each of them is on probation again with its new firmware, where the group had none before: a crash of its own resets it, since it falls back at most once per update, and begins that probation anew, and a crash of another device can still take it back.
- **A device that can't start as several go back**, since 2026-12-25, by [As several devices go back](261224_055131-starting-once-providers-run.md#as-several-devices-go-back): where a device that it uses is down, it goes back all the same, and starts once that one runs.
- **Old instances that hang or end during a change,** since 2026-12-28, by [the decision on hot swaps of hung devices](261227_210334-hot-swaps-of-hung-devices.md#what-the-swap-does-then), which comes first over [Passive fallback](#passive-fallback) here: a device on probation that hangs while a hot swap of it is under way gets the swap's firmware, and doesn't fall back.

## Confirmation

- The user asked for a passive fallback or an active rollback against device defects, and for bounded rollback records, and accepted this decision on 2026-11-17.
