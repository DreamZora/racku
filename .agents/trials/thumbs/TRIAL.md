# Trial: thumbs

racku commit: 95157f4878168c190ebf9a90fe1811fc785bc8d4

## Problems

### rack start can't set probation or the watchdog

- Doing: planning how a bad image right after a change keeps the new firmware, and how a hung library is ended in time
- Happened: `probation` and `watchdog` are options of `start()` only; `rack start` and `rack dev` have `--no-watchdog`, and no flag or manifest field for either value, and there is no setting per device
- Expected: to say in the manifest, or per device, that a crash of the library device is caused by its input, so that it doesn't take a change back, and how long it may block
- Fell short: the API
- Where: `reference/cli.md#flags-of-rack-start-and-rack-dev`, `reference/api.md#start`. `guides/faults.md#faults-in-native-code` says that a crash during probation takes an update back, but not what an app does about it
- Workaround: `main.ts` of my own, which calls `start()` with `probation: 0` (for every device), `watchdog: 3000`, `hookTimeout: 2000` (see the next problem), and `control: true`; no source read
- Cost: slowed

### A change made while the library is stuck fails, and a good image is then taken for a bad one

- Doing: probing a change (`rack ctl reload`) while `never-returns.ppm` was with the `chassis` library device, and a good image waited behind it
- Happened: the event-loop watchdog (3 s) did not bite the old instance. The reload printed `"mode": "hot", "error": { "code": "RACK_HOOK_FAILED", "message": "library: deactivate timed out after 30000 ms" }`. Meanwhile my call timeout (5 s) ended the stuck call, and the good image, sent next to the same blocked instance, timed out too: `good 422`, remembered as bad for good
- Expected: the watchdog that ends a stuck instance to end it during a change too, and the change to apply
- Fell short: the API
- Where: `guides/faults.md#hangs-and-watchdogs` says watchdogs watch only up to `deactivate`, and `guides/updates.md#the-swap-sequence` that an unanswered `deactivate` waits `hookTimeout`. Neither, nor `guides/faults.md#faults-in-native-code`, which recommends `chassis` for code that hangs, says what an app does so that such a device can still be changed
- Workaround: `swap: "cold"` on the library device, and `hookTimeout: 2000` for the whole rack; the change then applies (`"mode": "cold"`) while the library is stuck. No source read
- Cost: slowed

### A timed out call doesn't say whether the provider started it

- Doing: telling a bad image from one that never reached the library
- Happened: `RACK_TIMEOUT` is the same for a call that hung the library and for one that only waited for a blocked or swapping instance; `RACK_LINK_DOWN` the same for a call made during a reset and for one still running on a retired instance
- Expected: something in the error, such as in `data`, that says whether the provider's handler began
- Fell short: the API
- Where: `reference/errors.md#codes`, `RACK_TIMEOUT` and `RACK_LINK_DOWN`
- Workaround: the api device gives the library one call at a time, and the timeouts are ordered (watchdog 3 s, or `hookTimeout` 2 s during a change, below the call's 8 s), so that a call only times out when the library really holds it
- Cost: slowed

### A chassis crash prints Bun's own crash report, which calls it a bug in Bun

- Doing: the first run of the library tests with the bad samples
- Happened: the output of `bun test`, and later the rack's stderr, got `panic: Segmentation fault at address 0x0` and `oh no: Bun has crashed. This indicates a bug in Bun, not your code.`, with no device named on those lines
- Expected: only the rack's `library crashed: process N ended by SIGSEGV`, or Bun's report marked as the device process's
- Fell short: an error message
- Where: output of a `chassis` device's process; `guides/faults.md#faults-in-native-code` doesn't mention it
- Workaround: none needed, the rack recovered; no source read
- Cost: minor

### A config schema with only optional fields fails without a config

- Doing: giving the api device two timeouts with defaults for its tests, and mounting it without `config`
- Happened: `RackError: api: invalid config: Invalid type: Expected Object but received undefined` at start, while the bench tests, which pass a config, passed
- Expected: a slot without `config` to give `{}` to an object schema, or the documentation to say that it gives `undefined`
- Fell short: the documentation
- Where: `guides/devices.md`, which shows `config: v.object(...)`, and `guides/racks.md#placing-devices-by-hand`
- Workaround: `v.optional(v.object(...), {})`; no source read
- Cost: minor

### A command with an inline script was denied

- Doing: appending to this file with `bun -e`, since shell redirection isn't allowed
- Happened: `Permission for this tool use was denied ... '(...)' group directly follows a statement or word on the same line`
- Expected: the call to run, as earlier `bun -e` calls did
- Fell short: the trial setup
- Where: the permission check of the Bash tool on quoted script text
- Workaround: the editing tool
- Cost: minor

## Summary

- Works: everything of `SPEC.md`. `bun test` (9 tests) and `bun check.ts` pass. Devices: `tally` (counts), `library` (`chassis`, the calls of the C library), `api` (HTTP, one image at a time), and the HTTP panel. To change the library while the app runs, edit `devices/library.ts` and run `bunx rack ctl reload` in this folder; also tried while the library was stuck (`scratch/probe.ts`).
- Doesn't work: nothing that the spec asks for. Outside it: the bad images and counts are lost if `tally` crashes, and a change of `api.ts` while an image is with the library doesn't hand its queue to the new instance, so a copy of that image could reach the library again.
