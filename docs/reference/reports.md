# Reports

A running rack reports what it does in five ways: `status()`, `metrics()`, `history()`, `events()`, and the log. `rack ctl` prints the first four as JSON. [Managing a running rack](../guides/managing.md) shows how to reach them. The errors that the reports hold are in a form that JSON always writes, within a bound, as [Errors in reports](#errors-in-reports) describes.

## status()

`status()` returns one entry per device, bottom slot first, of the type `SlotStatus`. It answers at once, not with a promise:

| Field | What it holds |
|---|---|
| `name`, `model` | The device's name and model. |
| `u`, `height` | Its lowest slot, and how many U it takes. |
| `state` | `"online"`, `"swapping"`, `"degraded"`, `"resetting"`, or `"faulted"`. It is `"swapping"` while an operation replaces the device, also once the old instance is gone, until the new one serves or the operation fails. |
| `firmware` | The firmware hash of the installed instance, or `null` while none is installed. |
| `knownGood` | The hash of the firmware the device falls back to, as [Fallback](../guides/updates.md#fallback) describes. |
| `probationUntil` | While the installed instance is on probation, when probation ends, a millisecond timestamp. |
| `source` | The absolute path of the device file. In an executable, a device of the app names the place of its outside file under the base directory, whether or not the file is there, as [A rack in one executable](../guides/running.md#a-rack-in-one-executable) describes. |
| `packaged` | In an executable, `true` while the device runs the firmware packaged inside it; absent otherwise. |
| `inFlight` | The calls the installed instance is serving, from other devices and from outside the rack. |
| `crashes` | How many times the device crashed within the crash window, watchdog bites included: a number. The window is 60 seconds, or four times the longest timeout of the device's watchdogs that the rack knows, when that is longer than 15 seconds. A crash doesn't count when a device that this one uses has been down since the crash before, as [Crashes](../guides/faults.md#crashes) describes. A swap that succeeds sets it back to 0. |
| `error` | The last failed swap or crash, in its reported form, `{ code, message, data?, cut? }`, as [Errors in reports](#errors-in-reports) describes. A reset that succeeds leaves it; a swap that succeeds clears it. |
| `watchdogs` | The installed instance's watchdogs that the rack knows, as [Hangs and watchdogs](../guides/faults.md#hangs-and-watchdogs) describes, the event loop's first, each with its `name`, `timeout`, and `lastFed`. |
| `stuck` | The threads of earlier instances that are stuck in native code, each with its `firmware`, `since`, and the `listeners` it kept. For a `chassis` device, the earlier instances whose child, or a process of the child's group, didn't end within `hookTimeout` of the end of the instance, each also with the child's `pid`; `since` is when the rack ended the instance, or for a child that exited by itself, when its group was killed. No other instance of the device starts until they end. |
| `listeners` | The installed instance's listeners, each with its `url`, `certificates`, `requests` in flight, and open `webSockets`. |
| `owner` | For a copy that serves an `own` need, the instance whose need it serves. |
| `hotplug` | `true` for a device of a [hot-plug directory](../guides/hotplug.md), and for a copy that one owns; absent otherwise. |
| `form` | `"chassis"` for a device whose instances run each in a child process of its own, as `slot(source, { form: "chassis" })` declares it; absent for a `sled` device, whose instances run in Workers of the rack's process. It is the form of the instance that the slot runs, or ran last: an edited manifest that changes a device's form replaces the device, and `form` changes once the new instance is installed. After a change of form that failed, it stays the form of the instance that serves on, as [Limits](limits.md#chassis-devices) says. After a rollback, a fallback, or a swap to other code, it can differ from the form that the manifest gives, until an operation brings that back, such as a reload that compares the devices with the manifest. |
| `pid` | For a `chassis` device, the process id of its installed instance's child, which changes with each new instance; absent while no instance is installed, such as while the slot is `faulted`, and for a `sled` device. On Linux and macOS, it is also the id of the child's process group, so `pgrep -g <pid>` lists the processes that end with the instance. |

## metrics()

`metrics()` resolves with `{ devices, outside }`. `devices` has one entry per device whose installed instance answered, bottom slot first. Each entry has the device name, the `firmware` hash of the instance that counted, `since` (when that instance booted), its event-loop delay `loop`, and counters per member:

```js
{
  device: "orders",
  firmware: "7f3a9c…",
  since: 1763260000000,
  loop: { delayMs: 0.4, maxDelayMs: 12.5 }, // see "Hangs and watchdogs"
  provides: { // per provided port and member
    http: { handle: { kind: "rpc", calls: 812, ok: 809, errors: { RACK_TIMEOUT: 3 }, active: 1, timeMs: 931.2 } },
  },
  needs: { // per need and member
    cache: {
      get: { kind: "rpc", calls: 790, ok: 790, errors: {}, pending: 0, queued: 0, timeMs: 18.4 },
      changed: { kind: "event", received: 12 },
    },
  },
}
```

- For the RPC members a device provides, `calls` counts the calls it served, including calls from `rack.call` and the HTTP panel; `active` counts the ones it is still serving. For the RPC members of its needs, `calls` counts the calls it made; `pending` counts the unfinished ones, and `queued` the ones waiting while the provider is swapped.
- `ok` counts successes and `errors` counts failures by error code, `RACK_TIMEOUT` and `RACK_CANCELLED` included. `timeMs` is the total duration of the finished calls, so `timeMs / (ok + errors)` is the mean.
- Each counter keeps the first 100 error codes apart, and [racku's own](errors.md#codes) always, and counts the failures with further ones together, under `other`. So the errors of one kind need one code, as [Data and errors](../guides/devices.md#data-and-errors) says. A code longer than 256 characters counts under its first 255 and `…`.
- An event member a device provides counts `emitted` events and `dropped` ones; one it needs counts `received` events. `dropped` counts an event once for each need of a device above that misses it, since `queueLimit` events wait for that need already. While that device is replaced, or hasn't told yet what it subscribes to, each event of the port counts so. An event that a new instance emits before its `activate` counts once.
- For a `chassis` device, a call or a result that can't cross a process counts as a failure at its caller, with `RACK_INVALID_INPUT` or `RACK_INVALID_OUTPUT`, in the caller's need or in `outside`, and a refused call doesn't count at its provider. A refused result counts as `ok` at its provider, which sent it, and an event that can't cross counts as `emitted` at its provider, and is `received` by no consumer.
- A device's counters live in its Worker, which keeps them from the moment its instance boots, so they restart when a device swaps or resets. A device that does not answer within `hookTimeout` is left out.
- `outside` counts the calls from outside the rack, through `call()`, the way a need counts its calls, by address and member:

  ```js
  {
    ports: { // per <device>.<port> and member
      "greeter.greeter": { greet: { kind: "rpc", calls: 812, ok: 805, errors: { RACK_OVERLOADED: 7 }, pending: 0, queued: 0, timeMs: 1250.7 } },
    },
    unrouted: 0, // calls to an address or member that doesn't exist
  }
  ```

  - It includes the calls that the rack answered itself without reaching a device: refused at `queueLimit`, held past their deadline while the device swapped or reset, or sent to a device that was `faulted` or `resetting`.
  - The HTTP panel's calls are calls between devices, so they count under the panel's needs instead, as [HTTP panel](../guides/http.md) describes.
  - The main thread keeps these counters, so they last across swaps and resets. A port's counters start at its first call, and go away when its device is unplugged; a member's go away when a swap removes the member.
- After `stop()`, `metrics()` resolves with no devices and empty `outside` counters.

## history()

`history(name?)` lists the updates of the rack, or of one device, newest first, as `UpdateRecord`s:

```js
{ seq: 12, time: 1763300000000, device: "orders", mode: "restart", cause: "fallback",
  from: "9c1e…", to: "7f3a…", ok: true, error: { code: "RACK_DEVICE_FAULT", message: "…" } }
```

| Field | What it holds |
|---|---|
| `seq` | The number of the record, which increases by one per record while the rack runs. |
| `time` | When the operation that made the update started, a millisecond timestamp. |
| `device` | The device the update replaced, plugged, or unplugged. |
| `mode` | How: `"hot"`, `"cold"`, `"restart"`, `"plug"`, or `"unplug"`. |
| `cause` | What asked for it: the operation, `"reload"`, `"swap"`, `"restart"`, `"rollback"`, `"plug"`, or `"unplug"`, or a `"fallback"`. A device that `reload()` plugs or unplugs has the cause `"reload"`. |
| `from`, `to` | The firmware hash before the update, and the one it installed or tried to install. |
| `ok` | Whether the update succeeded. |
| `error` | Why it failed, or why the device fell back, in its reported form, as [Errors in reports](#errors-in-reports) describes. |
| `group` | For a group replaced together, the `seq` of the group's first record. |

The history keeps at most `historyLimit` records, an [option of the rack](../guides/racks.md#options-that-tune-the-rack), 256 by default, in memory, and a restart of the rack starts it empty.

## events()

`events(after?)` lists the rack's recent events, oldest first, as `EventRecord`s. They are the events that `subscribe()` delivers, `power`, `swap`, `fault`, and `log`, apart from log entries of level `debug`, so that a device's debugging can't push the other records out. Those entries still go to the logger and to subscribers. A record is the event with two more fields, and a third when it was cut:

```js
{ seq: 214, time: 1763300000000, type: "fault", device: "orders", firmware: "7f3a…",
  error: { code: "RACK_DEVICE_FAULT", message: "orders: instance exited with code 1: …" }, reset: true }
{ seq: 215, time: 1763300000002, type: "log", level: "warn", message: "orders resetting", data: { crashes: 1 } }
```

| Field | What it holds |
|---|---|
| `seq` | The number of the record. The rack numbers its records from 1 each time it starts, one more for each record. |
| `time` | When the rack emitted the event, a millisecond timestamp. A log entry keeps its own `time`. |
| `cut` | `true` for a record that was cut, as below, or whose error was, or for a device's log entry whose data the rack cut, as [The log](#the-log) describes; absent otherwise. |

- A `fault` event's `reset` is `true` when the device comes back by itself: the rack starts it again, or the operation that is replacing it goes on with the new instance. It is `false` when the device stays `faulted`, and for a thread or a process that is stuck.
- With `after`, it lists the records whose `seq` is greater; without it, every record the rack keeps. `after` is a whole number, 0 or more, and another value fails with `RACK_INVALID_INPUT`.
- It answers at once, not with a promise, and still answers after `stop()`.
- The rack keeps the last 1 000 records, in memory: a new one beyond them drops the oldest. A restart of the rack starts the feed empty, from `seq` 1, as it does the history.
- Of what a watch logs, that of `rack dev`, of an executable's `--watch`, or of the hot-plug directories, the feed has the entries of the levels `error` and `warn` once the rack runs, such as `reload failed: <reason>` and `stopped watching <directory>: <reason>`. A reload that fails with the message of its last failure, when none has gone well since, adds no record. The rest, such as `watching <directory> for changes` and `reload: no firmware changed`, goes to the command's output alone.
- A reader that asks for the records after the last `seq` it read, and gets a first record whose `seq` is greater than that `seq` plus 1, knows that the records between them dropped out before it read them.
- A record's error is in its reported form, as [Errors in reports](#errors-in-reports) describes, and the record carries `cut: true` whenever its error does.
- A record holds at most 4 096 characters as JSON. A longer one loses its `data` and its error's `data`, and its message and its error's message are cut to 1 024 characters, the last of them `…`; it then carries `cut: true`, and so does an error that this cut changed. One that is still longer, as when its messages are full of characters that JSON escapes, or its device's name, its error's code, or a swap's `to` runs to thousands of characters, has those texts cut shorter until it fits, and a `to` that isn't a string is cut as its `String()`. So a record can hold less of an error than `subscribe()` and `history()` do: of an error near its own bound, 1 024 characters of the message.
- A record that JSON can't write keeps only its `seq`, `time`, `type`, and device's name, the name cut short when it is long, and carries `cut: true`. Only code that breaks the types makes one, such as code that gives `rollback()` a circular `to`.
- `data` is kept as `--log json` writes it, by the rule of the reports: a `bigint`, boxed or not, as a string ending in `n`, such as `"12345678901234567890n"`, and details that JSON can't hold otherwise, such as circular ones, as their `String()`. The `data` of the rack's own entries that carry an error, such as `<device>: deactivate failed`, holds the error in its reported form, so its code and message stay whatever its data holds.
- A device's `data` is what the device's own thread wrote of the values that it logged, within 4 096 characters, as [The log](#the-log) describes: JSON writes the values themselves, so a `Buffer` is `{ "type": "Buffer", "data": [...] }`, by its own `toJSON`, and an `Error` holds its own fields. A record whose data the rack cut so carries `cut: true`, and no `data`.

The management endpoint serves the same records as the operation `events`, `{ "args": [after?] }`, which `rack ctl events [--after <seq>]` runs.

## Errors in reports

Every error that a report holds, in `status()`, `history()`, `events()`, the events of `subscribe()`, the results of `reload()`, `restart()`, and `rollback()`, and the `faults` of a bench, is in its reported form, of the type `ReportedError`: `{ code, message, data?, cut? }`, which JSON always writes.

- Its `data` is what JSON writes of the error's data, with one rule for what JSON can't hold, which the log and `--log json` share:
  - a `bigint`, boxed or not, is a string of its digits followed by `n`, such as `"12345678901234567890n"`;
  - data that JSON can't write even so, such as cyclic data, is its `String()`, or its `[object <Type>]` tag when `String()` throws;
  - everything else is as JSON writes it: a `Date` its ISO string; a `Map`, a `Set`, a `RegExp`, an `ArrayBuffer`, a `DataView`, and an `Error` `{}`; a typed array an object keyed by index; `NaN` and `Infinity` `null`; `-0` `0`; and a hole of an array `null`.
- It holds at most 4 096 characters as JSON. A longer error loses its `data`, and carries `cut: true`. Should it still not fit, a code longer than 256 characters is cut to 256, and then its message at its end, each ending in `…`, never between the two halves of a character outside the Basic Multilingual Plane.
- The rack stops writing data as soon as it can no longer fit, so data of millions of values, nested thousands deep, a `bigint` of millions of bits, or a typed array of megabytes costs it little, and is cut.
- `cut: true` is the mark of an error that the rack cut. It comes only from the rack: a device can't mark its error as cut.
- Each read gets objects of its own, parsed from what the rack keeps: each call of `status()` and `history()`, each result, each event that each listener gets, and each log entry that the `logger` option gets, its `data` included. A reader that changes what it got changes nothing that the rack keeps, nor what a later read, another listener, or the logger gets.

An error that racku throws to a caller keeps the code, the message, and the data that it came with, a `bigint` included: a failed call, as [Data and errors](../guides/devices.md#data-and-errors) describes, and the rejection of `start()` or of an operation, such as `swap()`. So in process, a failed swap rejects with the device's data, at `data` for a hook's error of the code `RACK_HOOK_FAILED`, and at `data.cause.data` for a file that fails to load, while its record in the history holds `"…n"` for a `bigint`. A device's own error keeps its whole message so, such as a hook's error of the code `RACK_HOOK_FAILED`, and so does a long message of the rack's own, such as a build failure's, which joins every error of the build, in the rejection, while a report holds as much of its start as fits, and a record of `events()` 1 024 characters of it.

The errors that the rack builds around a device's text hold at most 16 384 characters of that text, which ends in `…` where the rack cut it, in the rejection of `start()`, of an operation, and of `bench()`, in what `rack plan` prints, and in the errors of the calls that they fail:

- `RACK_HOOK_FAILED` that wraps a hook's error of another code, `<device>: <hook> failed: <message>`, whose `data.cause.message` keeps the device's whole message;
- the error of a device file that fails to load or boot, `<file>: <message>`, whose `data.cause.message` keeps the whole message too, and the error of one that fails to describe, which keeps no whole copy;
- a crash's error, `<device>: instance exited with code <n>: <text>`, which holds Bun's report of the uncaught error;
- a watchdog's bite, whose message holds the watchdog's name cut so, while its `data.watchdog` and `status()` hold the name whole;
- `<device>: the old instance did not activate again: <message>`, and `did not listen again`, with which the rack ends an old instance after a failed hot swap;
- a refusal of an address that `ctx.serve` asks for, whose message and `data.listener` hold the host name cut so, with the port.

The log line of a failed operation, `<action> of <device> failed: <message>`, holds up to 16 384 characters of the message, so a build failure of tens of errors shows whole in the log as the rack prints it.

## The log

Each entry of the log is a `LogEntry`, `{ time, level, device?, message, data?, cut? }`. `device` names the device that wrote the entry with `ctx.log`; the rack's own entries have none. The `logger` option of `start()` receives every entry but those that a device's instance drops past `logLimit`, as below, and so does each listener of `subscribe()`, each an object of its own, its `data` included, so that one that changes its entry changes no other's, nor the record of `events()`. `rack start` and `rack dev` print the entries as text, or as one line of JSON each with `--log json`. As text, control characters, such as a newline or the escape that starts a terminal's command, are escaped as JSON escapes them, so that each entry stays one line, also when its message holds text that a client chose.

An entry's message holds at most 16 384 characters, whoever wrote it: a device through `ctx.log`, its Worker host, the rack, the management endpoint, or `rack start` and `rack dev`.

- A longer message keeps its start: its first 16 383 characters and `…`, or its first 16 382 and `…` when the 16 383rd is the first half of a pair of surrogates. The device's own thread cuts its message before the rack gets it, and the text log and `--log json` cut each message that they write.
- So the `logger` option, the listeners of `subscribe()`, the bench's `logs`, the text log, and `--log json` get at most 16 384 characters of a message. A message of 16 384 characters, or of 16 383, that ends in `…` was likely cut, though a device can log such a message itself. The length to look at is that of the entry's `message`: a line of the text log escapes control characters, in up to six characters each, and holds the data after the message.
- A cut message adds no `cut`: `cut` marks only data that the rack cut. A record of `events()` holds the first 1 024 characters of such a message, or fewer when JSON escapes them, with `cut: true`, as it holds any message too long for a record.
- The rack's own entries that join a device's text, such as `<action> of <device> failed: <message>`, `<device> crashed: <detail>`, a watchdog's bite, and `<path> left out: <reason>`, hold at most 16 384 characters of that text, which the rack cuts before it joins it, as [Errors in reports](#errors-in-reports) describes. So `rack plan` prints at most 16 384 characters of a reason too.

A device's `data` is written in its own thread, as it calls `ctx.log`, from the values that it gives: what JSON writes of them, by the rule of [Errors in reports](#errors-in-reports), a `bigint` as a string ending in `n`, and data that JSON can't write even so, such as cyclic data, as its `String()`, or its tag when `String()` throws. The `logger` option and each listener get that data as JSON parses it back, and the message as the device gave it, within the bound of a message above; a record of `events()` keeps them within its own bound, as [events()](#events) describes.

- Data that takes more than 4 096 characters as JSON, such as a typed array of megabytes, data of millions of values, or a long text, is cut: the entry carries `cut: true`, and no `data`. The text log writes `(data cut)` in its place. The writing stops as soon as the data can no longer fit, so it costs the device little, and the rack's main thread takes a text of 4 096 characters at most.
- JSON writes the values themselves, not a copy of them. So it calls a value's own `toJSON`, and writes the fields of its own that an `Error`, a `RegExp`, a typed array, a `DataView`, an `ArrayBuffer`, a `SharedArrayBuffer`, or a `Blob` has: a `Buffer` is `{ "type": "Buffer", "data": [...] }`, an instance of a class with a `toJSON` is what that returns, a `RackError` is `{ code, data, name }`, without its message, and an `Error` without fields of its own, such as `new Error("m")`, is `{}`. A device that wants an error's message in its log logs its text, such as `{ error: String(error) }`. A value that can't be cloned is written too: a `URL` as its text, `Headers` as an object of their fields, and an object with a method as its other members. Cyclic data whose `String()` is its own, such as an instance of a class with a `toString`, is written as that text.
- Data that JSON writes as nothing, such as a function, leaves the entry without `data`.
- `ctx.log` doesn't throw, whatever the data does: data whose getter, `toJSON`, or proxy throws is written as its text or its tag, or cut. Work that the writing can't stop, such as a `toJSON` that loops, runs in the device's thread, where the device's event-loop watchdog bites it as it bites any block of the device's event loop, as [Hangs and watchdogs](../guides/faults.md#hangs-and-watchdogs) describes.

In each window of 10 seconds, an instance logs at most `logLimit` entries of each level, 1 000 by default, whose messages and data hold at most 250 characters for each entry of the limit, all together, so that a device that logs in a loop costs the rest of the rack little.

- The device's own thread counts them, and drops the first one beyond, with every later one of the same level until the window ends; the entries of the other levels go on. A window starts with the first entry after the last one has ended.
- Two entries of level `warn` say what the log lacks, as the table below has them.
- The Worker host's entries about the device's code, such as `a request handler failed`, count too, but not those that come once for a link or an instance. `console.log` doesn't pass the rack, so it doesn't count.
- A device that logs a line for each of hundreds of requests a second needs more. Raise the limit with `logLimit`, an [option of the rack](../guides/racks.md#options-that-tune-the-rack), or with `--log-limit` for `rack start`, `rack dev`, and an executable. It holds for every instance in the rack, and none is below 1 000. The cost of a device that logs in a loop grows with the limit, which has no upper bound: with a very large one, such a device can fill the memory of the rack's process.

The Worker host's own entries that carry a device's error, `a request handler failed` and `certificates rejected`, hold `{ url, error }`: the listener's URL, cut to 1 024 characters when it is longer, and the error in its reported form, within the rest of the 4 096 characters. So such an entry keeps the error's code and the start of its message, and the error carries `cut: true` when it was cut.

The rack's entries that a program or an operator may look for:

| Message | Level | When | `data` |
|---|---|---|---|
| `the manifest's options: <options>` | info | At start, before any device boots, when the manifest gives [options that tune the rack](../guides/racks.md#options-that-tune-the-rack): `<options>` lists them, such as `callTimeout 45000, watchdog 30000`. | `manifest`, the options that the manifest gives |
| `the manifest's options: <options>; replaced at the start: <options>` | info | The same, when `start()`, or a flag, gave some of them another value, which holds, such as `watchdog 0`. | `manifest`, and `replaced`, those options with the values that hold |
| `rack <name> started` | info | Every device is online. | |
| `rack <name> stopped` | info | The rack has shut down. | |
| `control listening` | info | The management endpoint listens. | `address` |
| `listening` | info | A listener of a device listens; `device` names the device. | `url` |
| `listener handed over` | info | A hot swap moved a listener to the new instance. | `url` |
| `listener closed` | info | A listener stopped for good. | `url` |
| `certificates replaced` | info | A listener took new certificates. | |
| `certificates rejected` | error | Changed certificates didn't load, at the HTTP panel's second check, or another program would keep the listener from listening again; the old ones stay. | |
| `<url> lost its port while its certificates changed: <reason>` | error | Another program took the port of a listener that stops before it listens with new certificates, as [Other programs and the port](../guides/listeners.md#other-programs-and-the-port) describes. The device crashes. | |
| `the rack can't guard port <port>: <reason>; a hot swap leaves it free for a moment, and any program can take it while nothing of the rack listens` | warn | On Windows, the rack couldn't take the socket that keeps other users' programs off the port of a listener, as [Other programs and the port](../guides/listeners.md#other-programs-and-the-port) describes. It tries again whenever that listener is to listen. | `port` |
| `<device> powered on`, `<device> powered off` | info | A device started, or stopped. When the new instance of a hot swap crashed, the old one's `powered off` can come after the `powered on` of the instance that has started again, also with the same firmware. | `firmware` |
| `<device> swapped` | info | A hot swap installed a new instance of the device. | |
| `<device> crashed: <detail>` | error | A device crashed. | |
| `<device> resetting` | warn | The rack starts a device again after a crash or a watchdog bite, or since its old firmware didn't start after a cold swap, a restart, or a group replacement that failed. | |
| `<device>: the old instance <reason>` | error | In a hot swap, the old instance `did not answer deactivate within <n> ms`, `did not confirm within <n> ms that its listeners stopped`, or `stopped answering in the state handover`, or, after a swap that failed, `did not activate again: <message>` or `did not listen again: <message>`. The rack ends it, as [The swap sequence](../guides/updates.md#the-swap-sequence) describes. A `fault` event says the same. | `firmware` |
| `<device>: the new instance starts without the old one's state` | warn | The old instance hung or crashed before it had given its `snapshot`, and a hot swap, a cold swap, or a group replacement goes on with the new one, whose firmware would have restored it. | |
| `<device> waits for <devices> before it starts again` | warn | A device that is down couldn't start while these devices, which it uses, were down too, so its next start waits for them, as [Crashes](../guides/faults.md#crashes) describes. During a reload, they can also be devices that run, and that are still to get the port that this one is to use. Once for each wait, and again when one of them is added. | |
| `<device> waits for its old instance to end before it starts again` | warn | A device whose new instance crashed right after its hot swap stays down until the old one has ended, as [Crashes](../guides/faults.md#crashes) describes: it couldn't start beside that one, or crashed again, declares `swap: "cold"`, or falls back after an update that changed a contract between devices. | |
| `<device> crashed on probation; falling back to its known-good firmware` | warn | A device crashed, or a watchdog bit, on probation, as [Fallback](../guides/updates.md#fallback) describes. | `from` and `to`, the hashes of its firmware, and `with`, the names of the devices that go back with it, when there are any |
| `the devices moved to where what runs fits` | warn | At the end of the rack's start, of an operation, of a fallback, or of a reset, devices didn't fit their slots, such as a device whose replacement failed, below one that its old firmware uses, so the rack moved them, as [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests) describes. | `moved`, such as `["x: U1 -> U3"]` |
| `no order of slots puts every device above what it needs: <cycle>` | warn | Devices that need each other, such as `d → p → d`, run on after a change of which a step failed, or after a fallback. Once, until that changes. | |
| `the devices end at U<n>, past the rack's <size>U` | warn | More devices run than the rack has slots for, for the same reasons. Once, until that changes. | |
| `<device> fell back without a provider for <device>.<need> (<connector>)` | warn | Nothing provides what the known-good firmware of a device that fell back needs, as [Fallback](../guides/updates.md#fallback) describes. | |
| `<device> runs without a provider for <device>.<need> (<connector>)` | warn | A device that runs has lost the provider of a need, such as one that went back to firmware without the port, and no device that runs provides the connector, also while one that does is still starting. Once, until the need gets a provider, and not after the warning above. | |
| `watching <directory> for changes` | info | `rack dev` watches the base directory, and `rack start` the hot-plug directories, which it names as `the hot-plug directories plugins/`. | |
| `reload failed: <reason>` | error | A reload that a watch started failed as a whole, such as for an edited manifest that throws, or that the rack refuses. The watch goes on. | |
| `cannot watch <directory>: <reason>` | error | A watch couldn't start, such as at the system's limit of watches. The rack runs on, and changes apply at `rack ctl reload`. | |
| `cannot watch <parent> for the removal of <directory>: <reason>` | warn | The base directory's parent can't be watched. The watch of the base directory goes on, but on macOS it doesn't notice that the directory itself is removed. | |
| `stopped watching <directory>: <reason>` | error | The base directory was removed, or its watch failed. The rack runs on, and no change applies by itself any more. | |
| `hot-plug directory <directory>/ holds <n> device files` | info | At start, for each hot-plug directory: `holds 1 device file` for one, and `doesn't exist` for a directory that doesn't. | |
| `hot-plug directory <directory>/ leads out of the base directory, to <place>, where no watch sees a change: its changes apply at the next reload, such as rack ctl reload` | warn | A scan of the hot-plug directories, at start or at a reload, finds the directory's real path outside the base directory, where the scan before didn't find it. | `dir` and `place` |
| `<path> left out: <reason>` | warn | A hot-plug file can't run; at start, and at a reload when the file changed or its reason, cut to 16 384 characters as the rack keeps it, changed. | `code` |
| `standard input closed` | info | With `--stop-on-stdin-close`, the rack's standard input closed, and the rack shuts down. | |
| `firmware that nothing needs deleted` | info | At the start of a rack that holds its base directory's management endpoint, it deleted firmware that earlier runs or `rack plan` left. | `files`, how many |
| `the management endpoint couldn't write the result of <operation>: <reason>` | error | The endpoint answered an operation that ran with `{ "ok": true, "value": null, "cut": true }`, since JSON couldn't write its result, which only a defect of racku causes. | |
| `the management endpoint couldn't write the error of <operation>: <reason>` | error | The endpoint answered a failed operation with its error's code and message alone, and `cut: true`, which only a defect of racku causes. | |
| `the management endpoint failed to answer: <reason>; an operation may have run, and rack ctl history shows its outcome` | error | An exception left the endpoint's handler, which only a defect of racku causes, and the endpoint answered HTTP 500 with this message, as the JSON of a `RACK_INVALID_OUTPUT` error. | |
| `dropped event <port>.<event> from an instance that is not installed` | warn | A new instance of the device emitted an event before its `activate`, such as in `powerOn` during a swap, or an old one emitted it in its `powerOff` once it had handed its state over in a hot swap. No device hears it, as [What a hot swap hands over](../guides/updates.md#what-a-hot-swap-hands-over) describes. Once for each such event. `device` names the device. | |
| `dropped <n> events not taken within drainTimeout` | warn | The device was replaced, unplugged, or stopped with the rack, and once it had powered off, so many events still waited there that it hadn't taken within `drainTimeout`, as [What a hot swap hands over](../guides/updates.md#what-a-hot-swap-hands-over) describes. Those of an event that it had no handler for any more don't count. An instance whose `deactivate` or `powerOff` takes longer than `hookTimeout` ends without this entry, and the log has that hook's failure. `device` names the device. | `events`, how many |
| `dropping <level> entries for <n> s: the device logs more than the rack takes` | warn | An instance logged more entries of a level than it may in a window of 10 seconds. It drops the first one beyond, and every later one of that level, until the window ends, in the seconds named. `device` names the device. | `level` |
| `dropped <n> <level> entries` | warn | The window has ended, or the instance has powered off, and it dropped so many entries of the level in that window. An instance that ends without powering off, such as one that crashes, or the new one of a failed swap, doesn't log it. `device` names the device. | `level`, and `entries`, how many |
| `dropped a message that the device posted on its Worker's channel` | warn | Device code, or a library through `parentPort`, posted on its Worker's own channel, which racku uses for nothing else: the main thread drops every message there. Once per instance: later ones are dropped without a warning. `device` names the device, or the path of its device file while the rack loads that file without a name: for a device whose slot names none, until its boot answers, and for a file that the rack loads only to read what the device declares, as before a swap or while it plans a scanned rack. For a `chassis` device, its host drops them in the device's process, and the warning carries `relay: "host"`. | `relay`, for a `chassis` device |
| `dropped a message on the device's control port that its Worker host doesn't send` | warn | A message on the port between the rack's main thread and the device's Worker host isn't one that the host sends, such as a log entry whose message has more than 16 384 characters, or whose `data` isn't JSON text of at most 4 096 characters of whose value JSON writes no more: a defect of racku's host, or code of the device that took the port by replacing built-ins of its Worker, sent it. Once per instance, apart from the warning of the Worker's own channel. `device` names the device, or the path of its device file while the rack loads that file without a name, as for the warning above. For a `chassis` device, the bridge drops a control message from the device's process that a Worker host doesn't send, such as one of the bridge's own notices, with `relay: "bridge"`, and the host drops a message of the device's Worker host that can't cross a process and has no refusal, such as a log entry whose message has more than 16 384 characters, with `relay: "host"`; each once per instance, apart from the main thread's warning. | `relay`, for a `chassis` device |
| `dropped a malformed message that the device sent on its data channel` | warn | A message from the device's thread on the channel of its calls from outside the rack isn't one that its Worker host sends, so the main thread dropped it. Once per instance: later ones are dropped without a warning. `device` names the device. For a `chassis` device, its host passes such a message on unread to the main thread, but drops one that holds a value that can't cross a process and whose fields that the host reads to refuse it aren't those of a message of the Worker host, such as a result whose id isn't an id beside a `SharedArrayBuffer`, with `relay: "host"`, once per instance, apart from the main thread's warning. | `relay`, for a `chassis` device's host |
| `dropped a malformed message from <device>` | warn | A message on a link from the named device isn't one that its Worker host sends, so the device that received it dropped it, and serves on. The named device may have sent nothing: code of the receiving device that took its end of the link, by replacing built-ins of its Worker, can dispatch a message event there, which its host takes as the other end's. Once per link: each new link warns again, such as the one that a reset of either device makes. `device` names the device that received the message. For a `chassis` device, its bridge passes such a message on unread to the device's Worker host, which warns as a `sled` device's does, but drops one that holds a value that can't cross a process and whose fields that the bridge reads to refuse it aren't those of a message of the Worker host, such as a call whose id isn't an id beside a `SharedArrayBuffer`, with `relay: "bridge"`, once per link, apart from the receiver's warning. | `from`, the device at the link's other end; `relay`, for a `chassis` device's bridge |
| `dropped a malformed message that the device sent to <device>` | warn | A `chassis` device's host dropped a message that the device's thread sent on a link to the named device, which holds a value that can't cross a process and whose fields that the host reads to refuse it aren't those of a message of the Worker host, such as a call whose id isn't an id beside a `SharedArrayBuffer`: code of the device that took its end of the link, by replacing built-ins of its Worker, sent it, and no receiver saw it. Once per link. `device` names the `chassis` device. | `to`, the device at the link's other end, and `relay`, `host` |
| `dropped a malformed message that the rack sent on the device's data channel` | error | A message on the device's channel of calls from outside the rack failed the check of its Worker host, so the host dropped it, and the device serves on. Only the rack's main thread posts there, so a defect of racku's sent it, or code of the device that took the channel, by replacing built-ins of its Worker, dispatched it as a message event, which the host takes as the main thread's. Once per instance. `device` names the device. For a `chassis` device, its bridge passes such a message on unread to the device's Worker host, but drops one that holds a value that can't cross a process and whose fields that the bridge reads to refuse it aren't those of a message of the rack, with `relay: "bridge"`, once per instance, apart from the Worker host's error. | `relay`, for a `chassis` device's bridge |
| `dropped a malformed message that the rack sent on the device's control port` | error | A `chassis` device's bridge dropped a message of the rack's main thread on the device's control port that it can't act on, such as one that isn't a request of the rack, which only a defect of racku's sends, and the device serves on. Once per instance. `device` names the device. | `relay`, `bridge` |
| `dropped event <event> from <device>: it can't cross a process` | warn | A `chassis` device's bridge dropped an event of the named device, at a link's other end, that can't cross a process, such as one that holds a `SharedArrayBuffer`, and reported it to the provider as taken, so that it doesn't count against the provider's `queueLimit`. Once per link. `device` names the `chassis` device. The event's name is cut to 1 024 characters, the last of them `…`, in the message and in `event`. | `event`, and `from`, the device at the link's other end |
| `dropped event <event> to <device>: it can't cross a process` | warn | The same at a `chassis` device's host, for an event of the device to the named device, at a link's other end. | `event`, and `to`, the device at the link's other end |
| `process <pid> started` | info | A `chassis` device's instance started its child, which runs the device. `device` names the device, or the path of its device file until its boot answers. A child that the rack starts only to read what a firmware declares, as before a swap, gets the entry at `debug`, which `events()` leaves out. | `pid` |
| `process <pid> <end>; its process group was killed` | info | On Linux and macOS, a `chassis` device's child exited, and the rack killed what was left of its process group: `<end>` is `ended by <signal>`, or `exited with code <n>`, whatever caused the end, such as `ended by SIGKILL` for an instance that the rack ended. At `debug` for a child that only read what a firmware declares. | `pid`, and `signal` or `code` |
| `process <pid> <end>; its job object ends the rest` | info | The same on Windows, where the job object that the child made for itself ends the processes that its device started, and `code` holds the whole exit code that `<end>` names. | `pid`, and `signal` or `code` |
| `process <pid>: its job object couldn't be made, so the processes that its device starts through other programs, and those started detached, can outlive the instance: <reason>` | warn | On Windows, a `chassis` device's child couldn't make the job object that holds every process that its device starts, such as where `bun:ffi` can't load `kernel32.dll`, or under a job object of a sandbox that doesn't let it: `<reason>` is `dlopen failed: <error>`, or `<call> failed with error <n>`, with the number that `GetLastError` gave. The child runs the device all the same: the processes that a Bun process starts without `detached` still end with the child, through Bun's own job objects, and the others can outlive it, as [Chassis devices](limits.md#chassis-devices) says. Once for each child, before its boot answers, so `device` names the device, or the path of its device file until its boot answers. | `pid`, `call`, and `error` |
| `process <pid>: its whole exit code wasn't read, so its code is Bun's, <code>, which may be its low byte: <reason>` | warn | On Windows, a `chassis` device's child exited with a code that the rack couldn't take whole from Windows, which it reads as the child exits, since Bun 1.4.4 and 1.4.5 give an exit code's low byte only: `<reason>` is `<call> failed with error <n>`, or `dlopen failed: <error>`, when a call failed; `a process with its id still runs`, when Bun reported an exit that hasn't happened, or Windows has given the id to another process since; or `Windows gave <code>, which doesn't agree with it`, when the code that Windows gives is neither Bun's, as an unsigned 32-bit value, nor has Bun's for its low byte. The crash's detail, and the entry of the child's exit, which follows, name Bun's code. `device` names the device, or the path of its device file until its boot answers. | `pid`, `code`, which is Bun's, and `call` and `error`, `running`, or `whole`, the code that Windows gave |
| `process <pid>: its bridge ended before it reported the process's exit, so the rack killed the process's group, and waits for the group to end` | warn | On Linux and macOS, the bridge of a `chassis` device's instance, the Worker of the rack's process that starts and ends the instance's child, ended before it reported the child's exit, which only a defect of racku's causes, or in a rack that a `bun test` process starts, a failure of the bridge itself, as the paragraph after the crash details below says. The rack killed the child's process group in the bridge's place, and the instance's end waits until no process of the group runs: within `hookTimeout`, after which the instance is stuck, as `status()` shows. The child stays a zombie, holding its id, until the rack's process ends, since no thread of the rack reaps it any more. `device` names the device, or the path of its device file until its boot answers. | `pid` |
| `process <pid>: its bridge ended after it killed the process's group, before the group ended; the rack waits for the group to end` | warn | The same, for a bridge that ended after it reported the child's exit, which it reports once it killed the child's group, and before it reported that no process of the group runs: the rack kills nothing, and the instance's end waits for the group as above. | `pid` |
| `process <pid>: its bridge ended before it reported the process's exit; the process's host ends itself, and the job objects end the rest` | warn | The same on Windows, where the rack ends nothing and waits for nothing: the child's host ends its own process as its channel closes, which happens as the bridge ends, and the job objects end the processes that the device started. A bridge that ended after it reported the child's exit gets no warning there. | `pid` |
| `process <pid>: its bridge ended too soon, and the rack ends nothing and waits for nothing, since the id may name its own process or process group` | warn | On Linux and macOS, in place of the first two, for an id that is 1, the rack's own, or its process group's, or while the rack can't read its process group: only a defect of racku's reports such an id, and the rack acts on none. | `pid` |
| `chassis path <path> covers no device file that the rack found, so the devices meant for it run sled` | warn | A chassis path of a scanned rack covers no device file that the scan found, of its `devices` or its hot-plug directories, as a mistyped path doesn't, and is no hot-plug directory, lies in none, and holds none, whose files can come later: at the rack's start, and at a reload for a path that covered a file at the scan before, or that the manifest didn't have. | `path` |
| `the rack runs as process 1, so the processes of chassis devices that it ends stay zombies until it ends; run it under an init, such as docker run --init` | warn | Once for each start of a rack that runs as process 1, at its first `chassis` child. | |

A dropped message counts against no device, and nothing acts on it: a call whose result was dropped fails at its timeout, with `RACK_TIMEOUT`.

A `chassis` device's crash names its cause as its `<detail>`, in the log, in the slot's `error`, and in the events of `events()`, after `<device> crashed: ` and `<device>: instance `:

- `exited with code <n>: <error>`, when the device's Worker ends in its process, with its uncaught error, as for a `sled` device;
- `process <pid> ended by <signal>`, or `process <pid> exited with code <n>`, when the device's process ended by itself, such as by `abort()` in native code, followed by ` before its first message` when it ended before it said that it runs. Windows ends a process with an exit code, and no signal: 134 after `abort()`. A code above 255 is written in hexadecimal, such as `0xC0000005` for an access violation. Bun, up to 1.5.0, gives a Windows exit code's low byte only, 5 for that one, so the rack reads the whole code from Windows as the process exits; when it can't, the detail names Bun's code, after the warning of the table above;
- `process failed to start: <error>`, `process <pid> sent a wrong first message`, `process <pid> is of build <build>, not the rack's <build>`, `process <pid> failed: its host sent a malformed message`, and `bridge failed: <error>`, for a cause of the rack's own, which ends the process. A process of another build than the rack's comes of a Bun or a racku replaced under the running rack. The bridge, the Worker of the rack's process that starts and ends the process, fails on a message of the process that it can't take, such as a frame that code in the process wrote to its channel;
- `bridge exited with code <n>`, when the bridge ended before it named a cause, which only a defect of racku's causes, or in a rack that a `bun test` process starts, a failure of the bridge itself, as the next paragraph says, followed by `: <error>` with its uncaught error when it had one. The rack then ends the process, as the entries above of a bridge that ended too soon say.

In a rack that a `bun test` process starts, the test runner of Bun, up to 1.5.0, calls no `process.on("uncaughtException")` or `process.on("unhandledRejection")` of a Worker of the rack's process, neither a bridge's nor one that a `sled` device's own code registers. So there a `sled` device whose own code takes its errors with such a listener crashes on them, where outside `bun test`, such as under `rack start`, it serves on; and a failure of a bridge itself, such as on a frame that code in the device's process wrote to its channel, gives `bridge exited with code <n>: <error>`, where outside `bun test` it gives `bridge failed: <error>`. In a `bun test` process and outside it alike, a crash by an uncaught exception names code 1, as in Bun's default mode one by a rejection that nothing handles does, and one by `process.exit(n)` names `n`.

A system that holds a crash's exit back while it reads a dump, as GitHub's Ubuntu runners do, can make the device's event-loop watchdog bite first, whose detail names the watchdog instead, and a load or a hook that such a crash ends fails at its timeout.

The other entries are messages for people, and their wording may change.
