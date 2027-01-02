# Error codes

## RackError

Errors cross the backplane as `RackError`s with a `code`, a `message`, and optional `data`.

A device gives its callers codes of its own by throwing `new RackError(code, message, data?)`. Its codes must not start with `RACK_`, except `RACK_OVERLOADED` for a limit of its own; any other exception reaches the caller as `RACK_DEVICE_FAULT`, as [Data and errors](../guides/devices.md#data-and-errors) describes.

An error that racku throws to a caller, a failed call or the rejection of an operation of the rack handle, keeps the code, the message, and the data that it came with, a `bigint` included. The errors that the rack builds around a device's text, such as a crash's, a watchdog's bite, or the wrap of a hook's error of another code, hold at most 16 384 characters of that text, the last `…` where the rack cut it. The wrap of a hook's error of another code, and the error of a device file that fails to load or boot, keep the device's whole message at `data.cause.message`, while the error of a file that fails to describe keeps only the cut. A report holds the same error in its reported form: its data as JSON writes it, a `bigint` as a string ending in `n`, within 4 096 characters, its long message cut at its end, and `cut: true` when the rack cut it, as [Errors in reports](reports.md#errors-in-reports) describes.

## Codes

| Code | Meaning |
|---|---|
| `RACK_TIMEOUT` | The call timed out. |
| `RACK_CANCELLED` | The caller cancelled the call. |
| `RACK_LINK_DOWN` | The provider is offline, resetting, faulted, or retired, or the rack is stopped. At an uplink, there is [no connection to the other rack](../guides/connected-racks.md#without-a-connection), or it broke. A call that was under way may have run. |
| `RACK_NO_ROUTE` | No such device, port, or method, or a port of an uplink that the switch in the other rack doesn't offer with the same connector. |
| `RACK_INVALID_INPUT` / `RACK_INVALID_OUTPUT` | Input or output failed its schema, cannot be cloned, holds a value that can't cross a process to or from a `chassis` device, or [to another rack](../guides/connected-racks.md#what-crosses), such as a `SharedArrayBuffer`, or lists a buffer that cannot be transferred. A method of the rack handle also fails with `RACK_INVALID_INPUT` for an argument of the wrong kind, such as `events()`'s `after`, `rollback()`'s `to`, or `restart()`'s `cascade`, before it does anything. The management endpoint answers `RACK_INVALID_OUTPUT`, with HTTP 500, when it failed to answer, which only a defect of racku causes: an operation may have run, and the history shows its outcome. |
| `RACK_INVALID_CONFIG` | A device's configuration failed its schema, or, as the rack starts, that of a `chassis` device holds a value that can't cross a process. |
| `RACK_DEVICE_FAULT` | The device threw a non-`RackError` exception, crashed, hung until a watchdog bit, stopped answering its hooks while it stopped, or has a stuck thread. For a `chassis` device, also when its process ended, as by `abort()` in native code, or the rack ended it for a cause of its own, such as a message of its process that the rack doesn't take, as [The log](reports.md#the-log) lists the details; when a watchdog bit because a large message to or from the device took longer to cross, or to be refused, than the watchdog's timeout, though the device's event loop ran, as [Chassis devices](limits.md#chassis-devices) says; or when its process, or a process of its group, is stuck. |
| `RACK_OVERLOADED` | The call would exceed `queueLimit`, or the device refused it for a limit of its own. |
| `RACK_MANIFEST` | The manifest or the assembly is invalid, such as a `form` other than `"sled"` and `"chassis"`, specs of one device file of a scanned rack that give it both forms, or a device that fails to load or boot, a `chassis` device whose process fails to start included. |
| `RACK_SWAP_REJECTED` | A swap, plug, unplug, or reload was refused, for example while a thread of the device is stuck, when a manifest changes what [needs a restart](../guides/updates.md#changed-plans-and-edited-manifests) of the rack, or when a reload gives a `chassis` device a configuration that can't cross a process; or a fault injection was, in a rack started without `faultInjection` or for a hang while watchdogs are off. |
| `RACK_HOOK_FAILED` | A lifecycle hook failed or timed out, such as the `snapshot` of a `chassis` device whose value can't cross a process, or the `restore` of such a state in one. |

## Codes of the standard devices

| Code | Device | Meaning |
|---|---|---|
| `SQL_ERROR` | `sqlite` | The database failed the statement. `data.code` holds the driver's code, such as `SQLITE_CONSTRAINT_UNIQUE`. |

## Codes of racku/ai

| Code | What it means |
|---|---|
| `AI_INVALID` | A vendor value that can't be read, a decision vendor's answer that leaves a question without an answer, a value of a form, a fallback's answer, server-sent events, container bytes, or an HTTP description or an endpoint that doesn't fit what it must be. `data` holds the path and, where a schema failed, its issues. An option of `racku/ai` out of its range, such as a timeout above 2 147 483 647 ms or a `maxSteps` of `NaN`, fails with it too: its message names the option, its range, and the value, a number by its text and any other value by its type, and its `data` holds the value under the option's name. |
| `AI_UNMAPPED` | A write met items without an equivalent that weren't left out or replaced. `data.items` lists up to 100 of them, each with its kind and path, and `data.more` the number of the others. |
| `AI_LIMIT` | An input exceeded a bound, such as the 64 MiB of the container or an agent's `maxSteps`. `data` names the bound and its value. |
| `AI_VENDOR` | A vendor's error, which a request function or a provider of a connector passes on, also one [inside an answer](ai.md#errors-inside-answers) of status 200, or a vendor that can't be reached, of the type `server`, or doesn't answer in time, of the type `timeout`: `data.error` is the error form, which `writeError` writes in any vendor's format. |
| `AI_AGENT` | An agent's run failed for a reason without a code of its own, such as a hook that threw something other than a `RackError`, or the host of runs refused a call. `data.where` names the model, a hook, the tools, the loop, or the host, and `data.reason` the host's reason. |
