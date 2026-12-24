# Updates

Every change of a device's firmware, configuration, or place in a running rack goes through one process, the swap.

## The swap sequence

Every swap follows the same sequence:

1. The new firmware boots in a standby instance, and the rack checks that ports other devices use, a panel's routes included, still exist with the same connector. If not, the swap is rejected with `RACK_SWAP_REJECTED`. The rack checks it again right before the calls switch in step 4: another device can [fall back](#fallback) meanwhile, to firmware that uses such a port, or that lacks a port which the new instance uses.
2. The new instance runs `powerOn` and `selfTest` while the old one keeps serving.
3. The old instance runs `deactivate`. If the device has `snapshot`/`restore`, calls to the slot are held while the old instance finishes its calls, and its snapshot is restored into the new instance.
4. The new instance runs `activate`. Calls to the slot are held for a moment and then switch to it in one step; held calls go to the new instance, and none are lost.
5. The old instance finishes the calls it still holds, runs `powerOff`, and is terminated. Calls still running after `drainTimeout` fail with `RACK_LINK_DOWN`.

If anything in steps 1–4 fails, the new instance is discarded, the old one is reactivated and keeps serving, and the slot reports `degraded`. Its watchdogs watch it again from there. An old instance that doesn't answer `deactivate` within `hookTimeout`, or doesn't activate again, can't keep serving: the rack ends it and resets the device from its old firmware, as after a watchdog bite.

## Hot swaps, cold swaps, and restarts

The sequence above is a **hot swap**, and `reload()`, `rack dev`, and `swap()` use it by default. Two more kinds replace a device without letting its old and new instances overlap:

| | Hot swap | Cold swap | Restart |
|---|---|---|---|
| Old and new instance | Overlap; the new one starts first | Never overlap; the old one stops first | Never overlap |
| Calls to the device | Held for a moment | Held while it stops and starts | Held while it stops and starts |
| State | Moves through `snapshot` and `restore` | Moves through `snapshot` and `restore` | Starts fresh |
| Used for | Every compatible change | Devices that declare `swap: "cold"`, and contract changes | `rack.restart(name)` |

- **Cold swaps.** A device declares `swap: "cold"` when two of its instances must never run at the same time, for example because it holds a file lock or a serial port. The new instance starts only once the old instance's thread has stopped, even a thread blocked in native code, or, for a [`chassis` device](faults.md#faults-in-native-code), once its process has ended, as [Stuck threads](faults.md#stuck-threads) describes. Calls that arrive meanwhile wait for the new instance, up to their own timeouts. If the new instance fails to start, the old firmware starts again from its snapshot, and the slot reports `degraded`.
- **Restarts.** `rack.restart(name)` rebuilds the device from its file and starts it from scratch, without its state. Its direct consumers then reload, keeping their state and the providers that they use, so their `powerOn` runs again against the new instance. `{ cascade: false }` leaves the consumers running. If the restarted device fails to start, its old firmware starts again without state.
- **Contract changes.** A new firmware can change a port that consumers use, for example by moving a connector to `/v2`. When the consumers' new firmware matches the change, as it does when they share the edited connector file, the rack replaces the provider and those consumers together. Each device of the group stops before the ones that it uses, and starts after them, with its state carried over. When a consumer's firmware does not match, nothing stops, and the replacement fails with `RACK_SWAP_REJECTED`.
  - One edit can change the contracts of several providers. When a consumer's new firmware needs the new contracts of more than one, or one provider's new firmware needs another's, `reload()` replaces them all as one group.
  - A group holds only devices that already run. When a consumer's new firmware needs a device that the same edit adds, and that device needs the changed contract too, neither can go first, so make two edits: the changed contract first, then the new device.
- **Results.** `reload()` and `restart()` resolve with one result per device that they replaced, plugged, or unplugged, and each result and `swap` event carries a `mode`: `hot`, `cold`, `restart`, `plug`, or `unplug`.
  - `reload()` replaces only the devices whose firmware, configuration, or place changed, so it resolves with `[]` when none did, and `rack ctl reload` prints `[]`.
  - A firmware's hash is its bundle's, which leaves out comments: a change to a comment alone leaves the firmware as it was, and replaces nothing.

A hot swap hands over everything the rack holds. In-memory state crosses only through `snapshot`, because a Worker's memory cannot move to another Worker.

| Context | How it reaches the new instance |
|---|---|
| Calls in flight | They finish on the old instance before it retires |
| New calls | Held, then sent to the new instance in order |
| Links to and from other devices | Switched to the new instance in one step |
| Event subscriptions | Made again by the new instance, usually in `powerOn` |
| Events sent to it during the hold | Queued, then delivered, up to `queueLimit` |
| HTTP connections and WebSockets | Stay with the [HTTP panel](http.md), a device of its own; a device's own [listener](listeners.md) hands its port over |
| Timers and background tasks | Stopped by `deactivate`, started again by `activate` |
| In-memory state | `snapshot` on the old instance, `restore` on the new one |
| Open files and sockets | Not handed over: the old instance closes them and the new one opens its own |

## Changed plans and edited manifests

When a scanned rack's plan changes, or `rack dev` sees the manifest change, the running rack moves to the new layout without a restart:

1. Devices that are new are plugged, from the bottom up, and devices that stay move to their new slots without restarting.
2. Devices whose firmware, configuration, or [form](racks.md#placing-devices-by-hand) changed are replaced.
3. Needs whose provider changed are rewired. The device keeps running, and only its calls switch to the new provider.
4. Devices that left are unplugged, from the top down, once nothing uses them.

- **Failures:** a step that fails is reported in the results of `reload()`, and the rest of the rack keeps running. An edited manifest that the rack refuses before the first step, such as for a device file that doesn't build, changes nothing: `reload()` rejects, and the rack keeps the manifest that it runs.
  - A device whose replacement failed runs its old firmware, with its old needs. One that the change leaves out stays, with the devices that it uses, as long as another device still uses it, and its unplug is reported as failed.
  - When the change has ended, the rack moves the devices whose slots no longer fit what runs, so that each lies above those that it uses, as [the gravity rule](../concepts.md#the-gravity-rule) has it. That restarts nothing, and a warning in the log names them.
  - In a rack placed by hand, an edited manifest that puts a device's provider above it turns the need to its patch, or to the only other provider below. When there is none, that step fails with `RACK_MANIFEST`, as the rack's start would, and the device keeps its provider and moves back above it.
  - Devices that need each other, or more devices than the rack has slots for, can be left too. They all serve, with a warning, until a later change ends that, as [Limits](../reference/limits.md#slots) says.
- **A change of configuration** that fails, such as one with which the new instance's `powerOn` throws, leaves the device serving with the configuration that it runs, `degraded`, and a reset after a crash starts it with that one.
  - Each reload that tries a change of form again, as below, tries it again too, and so do a swap and a restart of the device, until it succeeds or the manifest takes it back. A `faulted` device starts at such a reload when the manifest changes its configuration or its form, also back to what it ran with; when that start fails too, a restart or a swap tries again.
  - The manifest's configuration goes with the manifest's file. A swap, a restart, or a rollback that starts a device from another file, such as one that a [fallback](#fallback) brought back, starts it with the configuration that it runs.
- **A change of form,** which the edited manifest, or a scanned rack's `chassis` paths, make, replaces the device as any change does: by a hot swap, a cold swap, or with its group for a contract change, with its state and its [listeners](listeners.md) handed over.
  - Its firmware stays the same, so its result and its record in `history()` name the same firmware before and after, and a device that runs its known-good firmware starts no probation.
  - The device runs in its old form until its new instance serves. When the replacement fails, such as for a configuration that can't cross a process, the device serves on in its old form, `degraded`, and `reload()` reports the failure. A reset after a crash starts it in that form too.
  - Each later reload that compares the devices with the manifest tries the change again: every reload of a scanned rack, and each `reload(manifest)`, as `rack dev` runs one at each change until the edited manifest applies whole. A swap and a restart of the device try it again too, and after a change to `chassis`, so does a rollback.
  - Code that the manifest, or a `plug()`, put in a child process stays out of the rack's process until one of them says otherwise. For each device, the rack keeps the form that they last gave it with each of its firmwares, also while the device is out of the rack. A swap, a restart, and a rollback start a firmware in that form, or in a child process while the device itself is `chassis`. So after a change from a `chassis` file to a `sled` one, a rollback, and a swap that names the earlier file, start that file in a child process again. Firmware that they never gave the device, such as that of another file which a swap names, or a version of its file that only another device had, starts in a child process once its file was given one, or ran in one, at any device. A file goes by its path and by its real path, so this also holds once a symbolic link leads to a new release. The next reload that compares the devices with the manifest brings the manifest's file and form back.
- **Under `rack start`:** the plan file decides. A new plan runs only once the file records it, for example after `rack plan --write`.
- **Restart needed:** renaming the rack, and switching between slots and scanned devices.
- **From code:** `reload(manifest)` applies an edited manifest the same way.

## Fallback

An update can pass `selfTest` and still be defective. The rack guards against that in two ways.

- **Known-good firmware.** Each device has one: the firmware it started with at cold start, or the last firmware that got through probation. In an executable, a device's first known-good firmware is the one packaged inside it, so a device that starts from an outside file starts on probation, as [A rack in one executable](running.md#a-rack-in-one-executable) describes.
- **Probation.** After an update, the new instance is on probation for `probation` milliseconds, 60 000 by default.
- **Falling back.** If the instance crashes on probation, or a watchdog bites, the rack does not reset it from the same firmware. It starts the known-good firmware instead, fresh, in the form in which that ran last and with the configuration that the device had before the update, and the slot reports `degraded` with the crash as its error. A group replaced together for a contract change falls back together, so providers and consumers keep matching contracts, and one whose configuration alone the update changed gets its earlier one back.
  - An update of one of the group meanwhile starts the probation of all of them again, and their firmware becomes known-good together.
  - The group falls back once the operations before it have ended. When one of them brings the crashed device other firmware, such as a reload of its fixed file, that firmware stays.
- **What it uses then.** The known-good firmware can have other needs than the version that crashed. Each need takes the first of these that provides its connector: what the plan or a patch gives it, the provider that the device has, the one that it had when it last ran this firmware, and, unless it is an `own` need, the only device that provides the connector, hot-plug devices and copies aside. The device then moves above what it uses, as after a change, and when no order of slots holds all the devices, they serve on with a warning, as [Limits](../reference/limits.md#slots) says.
  - A need whose port the configuration names, by [`patched()`](devices.md#needs-from-configuration), takes the provider that it had with the configuration that comes back, or, when it had none then, the port that this names. When neither is there, it goes without, since another device with the same connector isn't the one that the configuration means. A patch or a `use` entry of the manifest's for the need itself comes before that, as at a start.
  - When nothing provides it, such as after an update that took the provider out of the rack, the need goes without. A warning in the log names it, and its calls fail with `RACK_LINK_DOWN` until a reload, or a swap of the device, gives it a provider.
- **What tries the update again.** The next reload that compares the device with the manifest gives it the manifest's firmware and configuration again, and a rollback undoes the fallback. A restart and a swap build the file that the device then has: the new version again where the update changed that file, and the earlier one where the update brought another file.
  - Once a file that the update changed is put back, a `reload()` without a manifest finds nothing to replace, and nothing tells that the device still has its earlier configuration. A restart, a swap, or a reload with the manifest gives it the manifest's.
- **Limits.** A device falls back at most once per update. Setting `probation: 0` turns fallback off.
- **Status.** `status()` shows each device's `knownGood` firmware hash, and `probationUntil` while it is on probation.

## Rollback

- `rack.rollback(name)` goes back to the firmware before the current one, as a hot or cold swap, keeping the state. Undoing a group replacement takes the whole group back.
- `rack.rollback(name, { to: hash })` goes back to any firmware the history still keeps.
- A rollback restores code only: the earlier firmware starts with the manifest's configuration, by [the rule of a restart](#changed-plans-and-edited-manifests), and in the form that the manifest, or a `plug()`, last gave it, or in a child process while the device is `chassis`. The device keeps the providers that it uses. When the earlier firmware has other needs than the running plan, the rollback fails with `RACK_SWAP_REJECTED`, and nothing changes.

## History

- `rack.history(name?)` lists the updates newest first, for the whole rack or for one device. That covers every swap, cold swap, restart, plug, unplug, rollback, and fallback, whether it succeeded or failed.

  ```js
  { seq: 12, time: 1763300000000, device: "orders", mode: "restart", cause: "fallback",
    from: "9c1e…", to: "7f3a…", ok: true, error: { code: "RACK_DEVICE_FAULT", message: "…" } }
  ```

- **Fields.** `mode` says how the device was updated: `hot`, `cold`, `restart`, `plug`, or `unplug`. `cause` says what asked for it: the operation, `reload`, `swap`, `restart`, `rollback`, `plug`, or `unplug`, or a `fallback`. So a device that `reload()` plugs or unplugs has the cause `reload`, and only `plug()` and `unplug()` give the causes `plug` and `unplug`. Records of one group replacement share a `group`. The rollback records are the ones whose cause is `rollback` or `fallback`.
- **Errors.** A record's `error` is in its reported form, as [Errors in reports](../reference/reports.md#errors-in-reports) describes: its `data` as JSON writes it, a `bigint` as a string ending in `n`, within 4 096 characters. A longer one loses its `data`, then the end of its message, and carries `cut: true`. The operation that failed rejected with the error as it came: a device's own error whole, and an error that the rack built around a device's text, such as the wrap of a hook's error of another code, with that text cut to 16 384 characters, as [Errors in reports](../reference/reports.md#errors-in-reports) lists them. The log line of the failure holds up to 16 384 characters of its message, so a build failure of tens of errors shows whole there.
- **Limit.** The history keeps at most `historyLimit` records, 256 by default, in memory, and a restart of the rack starts it empty.
- **Firmware files.** The rack deletes the firmware bundles it built once nothing needs them: no instance, no known-good firmware, and no kept record. With a bundle go the other files that its build wrote, such as those that its device imports with `type: "file"`, unless firmware that stays wrote them too. A rack that holds its base directory's management endpoint, as under `rack start`, also deletes at its start the firmware that earlier runs and `rack plan` left; a rack without one can't know that no other rack uses that firmware, and leaves it. So `.rack/firmware/` stays bounded, and `rollback` reaches only the firmware the kept records name.
