# Updates

Every change of a device's firmware, configuration, or place in a running rack goes through one process, the swap.

## The swap sequence

Every swap follows the same sequence:

1. The new firmware boots in a standby instance, and the rack checks that ports other devices use, a panel's routes included, still exist with the same connector. If not, the swap is rejected with `RACK_SWAP_REJECTED`. The rack checks it again right before the calls switch in step 4: another device can [fall back](#fallback) meanwhile, to firmware that uses such a port, or that lacks a port which the new instance uses.
2. The new instance runs `powerOn` and `selfTest` while the old one keeps serving.
3. The old instance runs `deactivate`. If the device has `snapshot`/`restore`, calls to the slot are held while the old instance finishes its calls and takes the events that have come to it, and its snapshot is restored into the new instance.
4. The new instance runs `activate`. Calls to the slot are held for a moment and then switch to it in one step; held calls go to the new instance, and none are lost.
5. The old instance finishes the calls it still holds, takes the events that have come to it, runs `powerOff`, and is terminated. Calls still running after `drainTimeout` fail with `RACK_LINK_DOWN`.

If anything in steps 1–4 fails, the new instance is discarded, the old one is reactivated and keeps serving, and the slot reports `degraded`. An old instance that doesn't activate again can't keep serving: the rack ends it and resets the device from its old firmware, as after a watchdog bite.

**When the old instance hangs or crashes** before the calls switch, there is nothing to keep, so the swap goes on with the new one. A fix for a device that hangs applies like every other change:

- **The rack ends an old instance that no longer answers:** when a [watchdog](faults.md#hangs-and-watchdogs) bites it, 10 to 12.5 s after it began to hang by default; when it doesn't answer `deactivate`, or the stop of its listeners, within `hookTimeout`; or when its calls or its `snapshot` take longer than `drainTimeout` or `hookTimeout`, and it doesn't answer the rack then either. One that still answers is only slow: the swap fails, and it serves on with its state.
- **Its calls in flight** fail with `RACK_DEVICE_FAULT`. From then on, the device's calls and events wait for the new instance, so a caller that calls again reaches that one. When the new one fails too, they fail with `RACK_LINK_DOWN`, and the device resets.
- **Its state is lost,** unless it had given its `snapshot` already. The log says so: `<device>: the new instance starts without the old one's state`.
- **A thread that gets stuck** in native code meanwhile holds the swap up for at most `hookTimeout`, as [Stuck threads](faults.md#stuck-threads) describes.

When the device hung before the change was asked for, the watchdog can come first. The device then resets, and a change that comes meanwhile is refused with `<device> is resetting; try again later`: ask for it again once the device serves. A `sled` device whose thread is stuck in native code refuses every change until that has ended, so a library that can hang belongs in a [`chassis` device](faults.md#faults-in-native-code).

## Hot swaps, cold swaps, and restarts

The sequence above is a **hot swap**, and `reload()`, `rack dev`, and `swap()` use it by default. Two more kinds replace a device without letting its old and new instances overlap:

| | Hot swap | Cold swap | Restart |
|---|---|---|---|
| Old and new instance | Overlap; the new one starts first | Never overlap; the old one stops first | Never overlap |
| Calls to the device | Held for a moment | Held while it stops and starts | Held while it stops and starts |
| State | Moves through `snapshot` and `restore` | Moves through `snapshot` and `restore` | Starts fresh |
| Used for | Every compatible change | Devices that declare `swap: "cold"`, and contract changes | `rack.restart(name)` |

- **Cold swaps.** A device declares `swap: "cold"` when two of its instances must never run at the same time, for example because it holds a file lock or a serial port, or when it can't take calls while it stops, such as one that [hosts agents](ai.md#an-agent-device). The new instance starts only once the old instance's thread has stopped, even a thread blocked in native code, or, for a [`chassis` device](faults.md#faults-in-native-code), once its process has ended, as [Stuck threads](faults.md#stuck-threads) describes. Calls that arrive meanwhile wait for the new instance, up to their own timeouts. If the new instance fails to start, the old firmware starts again from its snapshot, and the slot reports `degraded`. When the new one had begun its `activate` by then, that snapshot can lack what it did, such as the numbers that it gave out, and `restore` hears so from its argument `stale`, as [The context](devices.md#the-context) describes.
- **Restarts.** `rack.restart(name)` rebuilds the device from its file and starts it from scratch, without its state. Its direct consumers then reload, keeping their state and the providers that they use, so their `powerOn` runs again against the new instance, but for those that started after it anyway, such as one that [waited](faults.md#crashes) for it. `{ cascade: false }` leaves the consumers running. If the restarted device fails to start, its old firmware starts again without state.
- **When the old firmware doesn't start either,** such as while a device that it uses is down, the replaced device resets, as after a [crash](faults.md#crashes), so it starts again once that device runs. When that firmware is on [probation](#fallback), a start of it that fails takes the device back to its known-good one instead, unless a device that it uses was down meanwhile.
- **Contract changes.** A new firmware can change a port that consumers use, for example by moving a connector to `/v2`. When the consumers' new firmware matches the change, as it does when they share the edited connector file, the rack replaces the provider and those consumers together. Each device of the group stops before the ones that it uses, and starts after them, with its state carried over. When a consumer's firmware does not match, nothing stops, and the replacement fails with `RACK_SWAP_REJECTED`.
  - One edit can change the contracts of several providers. When a consumer's new firmware needs the new contracts of more than one, or one provider's new firmware needs another's, `reload()` replaces them all as one group.
  - One edit can also move a contract from one device to another, for example by splitting a device in two, while the consumers' files stay as they are. `reload()` plugs or replaces the new provider first, turns the consumers to it while they run, and replaces the old provider then. The new provider starts with a state of its own.
  - When none of the devices can go first, as when two exchange their contracts or one renames a port, `reload()` replaces them as one group, with the consumers of those ports, which start again with the firmware and the state that they had.
  - A group holds only devices that already run. When a consumer's new firmware needs a device that the same edit adds, such as a copy for an `own` need, and that device needs the changed contract too, neither can go first, so make two edits: the changed contract first, then the new device. The same goes for a new device that takes a contract from one which gains a port that the new device needs: first the new port, then the new device with the contract.
- **Results.** `reload()` and `restart()` resolve with one result per device that they replaced, plugged, or unplugged, and each result and `swap` event carries a `mode`: `hot`, `cold`, `restart`, `plug`, or `unplug`.
  - `reload()` replaces the devices whose firmware, configuration, or form changed, and others only in a group, as above. When nothing changed, it resolves with `[]`, and `rack ctl reload` prints `[]`.
  - The results of `reload()` come in the order in which its steps ended.
  - A firmware's hash is its bundle's, which leaves out comments: a change to a comment alone leaves the firmware as it was, and replaces nothing.

## What a hot swap hands over

A hot swap hands over everything the rack holds. In-memory state crosses only through `snapshot`, because a Worker's memory cannot move to another Worker.

| Context | How it reaches the new instance |
|---|---|
| Calls in flight | They finish on the old instance before it retires |
| New calls | Held, then sent to the new instance in order |
| Links to and from other devices | Switched to the new instance in one step |
| Event subscriptions | Made again by the new instance, usually in `powerOn` |
| Events sent to it during the hold | Queued, then delivered, up to `queueLimit` |
| Events that it emits | Its subscribers get those of both instances, as below |
| HTTP connections and WebSockets | Stay with the [HTTP panel](http.md), a device of its own; a device's own [listener](listeners.md) hands its port over |
| Timers and background tasks | Stopped by `deactivate`, started again by `activate` |
| In-memory state | `snapshot` on the old instance, `restore` on the new one |
| Open files and sockets | Not handed over: the old instance closes them and the new one opens its own |

The devices that subscribe to the events of a replaced one get those of its old and its new instance, each of them once. So they do when it's replaced by a cold swap, restarts, or resets after a crash. When a subscriber is replaced itself, each event reaches one of its two instances. And before it's replaced, unplugged, or stopped with the rack, it takes what has come to it.

- **In order:** first what the old instance emitted before the switch, however much of it still waits at the subscriber, and then what the new one emits from its `activate` on. An event that a new instance emits earlier, such as in `powerOn`, is dropped, with a warning in the log.
- **After the switch,** the old instance still emits while it finishes its calls and its [streams](data.md#streams), and in its `powerOff`. These events come between those of the new one. So a device that tells the others that it goes does so in `deactivate`: what it says in `powerOff` can come after the first words of the new instance.
- **With `snapshot` and `restore`,** a device finishes its calls before the switch, but not its streams. In a hot swap, the new instance speaks for the device once it has the state, so what the old one emits in its `powerOff` is dropped, with the same warning. What it still has to say, it emits in `snapshot`, or hands over. The device's events keep one order then, as long as its streams emit none, nor does an `async` handler that `snapshot` hasn't waited for.
- **In a hot swap of the subscriber,** its new instance takes what comes from the switch on, while the old one still takes what had come before. For one order over both, give the device `snapshot` and `restore`, or `swap: "cold"`: the new instance then takes its first event once the old one has taken its last.
- **What a subscriber misses:**
  - what another device emitted before it was in service with a need for that one, and had subscribed: as the rack starts, for example, when the devices below it start first, before it's plugged in, or before its need turns to that device;
  - what waits for it as it crashes, what comes while it's down, and what an instance that was replaced before then still emits. When a change is replacing it already, it misses only what had come to it, unless that change fails and leaves it down;
  - what a device below it emits once it has stopped, since the upper one stops first: as the rack stops, and when both are replaced as one group. The lower one still finishes its calls then, for up to `drainTimeout`, and what it emits until it has ended reaches nobody;
  - what a device that crashed hadn't sent yet;
  - what comes while `queueLimit` events wait for it already, as [Overload](faults.md#overload) describes;
  - what it hasn't taken within `drainTimeout` as it's replaced itself, unplugged, or stopped with the rack, such as when thousands of events wait for a slow handler. The log says then how many it dropped. A hot swap that hands its state over fails instead, and the device misses nothing;
  - what an `async` handler of its own does after its first `await`, when the instance ends meanwhile: nothing waits for a handler to finish. `powerOff` runs once the device has taken what had come to it, so a device can wait there for the handlers that still run, whose own events still go out. One that hands its state over waits for them in `snapshot` too, which runs before, so that the state has what they did, and their events go out;
  - what the other device emits, or still keeps for it, when one of the two blocks its event loop for longer than a swap waits: `hookTimeout`, and then `drainTimeout`. The [watchdog](faults.md#hangs-and-watchdogs) resets it before that by default.

  A device that can't do without one of these numbers its events, or keeps them, and offers a call that gives those after a number.

## Changed plans and edited manifests

When a scanned rack's plan changes, or `rack dev` sees the manifest change, the running rack moves to the new layout without a restart:

1. Devices that are new are plugged, from the bottom up, and devices that stay move to their new slots without restarting.
2. Devices whose firmware, configuration, or [form](racks.md#placing-devices-by-hand) changed are replaced.
3. Needs whose provider changed are rewired. The device keeps running, and only its calls switch to the new provider.
4. Devices that left are unplugged, from the top down, once nothing uses them.

- **Order:** a device of steps 1 and 2 waits for the others while a need of its own has no provider yet, or while another device still uses a port that its new firmware drops. Such a need turns to its new provider right before its old one is replaced, and never to a device that is down. A device that is `faulted` holds back no contract that moves: it stays down, and uses its new provider once a swap or a restart starts it again. Neither does one whose [reset waits](faults.md#crashes) for another device: it uses its new provider once it starts again.
- **A dropped port** in a rack placed by hand: a need without a patch turns to the only other device below its own that provides the connector, as it would at a fresh start, and stays there when the port comes back. A patch keeps the need where it is, so new firmware without the port fails with `RACK_SWAP_REJECTED`.
- **Failures:** a step that fails is reported in the results of `reload()`, and the rest of the rack keeps running. An edited manifest that the rack refuses before the first step, such as for a device file that doesn't build, changes nothing: `reload()` rejects, and the rack keeps the manifest that it runs.
  - A device whose replacement failed runs its old firmware, with its old needs. One that the change leaves out stays, with the devices that it uses, as long as another device still uses it, and its unplug is reported as failed.
  - A need whose new provider didn't start, went back, or is down keeps the one that it has, also through a swap or a restart of its device. Each later reload that compares the devices with the manifest tries to turn it again: every reload of a scanned rack, and each `reload(manifest)`, as `rack dev` runs one at each change until the edited manifest applies whole. When the configuration names the new one, by [`patched()`](devices.md#needs-from-configuration), the swap and the restart fail, and the device runs on.
  - When the device has new firmware, or another configuration, too, it runs on as it was until the new provider runs: its replacement fails with `RACK_SWAP_REJECTED`, such as "`orders.db` can't turn to `pg.db`: `pg` is down". That goes by the need's name, and a need with another name is new, for which the device starts also while its provider is down. The [HTTP panel](http.md#routes) names its needs after the addresses of its routes, so a route that an edit gives to a device that is down answers with 503 until that one runs.
  - When the change has ended, the rack moves the devices whose slots no longer fit what runs, so that each lies above those that it uses, as [the gravity rule](../concepts.md#the-gravity-rule) has it. That restarts nothing, and a warning in the log names them.
  - In a rack placed by hand, an edited manifest that puts a device's provider above it turns the need to its patch, or to the only other provider below. When there is none, that step fails with `RACK_MANIFEST`, as the rack's start would, and the device keeps its provider and moves back above it.
  - Devices that need each other, or more devices than the rack has slots for, can be left too. They all serve, with a warning, until a later change ends that, as [Limits](../reference/limits.md#slots) says.
- **A change of configuration** that fails, such as one with which the new instance's `powerOn` throws, leaves the device serving with the configuration that it runs, `degraded`, and a reset after a crash starts it with that one.
  - Each reload that tries a change of form again, as below, tries it again too, and so do a swap and a restart of the device, until it succeeds or the manifest takes it back. A `faulted` device starts at such a reload when the manifest changes its configuration or its form, also back to what it ran with; when that start fails too, a restart or a swap tries again.
  - The manifest's configuration goes with the manifest's file. A swap, a restart, or a rollback that starts a device from another file, such as one that a [fallback](#fallback) brought back, starts it with the configuration that it runs.
- **A change of form,** which the edited manifest, or a scanned rack's `chassis` paths, make, replaces the device as any change does: by a hot swap, a cold swap, or with its group for a contract change, with its state and its [listeners](listeners.md) handed over.
  - Its firmware stays the same, so its result and its record in `history()` name the same firmware before and after, and a device that runs its known-good firmware starts no probation.
  - The device runs in its old form until its new instance serves. When the replacement fails, such as for a configuration that can't cross a process, the device serves on in its old form, `degraded`, and `reload()` reports the failure. A reset after a crash starts it in that form too.
  - Each later reload that compares the devices with the manifest tries the change again. A swap and a restart of the device try it again too, and after a change to `chassis`, so does a rollback.
  - Code that the manifest, or a `plug()`, put in a child process stays out of the rack's process until one of them says otherwise. For each device, the rack keeps the form that they last gave it with each of its firmwares, also while the device is out of the rack. A swap, a restart, and a rollback start a firmware in that form, or in a child process while the device itself is `chassis`. So after a change from a `chassis` file to a `sled` one, a rollback, and a swap that names the earlier file, start that file in a child process again. Firmware that they never gave the device, such as that of another file which a swap names, or a version of its file that only another device had, starts in a child process once its file was given one, or ran in one, at any device. A file goes by its path and by its real path, so this also holds once a symbolic link leads to a new release. The next reload that compares the devices with the manifest brings the manifest's file and form back.
- **Under `rack start`:** the plan file decides. A new plan runs only once the file records it, for example after `rack plan --write`. An edited manifest applies at the next start: neither `rack start` nor `rack ctl reload` reads it again.
- **Restart needed:** renaming the rack, switching between slots and scanned devices, and changing one of the [options that tune the rack](racks.md#options-that-tune-the-rack). The rack refuses such a manifest with `RACK_SWAP_REJECTED`, such as `restart the rack to change its options: watchdog from 10000 to 30000`, and nothing changes.
  - An option that an edit takes out goes back to its default, which is such a change too. An edit that changes no value that holds applies, such as one of an option that a flag has set.
  - Under `rack dev`, each later change brings the refused manifest again. So no change applies, not one of a device file either, until the edit is taken back or the rack restarts. `rack ctl reload` applies the device files meanwhile, under the manifest that the rack runs.
- **From code:** `reload(manifest)` applies an edited manifest the same way.

## Fallback

An update can pass `selfTest` and still be defective. The rack guards against that in two ways.

- **Known-good firmware.** Each device has one: the firmware it started with at cold start, or the last firmware that got through probation. In an executable, a device's first known-good firmware is the one packaged inside it, so a device that starts from an outside file starts on probation, as [A rack in one executable](running.md#a-rack-in-one-executable) describes.
- **Probation.** After an update, the new instance is on probation for `probation` milliseconds, an [option of the rack](racks.md#options-that-tune-the-rack), 60 000 by default.
- **Falling back.** If the instance crashes on probation, or a watchdog bites, the rack does not reset it from the same firmware. It starts the known-good firmware instead, fresh, in the form in which that ran last and with the configuration that the device had before the update, and the slot reports `degraded` with the crash as its error. That comes at once, as a rule also while the old instance of a hot swap still finishes its calls: [Crashes](faults.md#crashes) says when it waits for that one.
- **What goes back with it.** After an update that changed a contract, or moved one to another device, a fallback takes along what the devices need of each other.
  - Each device goes along that uses a port which the earlier firmware doesn't give, when the update gave it new firmware or another configuration.
  - When none of its providers serves a need as they run then, the first of them goes along whose own earlier firmware gives the connector: the provider that the need had when its device last ran the earlier firmware, the one from before the update, and the one that the update gives it.
  - Each gets back the firmware and the configuration that it had before the update, and finds its providers as the next point says. The others keep their new firmware. So when a contract moved from `a` to `b`, a crash of `b` takes back `a` too, which gives the contract again, while a crash of `a` takes back `a` alone.
  - A device whose firmware and configuration the update left alone runs on, with its state, its connections, and its other calls. Once its earlier provider runs again, its needs turn back to it. Until then, only their calls fail, at once.
  - A device that the update plugged has no earlier firmware, and runs on too. Its needs take another provider, as the next point says, when there is one.
  - A device that is `faulted` stays down, so that its start can't fail the fallback of the others.
  - An [every need](hotplug.md#every-needs) takes no device along. When an update changed the contract between a host and the devices that its every need reaches, each of them goes back alone, and the host reaches those that provide the contract that it then has.
  - One of several devices that go back can fail to start since a device that it uses is down, such as one that crashed about the same time. It goes back all the same, and starts once that device runs, as after a [crash](faults.md#crashes).
  - When one of several devices that go back doesn't start for another reason, none of them goes back: each runs its new firmware again, and the crashed one resets from the firmware that crashed. That can happen when the update took the provider of one of them out of the rack, and it calls that provider as it starts. Until its next update, such as a restart, a crash of its own resets such a device, and a crash of another one can still take it back.
  - A warning in the log names the devices that go back, and their records in `history()` share a `group`.
  - An update of one of them meanwhile starts the probation of all of them again, and so does a reset after a fallback that failed. Their firmware becomes known-good together, and only while none of them is down.
  - After such an update, several devices go back together, or one goes back alone, once the operations before their fallback have ended, the rest of the update included. When one of those brings the crashed device other firmware, such as a reload of its fixed file, that firmware stays.
- **What it uses then.** The known-good firmware can have other needs than the version that crashed. Each need takes the first of these that provides its connector: what the plan or a patch gives it, the provider that the device has, the one that it had when it last ran this firmware, the one that it had before the update, and, unless it is an `own` need, the only device that provides the connector, hot-plug devices and copies aside. A provider that is `faulted`, or that crashed and waits for its own fallback, comes after all of these. The device then moves above what it uses, as after a change, and when no order of slots holds all the devices, they serve on with a warning, as [Limits](../reference/limits.md#slots) says.
  - The rack chooses as the fallback begins, and again at each start of the device, also in a reset, for a need whose provider is `faulted`, or waits for its own fallback. A need that an update only turned to another provider, while its old one still gives the connector, stays with the new one. And while a reload runs, a need gets another provider only at its turn, as those of the other devices do.
  - A need whose port the configuration names, by [`patched()`](devices.md#needs-from-configuration), takes the provider that it had with the configuration that comes back, or, when it had none then, the port that this names. When neither is there, it goes without, since another device with the same connector isn't the one that the configuration means. A patch or a `use` entry of the manifest's for the need itself comes before that, as at a start.
  - When nothing provides it, such as after an update that took the provider out of the rack, the need goes without. A warning in the log names it, and its calls fail with `RACK_LINK_DOWN`, or with `RACK_NO_ROUTE` when its provider runs without the port, or gives another connector on it. At the end of each operation, of each fallback, and of each reset, the rack gives such a need a provider by the same rule, once one runs.
- **What tries the update again.** The next reload that compares the device with the manifest gives it the manifest's firmware and configuration again, and a rollback undoes the fallback, unless a device that ran on uses a port that this would take away, as [Rollback](#rollback) says. A restart and a swap build the file that the device then has: the new version again where the update changed that file, and the earlier one where the update brought another file.
  - Once a file that the update changed is put back, a `reload()` without a manifest finds nothing to replace, and nothing tells that the device still has its earlier configuration. A restart, a swap, or a reload with the manifest gives it the manifest's.
- **Limits.** A device falls back at most once per update.
- **Turning it off.** With `probation: 0`, each new firmware is known-good at once. So no update of any device falls back, and a crash resets the new firmware, until the [crash limit](faults.md#crashes). In an [executable](running.md#a-rack-in-one-executable), an outside file that keeps crashing once the rack runs ends `faulted`, and the packaged device doesn't run. One that fails while the executable starts still runs its packaged device.
- **Status.** `status()` shows each device's `knownGood` firmware hash, and `probationUntil` while it is on probation.

## Rollback

- `rack.rollback(name)` goes back to the firmware before the current one, as a hot or cold swap, keeping the state. Undoing a group replacement takes the whole group back.
- `rack.rollback(name, { to: hash })` goes back to any firmware the history still keeps.
- A rollback restores code only: the earlier firmware starts with the manifest's configuration, by [the rule of a restart](#changed-plans-and-edited-manifests), and in the form that the manifest, or a `plug()`, last gave it, or in a child process while the device is `chassis`. The device keeps the providers that it uses. When the earlier firmware has other needs than the running plan, the rollback fails with `RACK_SWAP_REJECTED`, and nothing changes.
- After an update that moved a contract to another device, or gave its port another name, put the files back and reload. A rollback turns no device to another port, except in a rack placed by hand, those that the update replaced together. So the new provider can't go back to firmware without the contract while other devices use it: the rollback fails, and every device runs on.

## History

- `rack.history(name?)` lists the updates newest first, for the whole rack or for one device. That covers every swap, cold swap, restart, plug, unplug, rollback, and fallback, whether it succeeded or failed.

  ```js
  { seq: 12, time: 1763300000000, device: "orders", mode: "restart", cause: "fallback",
    from: "9c1e…", to: "7f3a…", ok: true, error: { code: "RACK_DEVICE_FAULT", message: "…" } }
  ```

- **Fields.** `mode` says how the device was updated: `hot`, `cold`, `restart`, `plug`, or `unplug`. `cause` says what asked for it: the operation, `reload`, `swap`, `restart`, `rollback`, `plug`, or `unplug`, or a `fallback`. So a device that `reload()` plugs or unplugs has the cause `reload`, and only `plug()` and `unplug()` give the causes `plug` and `unplug`. Records of one group replacement share a `group`. The rollback records are the ones whose cause is `rollback` or `fallback`.
- **Errors.** A record's `error` is in its reported form, as [Errors in reports](../reference/reports.md#errors-in-reports) describes: its `data` as JSON writes it, a `bigint` as a string ending in `n`, within 4 096 characters. A longer one loses its `data`, then the end of its message, and carries `cut: true`. The operation that failed rejected with the error as it came: a device's own error whole, and an error that the rack built around a device's text, such as the wrap of a hook's error of another code, with that text cut to 16 384 characters, as [Errors in reports](../reference/reports.md#errors-in-reports) lists them. The log line of the failure holds up to 16 384 characters of its message, so a build failure of tens of errors shows whole there.
- **Limit.** The history keeps at most `historyLimit` records, an [option of the rack](racks.md#options-that-tune-the-rack), 256 by default, in memory, and a restart of the rack starts it empty.
- **Firmware files.** The rack deletes the firmware bundles it built once nothing needs them: no instance, no known-good firmware, and no kept record. With a bundle go the other files that its build wrote, such as those that its device imports with `type: "file"`, unless firmware that stays wrote them too. A rack that holds its base directory's management endpoint, as under `rack start`, also deletes at its start the firmware that earlier runs and `rack plan` left; a rack without one can't know that no other rack uses that firmware, and leaves it. So `.rack/firmware/` stays bounded, and `rollback` reaches only the firmware the kept records name.
