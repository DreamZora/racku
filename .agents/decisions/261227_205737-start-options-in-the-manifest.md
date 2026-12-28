# Decision: A manifest can give the start options that tune its rack, over which those of start() and of the command's flags win

Status: accepted

## Background

- Eight options of `start()` tune a rack: `callTimeout`, `hookTimeout`, `drainTimeout`, `probation`, `historyLimit`, `watchdog`, `queueLimit`, and `logLimit`. `rack start`, `rack dev`, and an executable of `rack compile` reach two of them, by flags: `--no-watchdog`, which only sets `watchdog` to 0, and `--log-limit`.
- So an app that needs another value starts its rack from a program of its own, and loses what the commands do: applying the changes of files and of hot-plug directories, the signals and their exit codes, `--log json`, `--stop-on-stdin-close`, and packaging into an executable.
- The documentation sends apps there. [Hangs and watchdogs](../../docs/guides/faults.md#hangs-and-watchdogs) says to raise `watchdog` for a device with long synchronous work, such as large SQLite queries, which neither the commands nor the device itself can do.
- In the fourth round of trials, on 2026-12-27, the app `thumbs`, which calls a C library that can hang or crash on an image, started from a program of its own for two of these options: `watchdog: 3000`, so that a hung library is ended in time, and `probation: 0`, so that a bad image right after a change keeps the new firmware. It set `hookTimeout: 2000` there too, for another problem, issue #36. Its problem with the options is issue #35: "rack start and rack dev can't set probation or the watchdog's timeout, and neither can a single device".
- These values belong to the app: how long its devices may block, how long an update has to prove itself, how much its devices log. Whoever starts the rack doesn't know them, and every start of the app needs the same ones.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since the limits that fit an app hold however its rack is started; and maintainability, since they lie in one file, with the devices that they are for.

### Evidence

At `b054bca`:

- `runRack()` of `src/commands.ts`, which `rack start`, `rack dev`, and an executable share, calls `start()` with `baseDir`, `logger`, `plan`, `watchdog: 0` for `--no-watchdog`, and `logLimit` for `--log-limit`, and with nothing else of the options.
- `rack()` of `src/manifest.ts` drops a field that it doesn't know without a word, so `rack("app", { watchdog: 30_000, … })`, as a program in JavaScript can write it, starts with the default.
- `start()` takes each of the eight that is `undefined` or `null` as left out: each default stands behind `??`.
- The eight values reach three places: the rack's main thread; the backplane, which gets `callTimeout`, `hookTimeout`, and `queueLimit` as the rack is made; and each instance, which gets `callTimeout`, `watchdog`, `queueLimit`, and `logLimit` as it boots, and keeps them, in its Worker and in the main thread's handle on it.
- `rack plan` boots the devices to read what they declare, by the same code as a start. `rack compile` loads the manifest and bundles the device files, but boots none.
- In a reload, `#adopt()` of `src/rack.ts` refuses a manifest with another name, or of the other kind, with `RACK_SWAP_REJECTED`: "restart the rack to rename it". The reviewer of draft 1 probed what follows under `rack dev`, with a manifest that renames the rack:
  - each later change of a device file logs `reload failed: restart the rack to rename it`, and changes nothing, since the watch brings the edited manifest again with it, as the comment at `reloadOnce()` of `src/dev.ts` says;
  - `rack ctl reload` applies the device files under the manifest that the rack holds, and exits with 0;
  - the refusal shows in the console only, not in `rack ctl events`, since the watch writes to the command's logger, past the rack's log.
- Under `rack dev`, any file in the base directory counts as a change, but in `node_modules` and under a name that starts with a dot. So each write to a SQLite file there, as in the example app, brings a reload, with the entry `reload: no firmware changed`. The reviewer of draft 2 sent such an app about three orders a second, with every entry of the watch in the rack's log: after 6 minutes, 995 of the 1 000 records of `events()` were that entry, and the record of a swap was gone.
- An event-loop watchdog of 30 000 ms bites after up to 37.5 s, later than the 30 s of `callTimeout`, and than the 15 s that [Inputs that end a device](../../docs/guides/faults.md#inputs-that-end-a-device) gives its call, so that a hang, by the default `watchdog`, fails it with `RACK_DEVICE_FAULT`. The same reviewer ran that guide's code with `watchdog: 30_000`: the call that hung failed with `RACK_TIMEOUT` at 15 s, and the next one, with a good input, with `RACK_DEVICE_FAULT` at 29.7 s. By the guide's rule, the app then refuses the good input, and sends the bad one again.
- In an executable, an outside file that fails while the rack starts runs its packaged device by a rule of the start, `#powerUpFallingBack()` of `src/rack.ts`, which looks at no `probation`. The same reviewer had one crash in `powerOn`, throw in `activate`, and fail its `selfTest`, with `probation: 0`: each ran the packaged device.
- A device can already have itself caught sooner than the rack's `watchdog`: it arms a watchdog of its own as it starts, and feeds it from a timer. While a native call blocks its thread, that timer doesn't run either, in both forms. The reviewer probed it with a C loop of 14 s, a watchdog of the device's own of 1 000 ms, and the rack's default:

  | Form | The rack's watchdog bites after | The device's own bites after | Then |
  |---|---|---|---|
  | `sled` | 9.5 s | 1.25 s | `faulted`, since the thread is stuck |
  | `chassis` | 9.5 s | 1.25 s | online again |

- At a crash on probation, `#recover()` of `src/rack.ts` takes the device back, unless `slot.fellBack` holds: "Since its last update, the rack took it back with others, or failed to, so that a crash of its own resets it. It still goes back with another one that crashes." The reviewer gave one device that rule from the start, in a copy: its own crash kept the new firmware, and a crash of a device that a contract change had replaced with it took both back.

## Decision

### The field

```ts
export default rack("library", {
  // A search may block its device for 30 s, and its callers wait longer than the watchdog does.
  options: { watchdog: 30_000, callTimeout: 45_000 },
  devices: ["./devices"],
  roots: ["http-panel"],
});
```

- Both kinds of racks, placed and scanned, take `options`, of the type `RackOptions`: the eight options above, each with the meaning and the default that it has in `start()`. `StartOptions` extends that type, so each option is described once.
- An option that is `undefined` or `null` counts as left out, in the manifest as in `start()`, and so do `options` themselves.
- `rack()` checks the values as `start()` does, by the same rules, and fails with `RACK_MANIFEST`: "rack library: options.watchdog must be 0 or at least 1000 ms". So `rack plan` and `rack compile` report a wrong value too, before anything starts, and an edited manifest with one is refused as every manifest is that throws.
- An option by another name fails in the same way, unless its value is `undefined` or `null`, and the message lists the eight: a name with a typing error would otherwise do nothing, without a word.
- One of the eight names beside `options`, at the top of the spec, fails too, unless its value is `undefined` or `null`, and the message shows where it goes: whoever knows the options of `start()` may look for them there. Any other field that `rack()` doesn't know does nothing, as before, also a misspelled `option`: the type check reports it, and to refuse them all would stop each app whose manifest carries one without harm.
- The rack that starts a manifest, or takes it over in a reload, checks its options again, by the same function and with the same message, since another copy of racku can have made it. An older copy knows no `options`: its `rack()` drops them, and its `start()` doesn't look at them, as with each field that a later version adds.
- `baseDir`, `logger`, `control`, and `plan` stay with `start()`, since they say how one run is operated: where, who reads the log, who may connect, and whether the command keeps the plan file. So does `faultInjection`, a switch for tests, which a manifest would carry into production.

### Which value holds

- For each option on its own: the one that `start()` gets, else the manifest's, else the default.
- A flag sets an option of `start()`, so `--no-watchdog` and `--log-limit` win over the manifest. Whoever starts an app with the commands, or runs its executable, can replace no other value, unless the manifest reads it from somewhere, such as the environment: a manifest is code.
- `rack plan` boots the devices with the manifest's values too, so a device that needs a longer `hookTimeout` to boot gets it there as at a start.

### An edited manifest

- The options hold from the rack's start to its end. A reload whose manifest would change one of the values that hold is refused with `RACK_SWAP_REJECTED`, as one is that renames the rack: "restart the rack to change its options: watchdog from 10000 to 30000". An option that the edit takes out goes back to its default, which is such a change too.
- An edit that changes no value that holds applies, such as one of an option that a flag has set, or one that writes a default out.
- The refusal changes nothing in the rack. Under `rack dev`, the watch brings the edited manifest again with each later change, so until the edit is taken back, or the rack restarts, no change of a device file applies either, and each says so. `rack ctl reload` applies the device files under the manifest that the rack holds, as after a refused rename.
- Under `rack start`, nothing reads an edited manifest again, `rack ctl reload` included. So an edit of the options waits for the next start, as every other edit does there.
- **The failures of a watch reach the rack's log.** What a watch logs at the levels `error` and `warn` goes through the rack's log, as the management endpoint's own entries do by [The management endpoint](261210_222701-error-data-in-reports.md#the-management-endpoint), so that `events()`, `rack ctl events`, and the dashboard show it. That is `reload failed: <reason>`, for every reason for which a reload fails, such as a manifest that throws; `cannot watch <directory>: <reason>` and `stopped watching <directory>: <reason>`, after which no edit applies by itself; and the warning that the base directory's parent can't be watched. It holds for each watch: of `rack dev`, of an executable's `--watch`, and of the hot-plug directories. One that comes before the rack runs goes to the console only.
  - A reload of the watch that fails with the message of its last failure, when none has gone well since, says so in the console only. So the feed has a failure once, until it changes, as the rack's log has the reason for which it leaves a hot-plug file out: with a database in the base directory, each write to it would otherwise add a record after a refused edit. It also changes when one error breaks several device files of a scanned rack, since each reload names the one that failed first, and when a manifest's error names the copy of its bundle that ran. Each is a record then.
  - What a watch says when nothing fails stays the command's: `watching <directory> for changes`, `the manifest changed; applying it`, `applying the edited manifest again`, and `reload: no firmware changed`, which would fill the feed, as [Evidence](#evidence) shows.
  - The console shows each line once, as before.

### No options per device

- **`watchdog`:** a device that is to be caught sooner than the rack's watchdogs catch it arms one of its own, with `scope.watchdog()`, and feeds it from a timer. The guide says so where it treats native code, too, with its limits: at least 1 000 ms; only while the watchdogs watch, as the guide says, which issue #36 is about, for a device that hangs while a change replaces it; not under `watchdog: 0`; and only in a device whose code the app writes, since no standard device arms one. A device that may block for longer than the others needs the rack's option raised, as [Watchdog](261117_062959-watchdog.md#alternatives) decided.
- **`probation`:** not now. A device's author can know that a crash comes from an input and not from an update, and the rack can't. The rule for a device that says so exists, as [Evidence](#evidence) shows, but it leaves open what becomes of new firmware of such a device that crashes at every start: it would end `faulted` past the crash limit, without the fallback, or it would fall back then, which is a new rule for when a fallback comes. That needs a decision of its own, one app has asked so far, and an option of `device()` can come in any minor version. Issue #35 stays open for it.
  - Until then, an app whose device can crash for an input has three ways, each at a cost:
    - It turns the fallback off for the whole rack, with `probation: 0`. Then an update of any other device that crashes isn't taken back either.
    - It shortens the probation, such as to 10 s. An update that crashes at once is still taken back, and an input has less time to take one back, but one that crashes only later stays.
    - It keeps the fallback as it is. Then an input that ends the device while an update is on probation takes that update back: the next reload brings it again, which under `rack dev` comes with the next change of any file, and so does a swap, until the next such input. Where the update named another file in the manifest, it has to come again.
  - [Inputs that end a device](../../docs/guides/faults.md#inputs-that-end-a-device) has the caller remember an input that ended the device, which keeps it from doing so again.

### What `probation: 0` switches off

Wherever the documentation gives `probation: 0`, it says what that means: each new firmware is known-good at once, so no update falls back, and a crash resets the new firmware until the crash limit. In an executable, that covers an outside file too: one that keeps crashing once the rack runs ends `faulted`, and the packaged device doesn't run. One that fails while the executable starts still runs its packaged device, as [Evidence](#evidence) shows.

### What an operator sees

- When a manifest gives options, the rack logs them as it starts, before any device boots, at the level `info`: `the manifest's options: callTimeout 45000, watchdog 30000; replaced at the start: watchdog 0`, with `data`, `{ manifest: { callTimeout: 45000, watchdog: 30000 }, replaced: { watchdog: 0 } }`. `replaced` holds the options that `start()`, or a flag, gave other values, and is left out when there are none.
- No reload changes what holds, so that entry stays right until the rack ends. Once the feed has dropped it, the command's output still has it, and the manifest with which the rack started has the same values.
- Beyond that, the values show where they act, as before: `status()` lists each watchdog's `timeout`, and `probationUntil`; the errors of a timeout, and of a bite, name its milliseconds; and the log says when an instance drops entries, and of which level.

### Documentation

- `docs/guides/racks.md` gets a section on the options, with the example above, which value holds, how a manifest reads one from the environment, and what an edit does. And with what goes up along with `watchdog`: `callTimeout`, and each timeout that a caller gives its own call to such a device, past 1.25 times `watchdog`, so that a hang still fails the call with `RACK_DEVICE_FAULT`; and `hookTimeout`, past the longest that such a device may block, since a change that comes meanwhile otherwise ends its instance and fails its calls.
- `docs/reference/api.md`: `RackOptions`, which options of `start()` a manifest takes, and the new reason for which `reload()` refuses a manifest, in its JSDoc too.
- `docs/reference/cli.md`: that `--no-watchdog` and `--log-limit` win over the manifest, in the flags of an executable too.
- `docs/reference/limits.md`: its rows of the eight options, which call each "a `start()` option", and the wait for the packaged firmware of outside files, which is the rack's `hookTimeout`, by default 30 s, as in `docs/guides/running.md`. And that a `hookTimeout` above 60 s outlasts the waits of `rack ctl` and of the dashboard for a read, and that a short one bounds the `stopTimeout` of an agent host, which `docs/guides/ai.md` tells.
- `docs/reference/reports.md`, which names the options that bound its records, and whose table of the log gets the entry of the start, and those of a watch that fails, with which of them the feed has.
- `docs/guides/updates.md`: the options among what needs a restart, in [Changed plans and edited manifests](../../docs/guides/updates.md#changed-plans-and-edited-manifests), and what `probation: 0` switches off, in [Fallback](../../docs/guides/updates.md#fallback).
- `docs/guides/running.md#hot-reload-with-rack-dev`, which says that an edited manifest applies, gets the exception.
- `docs/guides/faults.md` names the field where it names an option, shows a device's own watchdog for native code, with its limits, and says in [Inputs that end a device](../../docs/guides/faults.md#inputs-that-end-a-device) that the timeout there goes up with `watchdog`.
- `docs/guides/testing.md#the-bench`: that a bench gets an app's values as `bench(file, { ...manifest.options })`.
- The skill for racku, in a line.

### Tests

- `rack()`: each option, in both kinds of racks; a wrong value of each; `undefined` and `null`; a name that it doesn't know; one of the eight names beside `options`, which fails, and one that is `undefined` there, which doesn't; `options` that isn't an object; and a manifest without `options`, which behaves as before. And that `start()` refuses the same values as before, with the messages as before.
- `start()`: that each of the eight values of a manifest acts, such as a bite after the manifest's `watchdog`, and no fallback with its `probation: 0`; that an option of `start()` wins over the manifest's, and one that is `undefined` or `null` doesn't; that a manifest made without `rack()`'s check fails; and what the rack logs at its start, with its data, with and without a value replaced.
- `rack start`, `rack dev`, and an executable, each run with a manifest that gives `watchdog`, which `rack ctl status` shows; `--no-watchdog` and `--log-limit` over the manifest's values; `rack plan` with a `hookTimeout` of the manifest that a device's boot exceeds; a wrong value in `rack plan`, in `rack compile`, and in an edited manifest under `rack dev`; and an executable with `probation: 0`, whose outside file runs its packaged device when it fails at the start, and ends `faulted` when it keeps crashing later, as its documentation says.
- A reload with another value, which is refused and names both values, with the devices as they were; one that takes an option out; one that changes no value that holds, which applies with the rest of the edit; and `rack dev` after a refused edit: a later change of a device file doesn't apply, `rack ctl events` shows why, once, `rack ctl reload` applies it, and taking the edit back applies everything.
- The failures of each of the three watches, such as a manifest that throws, a hot-plug directory whose reload fails, and a base directory that is removed: in `events()` once, on the console once for each time, again in both once a reload has gone well, and no `reload: no firmware changed` in `events()`.
- The guide's example, whose call to a device that hangs fails with `RACK_DEVICE_FAULT`, and a `chassis` device that blocks in native code and that its own watchdog has ended before the rack's would.
- `test/reference.test.ts` holds the defaults in the reference to the code by reading the text of `Rack`'s constructor. The defaults move into a table that `rack()` and `start()` share, and the test reads that.

### What this comes first over

- The decisions that made these values options of `start()`, or of a command, only: [Rack runtime](261112_043034-device-api.md#rack-runtime) for `callTimeout`, `hookTimeout`, and `drainTimeout`; [Known-good firmware and probation](261117_005743-fallback-rollback-and-history.md#known-good-firmware-and-probation) and [Update history](261117_005743-fallback-rollback-and-history.md#update-history); [Configuration and observation](261117_062959-watchdog.md#configuration-and-observation) of the watchdogs; [Bounded calls](261117_063228-bounded-backlogs.md#bounded-calls); and [The option](261223_192543-log-budget.md#the-option) `logLimit`. Their meanings, defaults, and bounds stay.
- The fields of a manifest, in [Rack manifest](261112_043034-device-api.md#rack-manifest) and [Scanned manifests](261116_233919-automatic-assembly.md#scanned-manifests), which gain one.
- [A hot-plug directory that a link leads out of the base directory](261217_111526-watches-of-hot-plug-directories.md#a-hot-plug-directory-that-a-link-leads-out-of-the-base-directory), by which the entries of a watch, "such as `watching <directory> for changes` and `reload failed`, stay the command's", for those that say that the watch or a reload failed. Its alternatives leave "which of them the feed should keep" to a decision of its own, which this is.
- [Bounds](261120_011627-single-executables.md#bounds) of executables, whose `probation` is "60 000 ms, as under `rack start`": it is the manifest's, where that gives one.
- [Applying a changed plan](261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan), by which `rack dev` applies manifest edits "instead of asking for a restart": an edit of the options asks for one, as a new name and a change of kind do.

## Alternatives

- **A flag for each option,** `--watchdog 30000 --probation 0`. A flag is for what an operator changes for one run. Each start of the app would have to repeat the app's own values: a script, a service file, the shell of an executable, and the person who types `rack dev`.
- **Export what the commands do,** such as `runRack()`, so that a program of one's own loses nothing. It would make public what the commands share, the signals, the watch, the endpoint, the exit codes, and their flags, for the sake of eight numbers, and an app would still need that program.
- **The fields beside `devices` and `roots`,** without `options`. One word less. But they would mix what a rack holds with how it is tuned, and each later field of a manifest would have to keep clear of the options' names.
- **A second export of the manifest's file,** such as `export const options`. The commands would read it, but a program that calls `start(manifest)` wouldn't have the values, and `rack compile` would have two things to carry.
- **A file of settings beside the manifest.** One more file, and one more format, for what is code already.
- **Apply changed options to the running rack:** the rack's own at once, and those that an instance keeps by replacing every device in the same reload, as for a changed configuration. It would spare a restart, and leave no lasting mix of limits, unless a replacement fails, whose device then runs with the old ones. But it replaces every device for a number that changes rarely, and the rack, the backplane, and a probation that runs would each have to take a new value in the middle. No one has asked, and an error that later becomes a success breaks nobody, so this can still come.
- **Apply the rest of the edit, and warn that the options wait for a restart.** The devices' changes would go on. But the rack would run with other values than the manifest that it holds says, for as long as nobody restarts it, and each later reload would have to warn again. For a name or a kind that needs a restart, the rack refuses already.
- **Refuse every field that `rack()` doesn't know.** A misspelled `option` would fail too. But a manifest that carries another field, for a tool or by spreading an object, works today, and would stop its app after a minor update, for a mistake that the type check reports.
- **Warn of one of the eight names at the top,** instead of failing. No app would stop. But the rack would go on running with other limits than its manifest reads, and say so in one line of its log.
- **Every entry of a watch in the rack's log,** as draft 2 had it. An operator who reads the feed would see each reload. But `reload: no firmware changed` alone filled the feed within 6 minutes, and pushed the other records out.
- **Only the refusal in the rack's log,** or nothing of the watch, as before. Less changes. But a manifest that throws, and a watch that has stopped, hold back every edit as the refusal does, and an agent that works through `rack ctl` would have no word of them either.
- **`probation` for each device,** in `device()`, as `swap: "cold"` is. See [No options per device](#no-options-per-device).
- **`watchdog` for each device,** in its spec or in its file: the device's own watchdog does it, but for a standard device and for a device that needs a longer one, and [Watchdog](261117_062959-watchdog.md#alternatives) declined it.
- **Leave it, and document the program of one's own.** The issue's app did that, and lost `rack dev` for it.

## Impact

- New public API: `options` in `PlacedRackSpec` and `ScannedRackSpec`, the type `RackOptions`, and `options` in `RackManifest`. What existed keeps its meaning, so this can come in a minor version. One thing fails that didn't: a manifest with one of the eight names at its top, which did nothing there. The release notes say so.
- A program, or a test, that starts an app's manifest with `start()` gets the manifest's values where it gives none of its own. `bench()` runs a device in a rack of its own, and gets none, unless the test passes them.
- An app that needed a program only for these values can go back to the commands.
- The failures of a watch now show in `events()`, each once until it changes, and so count among its 1 000 records.
- Failure modes: a wrong value or name stops the start, a plan, a build of an executable, or a reload, before anything changes, and names itself. A refused edit under `rack dev` holds back every later change until someone acts, and says so in the console at each of them, and in the feed once.
- An app that raises `watchdog` and no timeout of its calls hears `RACK_TIMEOUT` of a hang, not `RACK_DEVICE_FAULT`, as it does today with `start({ watchdog })`. The guides say what to raise with it.
- No cost while the rack runs.
- Part of issue #35 stays open: a device that keeps its new firmware when an input ends it.

## Decision process

- **Start:** issue #35, from the fourth round of trials, which the user started and reported as finished on 2026-12-27: "Trial workflow finished". The user wants known defects fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too"), 2026-12-10.
- **Read:** the issue, and the trial's log, `.agents/trials/thumbs/TRIAL.md`; `src/manifest.ts`, `src/commands.ts`, `src/dev.ts`, `src/executable.ts`, `src/cli.ts`, `src/instance.ts`, and, in `src/rack.ts`, `StartOptions`, the constructor of `Rack`, `#adopt()`, `#recover()`, `planRack()`, and the uses of the eight values; the decisions that [What this comes first over](#what-this-comes-first-over) names; and the guides and references that [Documentation](#documentation) names.
- **What the Agent weighed before the draft:** whether an edit of the options is refused, applies with a warning, or applies as far as it can; and whether a single device needs values of its own, which the issue asks for.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-27.
- **Round 1,** on 2026-12-27, by a fresh agent on Claude Opus 5.6, which got the draft, the issue, and the code at `b054bca`, and probed the rename under `rack dev`, a device's own watchdog in both forms, an executable with `probation: 0`, and a copy of the rack in which one device's own crash doesn't take its update back. Its verdict: the field, the precedence, and the refusal can stay, but not the draft as written. It held no need for Fable, if findings 1 to 4 were made: no security rule, no breaking change, and the tradeoffs are clear once their reasons are true. Fifteen findings, of which 1 to 4 were blocking, all made in draft 2:
  1. (blocking) The reason against a `probation` for one device was untrue: the rack has the rule already, as `slot.fellBack`. And the cost of declining wasn't stated. Draft 2 declines it for the reasons that hold, states both costs, and keeps that part of the issue open.
  2. (blocking) `probation: 0` as the guide's example would have agents turn the fallback off for every device, and in an executable the fallback to the packaged device too, which [Single executables](261120_011627-single-executables.md) promises. The example is `watchdog: 30_000` now, [a section](#what-probation-0-switches-off) says what 0 switches off, and that decision is among those that this one comes first over.
  3. (blocking) What a refused edit does to later changes under `rack dev` wasn't said, nor that it shows in the console only, and the reason against applying the rest with a warning was wrong: `rack ctl reload` is what says that all went well. Draft 2 states the consequence, sends the watch's entries through the rack's log, corrects the reason, names the departure from [Applying a changed plan](261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan), and weighs replacing every device instead.
  4. (blocking) `undefined` and `null` weren't defined. They count as left out.
  5. The app needed two of the options, not three, by its own program's words. Corrected, and the need rests on raising `watchdog`, which the guide tells apps to do.
  6. The limits of a device's own watchdog weren't given. They are now, with what the reviewer measured.
  7. Three of the eight options came from [Rack runtime](261112_043034-device-api.md#rack-runtime), which the draft didn't name. It does now, with the two decisions on the manifest's fields.
  8. "No value goes unchecked" was too strong. Corrected: an older copy of racku ignores the options.
  9. One of the eight names beside `options` still did nothing. It fails now.
  10. Nothing showed which values hold. The rack logs them at its start.
  11. What a long and a short `hookTimeout` run into goes into the documentation.
  12. to 14. More documents, more tests, and the alternative of exporting what the commands do, with what an operator of an executable can still replace.
  15. Small points: where `watchdog` is kept, both values in the refusal, and this record.
- **Draft 2,** by the Agent (Claude Opus 5.6), on 2026-12-27. The change of finding 3 went further than the finding: every entry of a watch about a reload was to go through the rack's log, not the refusal alone, since a manifest that throws was as hard to find, and in a scanned rack a device that doesn't build.
- **Round 2,** on 2026-12-27, by another fresh agent on Claude Opus 5.6, which got draft 2 with its record, the issue, the sources, and the code at `14a29a9`, and built a copy of racku with the draft to probe it. Its verdict: the field, the precedence, the refusal, and declining a `probation` for one device can stay, but the draft couldn't be accepted as written. It held no need for Fable if findings 1 to 3 were made. Eight findings, of which it held 1 and 2 blocking, and said that 1, 3, and a part of 2 contradict their sources. The Agent checked each against its source, and made all of them in draft 3:
  1. (blocking) `rack compile` boots no device. Two statements said that it does. Corrected.
  2. (blocking) Every entry of a watch in the rack's log reversed [an accepted decision](261217_111526-watches-of-hot-plug-directories.md#a-hot-plug-directory-that-a-link-leads-out-of-the-base-directory) without naming it, and filled the feed; the reason given for it, that a device that doesn't build is hard to find, is untrue in a placed rack, whose failed swap logs it; and `stopped watching` and `cannot watch` were left out. Now only the failures go there, these two among them, each once until it changes; the decision is named; and the reason is corrected.
  3. `probation: 0` doesn't keep an outside file that fails while the executable starts from running its packaged device. Corrected, with a test of both cases.
  4. With the draft's own example, [Inputs that end a device](../../docs/guides/faults.md#inputs-that-end-a-device) would have an app blame the wrong input. The example raises `callTimeout` too, and both guides say what goes up with `watchdog`.
  5. A short `probation` for the whole rack is a third way. It is named, with its cost.
  6. Only the eight names fail at the top. The draft says why, that `undefined` and `null` count as left out there, and that the release notes name it, and weighs a warning, and a refusal of every unknown field.
  7. When the entry of the start comes, and its data, were open, and so was what an edit does under `rack start`. Decided and said.
  8. More documents and tests. Added.
- **Draft 3,** by the Agent (Claude Opus 5.6), on 2026-12-27.
- **Round 3,** on 2026-12-28, by a third fresh agent on Claude Opus 5.6, which got draft 3 with its record, the issue, the sources, and the code at `14a29a9`. It built the changed rules as a prototype, and ran `rack dev`, `rack start` with a hot-plug directory, and an executable with `--watch` on it: in each, a failure that came again was in the feed once, and on the console every time. Its verdict: draft 3 can be accepted with changes of wording only; no finding is blocking, and it needn't go to Fable. Eight findings, all wording, of which it said that 1, 2, and 4 to 7 contradict a source or a probe. The Agent checked them, and made all:
  1. What brings an update back after a fallback: a plain reload does, too, and a swap wherever the file is the same. Corrected by [Fallback](../../docs/guides/updates.md#fallback).
  2. "Once, until it changes": the failure of a scanned rack names the file that failed first, which can be another one each time. In a probe, 41 failed reloads made 18 records. The text says so. To compare with every message since the last reload that went well would keep fewer, but would be another rule, which nothing needs yet.
  3. `hookTimeout` goes up along with `watchdog` too. Added to what the guide says.
  4. A section of the testing guide has another name. Corrected.
  5. A device ends `faulted` past its crash limit, not at the first crash. Corrected, in two places.
  6. The log doesn't name the limit that an instance passed. Corrected.
  7. `start()` doesn't take every option that is `null` as left out, only the eight. Corrected.
  8. Five sentences got clearer: a failure before the rack runs, one more entry of the command's own, an unknown name without a value, when a device's own watchdog watches, and this record.
- **Open questions:** there is none.
- **Not checked:** macOS and Windows; an outside file with `probation: 0` on the last draft, which the reviewer of draft 2 ran; and the whole suite with the change, which its implementation runs.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-28, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. The grounds: an app's limits lie in one file, and hold however its rack is started, so that no app needs a program of its own for them; what can go wrong names itself, before anything changes; and the part of the issue that has no clear answer yet stays open there.

## Implementation

- Built on 2026-12-28.
- `src/options.ts` holds `RackOptions`, and `RACK_OPTIONS`, the one table of the eight options' defaults and of the values that they take. `optionsOfStart()` checks what `start()` gets, and `optionsOfManifest()` what a manifest gives; `optionsThatHold()` says which value holds, and `optionsReplaced()` which of the manifest's `start()` replaced.
- `src/manifest.ts`: `rack()` checks the `options` of both kinds of racks, refuses one of the eight names beside them, and keeps those that have a value, frozen, in `RackManifest.options`.
- `src/rack.ts`: `StartOptions` extends `RackOptions`. The constructor of `Rack` works out the values that hold, `#logOptions()` logs the manifest's before any device boots, and `#adopt()` refuses a manifest that would change one that holds.
- `src/dev.ts` and `src/commands.ts`: `watchAndReload()` takes the rack's log as `rackLog`, which `runRack()` gives once the rack runs. Which failure the feed has once counts the watch's own reloads: a `rack ctl reload` that goes well in between doesn't bring a repeated one into the feed again.
- `src/bench.ts` takes the default of `callTimeout` from the table.
- The documentation that [Documentation](#documentation) lists, the row of `RACK_SWAP_REJECTED` in `docs/reference/errors.md`, and the map of the guides. The guide's example gives `hookTimeout: 45_000` too, since the text below it asks for that where a device may block for 30 s.
- Tests: `test/options.test.ts`, and those beside their neighbors in `test/manifest.test.ts`, `test/watch.test.ts`, `test/cli.test.ts`, `test/hotplug.test.ts`, `test/executable.test.ts`, `test/chassis-guides.test.ts`, and `test/bench.test.ts`. Each of 49 deliberate breaks of the rules made at least one of them fail. No test shows that the wait for the packaged firmware of outside files follows the manifest's `hookTimeout`, nor that one above 60 s outlasts the reads of `rack ctl` and of the dashboard, which would take over a minute.
