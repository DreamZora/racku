# Limits

Every queue, backlog, retry, record, and wait in racku has a fixed bound, and every timeout a defined outcome. This page lists them, with their defaults and what happens beyond them; the guides that it links to explain each. An option of the rack, such as `callTimeout`, stands in the manifest's `options`, or goes to `start()`, as [Options that tune the rack](../guides/racks.md#options-that-tune-the-rack) describes.

## Timeouts

| Timeout | Default | Beyond it |
|---|---|---|
| `callTimeout`, an option of the rack | 30 000 ms | A call that sets no `timeout` fails with `RACK_TIMEOUT`, and is cancelled at its provider. A call whose input streams times out from the end of that stream. |
| `streamTimeout`, a call option | the call's timeout | A stream that moves nothing for so long fails at both ends with `RACK_TIMEOUT`. |
| `hookTimeout`, an option of the rack | 30 000 ms | Boot, a lifecycle hook, or a `metrics()` request that takes longer fails. When it's the `deactivate` of the old instance of a hot swap, the rack ends that one, and [the swap goes on](../guides/updates.md#the-swap-sequence). A stopping instance gets no further hooks, and a thread that hasn't stopped within it of its termination is stuck. One above 60 s outlasts the waits of [`rack ctl`](#rack-ctl) and of [the dashboard](#the-dashboard) for a read. A short one bounds the `stopTimeout` of an agent host, as [An agent device](../guides/ai.md#an-agent-device) says. |
| `drainTimeout`, an option of the rack | 10 000 ms | Calls still running, or waiting, on a retired instance fail with `RACK_LINK_DOWN`, and the events that it hasn't taken are lost, which the log says with their number once it has powered off. |
| `probation`, an option of the rack | 60 000 ms | A new instance that crashes or hangs within it falls back to known-good firmware. With 0, none does: a crash resets the new firmware, until the crash limit, as [Fallback](../guides/updates.md#fallback) says. |
| `watchdog`, an option of the rack | 10 000 ms, at least 1 000 | A device whose event loop stays blocked for so long, other than in a hook, is reset, or goes on with its new instance when a change is replacing it; 0 turns off every watchdog. |
| `scope.watchdog(ms)` | at least 1 000 ms | A work loop that doesn't call `feed()` for so long gets its device reset. A watchdog bites between 1 and 1.25 times its timeout after its last feed. One that the instance arms after 100 others in the same second can bite later, as [Supervision and history](#supervision-and-history) says. |
| `idleTimeout` of a listener | 10 s, from 1 to 255 | The connection closes. Bun applies it in steps of 4 s. |

Every timeout of the table but `idleTimeout`, which Bun applies in seconds from 1 to 255, has no maximum, and the rack waits its whole value, also one longer than 2 147 483 647 ms, about 24.8 days, which Bun's own timers run after 1 ms. So do the delays of `scope.every()` and `scope.after()`, such as a task every 30 days.

[Faults and overload](../guides/faults.md) and [Updates](../guides/updates.md) describe what the rack does at each of them.

## Queues and backlogs

| Bound | Default | Beyond it |
|---|---|---|
| `queueLimit`, an option of the rack: calls a need has unfinished, with those it gave up until the provider has taken them; calls from outside the rack per device, counted the same way; events waiting for one subscriber, also while it's replaced; and those waiting in a new instance until it's in service | 10 000 | A call fails at once with `RACK_OVERLOADED`, which the HTTP panel answers with 503. A subscriber misses the next events, which its provider counts as `dropped`. |
| Calls, results, events, and pieces of streams that a device handles in a row | 10 ms, or one that takes longer; not configurable | The rest waits, in order, until the device's event loop has turned. So its timers, its sockets, and the rack's requests get their turn, however many calls wait. |
| Requests that wait for a listener's instance | `queueLimit` per listener | They get 503. |
| Unfinished calls of one WebSocket at the HTTP panel | 16 | The panel stops reading the socket, so the client sees backpressure. |

See [Overload](../guides/faults.md#overload).

## Streams

| Bound | Value | Beyond it |
|---|---|---|
| Bytes of a stream in flight | 256 KiB | The sender reads its source no faster than the reader takes chunks. |
| A piece of a stream | 1 MiB | A larger chunk arrives as several pieces. |
| Streams of a need | bounded by its unfinished calls, at most `queueLimit`, each with up to 256 KiB, or one piece of up to 1 MiB, in flight | About 2.4 GiB per need and direction with the defaults, and up to 9.8 GiB in pieces of 1 MiB. |

See [Streams](../guides/data.md#streams).

## Listeners

| Bound | Default | Beyond it |
|---|---|---|
| Listeners of an instance | 16 | `ctx.serve()` fails, and the device's `powerOn` with it, with `RACK_HOOK_FAILED`. |
| `maxRequestBodySize` | 1 MiB | Bun answers 413. |
| `websocket.maxPayloadLength` | 1 MiB | The WebSocket closes with 1009. |
| `websocket.maxBuffered`, bytes unsent to a WebSocket | 1 MiB | The WebSocket closes with 1013. |
| Servers of a listener after `setTls()` | 2 | A further `setTls()` closes the WebSockets opened before the previous one, with 1012. |
| The wait of an instance that retires for requests on connections that it took and that have sent none yet | 1 s after its listeners stopped, within `drainTimeout`, and no longer once the device's next start [waits for the instance to end](../guides/faults.md#crashes); not configurable | The connections close with the instance. |
| The wait for the new instance of a hot swap that failed after its listeners started, to answer the requests that it holds with 503 | 1 s, or `hookTimeout` when that is shorter; not configurable | The rack ends the instance, whose connections close. |
| The wait for the thread of an instance with listeners to end itself, once the rack ends the instance | 100 ms, or half of `hookTimeout` when that is shorter; not configurable | The rack terminates the thread, such as one that hangs in JavaScript. A request without a body that the thread is taking at that very moment can get an empty `204 No Content` of Bun's instead of a closed connection. |

See [Listeners](../guides/listeners.md).

## The HTTP panel

| Field or bound | Default | Beyond it |
|---|---|---|
| `maxBodySize` | 1 MiB | 413. |
| `streamThreshold`: the largest request body that goes to the device whole, with a declared length or chunked | 256 KiB | The body streams. |
| `idleTimeout` | 10 s, from 1 to 255 | An idle connection closes; a body sent whole that hasn't arrived fails with 408, as does a chunked body that neither ends nor passes `streamThreshold`. |
| The average rate of a body that streams, over the time that the panel waits for the client, once its first `idleTimeout` has passed | at least 1 KiB/s; not configurable | 408, and the call is cancelled. |
| `certificateCheck`: how often the panel reads its certificate files | 60 s, from 1 to 3 600 | |
| `webSocket.maxMessageSize` | 1 MiB | The WebSocket closes with 1009. |
| `webSocket.maxConnections`, WebSockets open or being upgraded | 10 000 | Upgrades get 503. |
| Bytes unsent to a WebSocket client | 1 MiB | The client is closed with 1013. |
| The panel's check of its sockets | every 30 s | |
| A panel instance that makes no call to a device | 90 s | At its next call, the device runs its `close` handler for that panel's sockets, with 1006. |
| `httpHandler`'s `streamThreshold`: the largest response body that goes back whole | 16 MiB | The body streams. |
| A response body in memory of 1 MiB or more | goes in pieces of 256 KiB, without `Content-Length`, each taken by the client within `idleTimeout` | The response ends abruptly, and the body goes. |
| Upgrades that `httpHandler` accepted and whose sockets haven't opened | 10 000, each for 10 s | The oldest is forgotten; its socket opens without its `data`. |
| Warnings of the panel for requests, or for response bodies, that fail with one code at one route target, or for slow clients | 1 a minute | The next one says how many came since. |

See [The HTTP panel](../guides/http.md).

## Slots

| Bound | Value | Beyond it |
|---|---|---|
| Slots of a rack | the manifest's `size`, 42 by default | A start, a `plug()`, or an edited manifest whose devices need more is refused, and hot-plug devices without room are left out. A change of which a step failed, or a fallback, can leave more devices than fit: they run past the rack's size, with a warning, until a later change ends that, and hot-plug devices have the slots up to where they end. |
| Devices that need each other, directly or through others | none | A plan in which devices do fails, at the start and at a reload. A change of which a step failed, or a fallback, can leave such devices: they all serve, with a warning that names them, and at `stop()` one of them powers off after the device that it uses. |

See [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests).

## Supervision and history

| Bound | Value | Beyond it |
|---|---|---|
| Crashes, watchdog bites included | more than 3 within 60 s, or within four times the longest timeout of the device's watchdogs that the rack knows, when that is longer than 15 s | The slot is `faulted` until a swap succeeds. A crash, or a start that fails, doesn't count when a device that this one uses has been down since the failure before, as [Crashes](../guides/faults.md#crashes) describes. |
| The wait before the next start of a device that couldn't start, for the devices that it uses and that are down, and for a reload that is still to change it, or to bring a port that it uses | `hookTimeout` | It tries again, and waits anew when that fails. |
| The wait of a device whose new instance crashed right after its hot swap, for the end of the old one, where it [doesn't start beside that one](../guides/faults.md#crashes) | `drainTimeout`, and `hookTimeout` each for the old one's `powerOff` and for the end of its thread | A thread that hasn't ended by then is stuck, and leaves the device `faulted`. |
| The wait of a hot swap for the thread of an old instance that [hung or crashed](../guides/updates.md#the-swap-sequence), before the new instance activates | `hookTimeout` | The thread is stuck, and the swap goes on beside it, or fails with `RACK_SWAP_REJECTED` and leaves the device `faulted`, as [Stuck threads](../guides/faults.md#stuck-threads) says. |
| The wait of a hot swap for a sign of life of an old instance whose calls outlasted `drainTimeout`, or whose `snapshot` outlasted `hookTimeout` | `hookTimeout`, or until its event-loop watchdog bites it | The rack ends it, and the swap goes on with the new instance. One that answers serves on with its state, and the swap fails. |
| Armed watchdogs of a device | 16 | `scope.watchdog()` throws a `RangeError`. |
| Watchdogs that an instance arms in a second and of which the rack hears at once | 100 | The rack hears of a later one as the second ends, if it is still armed. So that one appears in `status()`, and bites, up to 1 s later, and counts only then for the window of the crash limit. While the device blocks its event loop, the rack may not hear of it, so only the watchdogs that it knows already are sure to bite. A second starts with the first watchdog that the instance arms after the last one has ended, or with those that waited for that end, which count in its 100. |
| Fallbacks per update, a start in an executable included | 1 | |
| Tries of a change of configuration that an edited manifest makes | One at each reload that compares the devices with the manifest, each reload of a scanned rack and each reload of a placed rack that brings a manifest, and one at each swap, restart, and rollback of the device | A change that fails leaves the device serving with the configuration that it runs, `degraded`, and the operation reports the failure. |
| Error codes that each counter of `metrics()` keeps apart | The first 100, and racku's own always, each of at most 256 characters | The failures with further codes count together, under `other`. |
| `historyLimit`, an option of the rack: update records | 256 | The oldest records go. A record whose error is at its bound takes up to about 16 KiB of memory, so the history takes about 4 MiB at most by default, and about 16 KiB more for each record of a larger `historyLimit`. |
| An error in a report, as JSON: in `status()`, `history()`, `events()`, an event, or a result | 4 096 characters | It loses its data, then a code longer than 256 characters is cut to 256, and then the end of its message, and it carries `cut: true`. |
| Records of the feed of recent events, which `events()` reads | 1 000 | The oldest records go. A reader sees how many by the gap in `seq`. |
| One record of the feed, as JSON | 4 096 characters | The record loses its details, its messages are cut to 1 024 characters, and it carries `cut: true`. |
| A device's log data, as JSON, which its own thread writes as it calls `ctx.log` | 4 096 characters | The entry carries `cut: true` without its data, in the logger's entry, the event of `subscribe()`, the record of `events()`, and `--log json`, and the text log writes `(data cut)`. |
| `logLimit`, an option of the rack, and `--log-limit`: entries of one level that an instance logs in a window of 10 s, through `ctx.log` or as its Worker host's about its code, such as a request handler that failed | 1 000, also the least that it takes. Their messages and data, as JSON, hold at most 250 characters for each entry of the limit, all together, so 250 000 by default | The level's further entries are dropped until the window ends, and the log says so, and how many, as [The log](reports.md#the-log) describes. A window starts with the first entry after the last one has ended. |
| A log entry's message, whoever writes it: a device through `ctx.log`, its Worker host, the rack, the management endpoint, or `rack start` and `rack dev` | 16 384 characters | The message keeps its first 16 383 characters and `…`, or its first 16 382 and `…` when the 16 383rd is the first half of a pair of surrogates, in the logger's entry, the event of `subscribe()`, the bench's `logs`, the text log, and `--log json`; a cut message adds no `cut`. A device's thread cuts its message before the rack gets it, and the rack drops a log entry that holds a longer one, which only code that took the device's control port posts, with the control port's warning. |
| A device's text that the rack joins into a message or an error of its own: an error's message, a crash's report, a hot-plug file's reason, a watchdog's name, and a host name that `ctx.serve` asks for | 16 384 characters | The rack cuts it so before it joins it, so its lines, the errors that it builds around it, and their rejections hold at most 16 384 characters of it, the last `…`. A wrap of a hook's error of another code and the error of a file that fails to load or boot keep the device's whole message at `data.cause.message`, a watchdog's bite keeps the whole name at `data.watchdog`, and a device's own error that the rack passes on keeps its whole message. |
| Firmware bundles under `.rack/firmware/`, with every file that their builds wrote | those that an instance, a known-good firmware, or a kept record needs | The rack deletes the others. A rack that holds its base directory's management endpoint, as under `rack start`, also deletes at its start those that earlier runs and `rack plan` left. |
| Imports of a firmware bundle that Bun reports missing while it is on disk | 4 attempts, 10 ms apart | The error of the last one. |
| Builds of firmware whose relative imports Bun reports missing while their files are on disk | 4 attempts, 10 ms apart | The error of the last one. |
| Symbolic links that the imports of a device file go through, such as one to a directory of shared code | A build can follow one as the first build that went through it did, since Bun keeps where such a link led for the life of its process | After such a link changes, start the rack again. The links on the way to the device file itself are followed anew at each build. |
| Macros in a device file's imports | none | The build fails, with Bun's "Macros are disabled". |
| Memory of a device | none of its own: a `sled` device's Worker shares the rack's process, and Bun, up to 1.5.0, doesn't apply a Worker's `resourceLimits`; a `chassis` device's process gets no limit of racku's | A device that exhausts the machine's memory can end the rack's process, which its service manager then starts again. |

See [Faults and overload](../guides/faults.md), [Updates](../guides/updates.md#history), and [events()](reports.md#events).

## Chassis devices

A `chassis` device runs each of its instances in a child process of its own, which a Worker of the rack's process starts and ends, as `slot(source, { form: "chassis" })` declares.

| Bound | Value | Beyond it |
|---|---|---|
| Child processes of a `chassis` device | One for each instance, and one for each inspection of a firmware, as before a swap, which ends before the swap starts its new instance: at most two at once, while a replacement runs, besides those that are stuck | |
| Child processes that a scanned rack starts to read what its `chassis` files declare | One for each reading: at its start, of each file that `devices` or a hot-plug directory gives, and at a reload, of each firmware that the rack hasn't read before | The manifest bounds them, and the rack adds no bound of its own. A start that fails, fails once every reading of a `chassis` file has ended, so that none of their children outlives it. |
| The start of a child, its first message included | `hookTimeout`, as for the boot or the inspection that starts it | The start fails as a boot or an inspection that times out: with `RACK_MANIFEST` at the rack's start, and with `RACK_SWAP_REJECTED` at a change of the running rack, such as a swap, a restart, or a plug. |
| Tries of a change of form, which replaces a device whose form an edited manifest, or a scanned rack's chassis paths, change | One at each reload that compares the devices with the manifest, each reload of a scanned rack and each reload of a placed rack that brings a manifest, each other reload that finds the device's file changed, each swap and restart of the device, each contract change of its provider that takes it along, and, for a change to `chassis`, each rollback. A reload of the hot-plug devices alone, which the watch of `rack start` runs, keeps each fixed device in its form, as it keeps its firmware | A change that fails, such as one whose new instance can't start in the new form, leaves the device serving in its form, with its firmware, `degraded`, as any replacement that fails does, and the operation reports the failure. A reset after a crash starts the device in that form too, which `status()` gives. To keep it, give the device that form in the manifest again. |
| What the rack keeps of the forms that the manifest and plugs gave, by which code that they put in a child process stays in one, as [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests) describes | For each device that is in a slot or that the history names, the form of each of its firmwares that the rack still holds; and for all devices together, the files that were given a child process or ran in one, by the last 2 000 of their paths and real paths. The rack keeps them in memory, as it does the history | The rack forgets the others, and all of them as it stops. A swap to a file that it forgot starts code that the device never ran in the form that the device has. |
| The build of a child, which its first message names, and which must be the rack's: under `bun`, racku's version, the version of the protocol between the rack and the child, and Bun's revision; in an executable, an id that `rack compile` writes into it, after racku's version and the protocol's, which each compile gives anew | Checked at each child's start | The child's start fails, naming both builds. So after Bun or racku is replaced under a running rack, or the file of a running rack's executable, as by an installer, every new `chassis` instance fails its start until the rack's process restarts: a swap, a restart, or a reset after a crash fails, and the resets leave the slot `faulted` at the crash limit, while the instances that run, and `sled` devices, serve on. |
| The counters of an instance, which the watchdogs and `status()` read | Sent by its child every 100 ms | They lag by up to 100 ms, and by the time that the messages ahead of them take to cross; a watchdog's timeout, of 1 000 ms at least, covers that while the device idles. |
| The end of a child and of the processes of its group, after the rack ends its instance | `hookTimeout` | The instance is stuck: `status()` lists it with the child's `pid`, and no other instance of the device starts until they end. |
| The end of the bridge, the Worker of the rack's process that starts and ends the child, after the rack ends its instance | `hookTimeout`, the same wait | The instance is stuck, as above, while the bridge runs, whether its child ended or not: the rack ends nothing of the instance's while its bridge's Worker runs. |
| Zombies of bridges that end too soon, on Linux and macOS | One for each bridge that ends before it saw its child's exit, which only a defect of racku's causes, or in a rack that a `bun test` process starts, a failure of the bridge itself, on the releases of Bun that [The log](reports.md#the-log) names, until the rack's process ends | The rack kills the child's process group in the bridge's place, and waits for it within the instance's end, as [The log](reports.md#the-log) says. |
| A child whose bridge ends too soon, on Windows | Ends by its own host as its channel closes, which happens as the bridge ends; the rack ends nothing and waits for nothing | A child whose host can't run then, such as one that a debugger holds, runs on beside the device's next instance until it runs again, or the rack's process ends and its job object ends it. |
| Processes that a `chassis` device starts | On Linux and macOS, those started without `detached`, and the processes that they start, are in its child's process group, and end with the instance, whose end waits for them. On Windows, every process that the device starts, whatever program starts it, those started `detached` included, and the processes that they start, are in a job object that its child makes for itself before the device loads, and end a moment after the child, however it ends, which the rack doesn't wait for | On Linux and macOS, one started `detached`, or that moves itself to a session of its own, as a daemon does, outlives the instance, as every process that a `sled` device starts does: the device ends it, in `deactivate` or through `ctx.signal`. On Windows, a process outlives the instance only when it is created with `CREATE_BREAKAWAY_FROM_JOB`, which no API of Bun's asks for, or when something outside the job starts it, such as a service through WMI, and the device ends it. A device that needs a process to outlive its instance on Windows starts it from a `sled` device, or creates it so. A child that can't make its job object, such as where `bun:ffi` can't load `kernel32.dll`, warns once, as [The log](reports.md#the-log) says, and runs the device: the processes that a Bun process starts without `detached` still end with the child, and the others, such as those that a shell or a launcher starts, and those started `detached`, can outlive it. |
| `chassis` children when the rack's process ends, however it ends, such as by a kill or a second signal | Each ends as its channel closes, with its process group, or on Windows its job object, within milliseconds | On Linux and macOS, a child that can't run then, such as one that is stopped, or that a core-dump handler holds, outlives the rack until it runs again, or something ends it. |
| Zombies of a rack that runs as process 1, or on Linux as a subreaper | One for each process that the end of a `chassis` instance kills, besides its child, until the rack ends | A rack that runs as process 1 warns once, at its first `chassis` child; run it under an init, such as `docker run --init`. |
| The exit of a `chassis` child that crashes in native code, which a system's core-dump handler can hold back, as for 14 to 22 s on GitHub's Ubuntu runners | The crash is noticed at the exit | The device's event-loop watchdog bites first when its timeout passes, and the crash's detail names the bite; a load or a hook that the crash ends fails at its timeout; with watchdogs off, the slot waits for the exit. |
| Values that cross to or from a `chassis` device, in a call, a result, an event, a request of the rack, or a hook's result | What `postMessage` carries, except for values such as a `SharedArrayBuffer` or a view on one, a `Blob`, a `File`, a `WebAssembly.Module`, a shared `WebAssembly.Memory`, and values nested as deep as `postMessage` carries them between two threads | A call fails with `RACK_INVALID_INPUT`, and a result with `RACK_INVALID_OUTPUT`, and their streams are cancelled; the device's configuration fails the rack's start with `RACK_INVALID_CONFIG`, and its replacement at a reload with `RACK_SWAP_REJECTED`; a state fails its swap with `RACK_HOOK_FAILED`, at the `snapshot` that gives it or at the `restore` that would take it; an event doesn't arrive, and its provider takes it as delivered, so that it uses up none of its `queueLimit`; an error crosses with its code and its message, without its `data`. The device and the rack serve on. |
| A string in a message to or from a `chassis` device | Fewer than 268 435 456 characters (2^28), as `length` counts them: a value, a key of an object or a map, an item of an array or a set, or an error's message, stack, or source URL | The outcomes of the row above, at once. An error whose message is longer arrives with its code and with at most 1 024 characters of its message, which end with `… (message cut: too long to cross a process)`, without its `data`; one whose code is longer arrives as `RACK_INVALID_INPUT` or `RACK_INVALID_OUTPUT`, by its direction, or as `RACK_HOOK_FAILED` from a hook. A `ctx.serve()` on a declared port whose `hostname` is longer gets no answer, so its `powerOn` fails at `hookTimeout`, with `RACK_HOOK_FAILED`. |
| The boxed strings of such a message, as `new String()` makes them | Fewer than 65 536 characters (2^16) in all | The outcomes of a value that can't cross, at once. |
| The objects and keys of such a message | Fewer than 4 194 304 (2^22) in all: one for each object, arrays, maps, sets, and typed arrays among them, two for each `ArrayBuffer`, and one for each property of an object, for each index of an array up to its length, holes included, and for each character of a boxed string. The entries of a map and the items of a set count only as the objects among them | The outcomes of a value that can't cross: at once for an array whose length passes the bound, and for an object once the process that sends the message has taken it and listed its keys, unless a wait passes first, as below. |
| Such a message, as Bun writes it to cross | 2 GiB, a bound of Bun's | The outcomes of a value that can't cross. |

The bounds of 2^28 characters, 2^16 characters, and 2^22 objects and keys are this version's. They rest on what Bun's channel between processes carries, and at what cost, on each system and in each release, so a minor or a patch version may lower them. What happens past them stays.

A message near these bounds, or past the one of objects and keys, takes time:

- **It holds up the device's counters.** The process that sends it can work on it for seconds, with up to about 1 GiB of memory, and the process that takes it for seconds more. Meanwhile the device's watchdogs see no feed, though its event loop runs, so a watchdog whose timeout is shorter bites, and the call fails with `RACK_DEVICE_FAULT`. When the call's `timeout` passes first, it fails with `RACK_TIMEOUT`, and a request of the rack fails with `RACK_HOOK_FAILED` when `hookTimeout` does.
- **Objects keyed by ids take the longest.** On a Linux workstation, an object with about 4 million ids as its keys made the default watchdog of the device that sent it bite, and one of ids to short strings left the device that took it without a feed for more than 10 s. An object of 14 million ids made the default watchdog of the device that took it bite before the message was refused.
- **Maps take less.** The same 4 million records crossed as a map in under 2 s with numbers as values, and in about 6 s with short strings. The entries of a map and the items of a set, which the count leaves out, cost the process that sends them tens of bytes each.

[What crosses a process](../guides/data.md#what-crosses-a-process) says what to send instead.

A `chassis` device's process gets the instance's environment without the variables of Bun's options, `BUN_OPTIONS` and those whose names start with `BUN_INSPECT`, and the rack's working directory. It runs without Bun's no-orphans mode, even when the rack's environment turns the mode on. It reads neither the `.env` nor the `bunfig.toml` of the rack's working directory, and gets none of the Bun options of the rack's command line or of `BUN_OPTIONS`, such as `--preload` or `--inspect`, so a debugger attached to the rack doesn't reach it: debug a device as `sled`. The processes that its device starts get none of those variables either, unless the device passes them, where a Bun process that a `sled` device starts gets the rack's.

A `chassis` device's process ignores SIGINT, SIGTERM, and SIGHUP, and on Windows Ctrl+C and Ctrl+Break, which a service manager, or the rack's console, can send every process of the rack: the rack stops its devices in order, and a second signal ends it at once. On Linux and macOS, the process leads a session of its own, without a terminal, so Ctrl-C in a terminal reaches the rack and not the process, nor what its device starts. On Linux, a terminal that the device opens, such as a serial port, becomes the process's own unless the device opens it with `O_NOCTTY`, and an interrupt on its line then ends the programs that the device started.

## Dropped messages

The main thread drops everything that a device's code posts on its Worker's own channel. Where a message from a device's thread arrives on another channel, at the main thread or at another device's Worker host, the receiver checks it, and drops one that its sender's host doesn't send. A `chassis` device's bridge and host pass such a message on unread to its receiver, but drop one that holds a value that can't cross a process and whose fields that they read to refuse it aren't those of a message of racku's, each with a warning of its own. [The log](reports.md#the-log) lists the warnings of these drops.

| Bound | Value | Beyond it |
|---|---|---|
| Warnings of what device code posts on its Worker's own channel | One per instance | Later ones are dropped without a warning. |
| Warnings of messages on a device's control port that its Worker host doesn't send | One per instance, apart from those of the Worker's own channel | Later ones are dropped without a warning. |
| Warnings of malformed messages on a device's data channel, at the main thread and at the device's Worker host | One per instance at each end | Later ones are dropped without a warning. |
| Warnings of malformed messages on a link | One per link | Later ones are dropped without a warning. Each new link warns again, such as the one that a reset of either device makes. |
| Warnings of a `chassis` device's bridge and host, of the messages that each drops | One per link, or per instance for the data channel and the control port, at each of them, apart from the receivers' | Later ones are dropped without a warning. |

A call whose result was dropped fails at its timeout, with `RACK_TIMEOUT`.

## The dashboard

| Bound | Value | Beyond it |
|---|---|---|
| Requests of `rack dashboard` that wait for the rack | 16 | 503; the page asks again at its next tick. |
| A request's body | 64 KiB | 413. |
| A read's wait for the rack | 60 s, more than the default `hookTimeout` for which `metrics()` waits for a device | 504; the page keeps what it showed, with its age. A `hookTimeout` above 60 s outlasts this wait: while one device blocks its event loop for that long, the page gets no device's counters. |
| An operation's wait for the rack | 10 minutes | 504; the operation may still run, and the history shows its outcome. |
| Records of the feed that the page keeps | 1 000 | The oldest go. |
| Readings of the counters that the page keeps per device, for its charts | 60 | The oldest go. |

The page asks for the rack's state, its history, and its events every second, and for its counters every 2 seconds, one request of each kind at a time. See [The dashboard](../guides/managing.md#the-dashboard).

## rack ctl

| Bound | Value | Beyond it |
|---|---|---|
| A read's wait of `rack ctl`: `status`, `metrics`, `history`, and `events` | 60 s | `rack ctl` exits with code 1, saying that the rack didn't answer within it. A `hookTimeout` above 60 s outlasts this wait: while one device blocks its event loop for that long, `rack ctl metrics` fails so, instead of leaving that device out. |
| An operation's wait of `rack ctl`: `reload`, `swap`, `restart`, `rollback`, and `stop` | 10 minutes | `rack ctl` exits with code 1, saying that the operation may still run, and that `rack ctl history` will show its outcome. |

An executable's `ctl` waits as long. See [rack ctl](../guides/managing.md#rack-ctl).

## Executables

| Bound | Value | Beyond it |
|---|---|---|
| Starts of a rack in an executable | One, and one more for each outside file that fails while the rack starts, which then starts from its packaged firmware | The rack fails to start, as under `rack start`, when a packaged firmware fails. |
| Builds of outside files | One per device at start, and at each `reload()` or `swap(name)`, with no timeout of its own, as under `rack start` | |
| The wait of each of these starts for what the packaged firmware of the outside files declares, before it starts any device | `hookTimeout`, by default 30 000 ms, and as long again for a thread that doesn't end | The rack starts, the log warns, and a crash on probation resets the device from its outside file. |
| The executable's size | About 100 MiB on Linux x64, most of it Bun's runtime | |
| Packages that an outside file imports and the executable doesn't carry | Only from inside the base directory | The file fails to build, and its device starts from its packaged firmware. |
| The child process of each instance of a `chassis` device | The file at the executable's path, which the executable starts with `--racku-chassis-host`, and which runs the chassis host packaged inside it, within the bounds of [Chassis devices](#chassis-devices) | A file that replaced the executable while its rack runs is of another build: every new `chassis` instance fails its start until the rack restarts. |

See [A rack in one executable](../guides/running.md#a-rack-in-one-executable).

## Watching

`rack dev`, and an executable with `--watch`, watch the base directory and reload the rack after changes; `rack start` watches it for changes in its hot-plug directories.

| Bound | Value | Beyond it |
|---|---|---|
| Watches | Two: a recursive watch of the base directory, and one of its parent, which notices the base directory's own removal on every system | A watch of the base directory that can't start, such as at the system's limit of watches, logs `cannot watch <dir>`, and the rack runs on: changes apply at `ctl reload`. A parent that can't be watched logs a warning, and the base directory's watch goes on. |
| The wait before a reload | 100 ms after the last change, and at most 1 s after the first | Changes made while the rack starts wait until it runs, and one reload applies them. |
| Reloads | One at a time, and one more waiting, which applies the changes made during the one that runs | |
| Builds per reload | One per device file, as at `ctl reload` | |
| Records in the feed of recent events of a watch's reloads that fail | One, until a reload fails for another reason, or goes well | The command's output still says each time that the reload failed. |
| Links that a watch follows | Those that lead within the base directory, to a hot-plug directory. Where one leads is read as the watch starts, at a change on the way to the directory, and at each edited manifest | A change outside the base directory, of any file, applies at the next reload, and so does one that moves where a link further along leads. The log warns of a hot-plug directory that leads out, once for each place where a scan finds it. Under `rack start`, one that leads to the base directory itself isn't watched either. |
| Reloads by the rack's own builds | None: `.rack` itself, `.rack/firmware/`, and the names in `.rack/` that start with `firmware-` don't count, also in a hot-plug directory | Where `.rack` is itself a link to another place in the base directory, the builds count there, so that each reload can bring the next. |

See [Hot reload with rack dev](../guides/running.md#hot-reload-with-rack-dev) and [A rack in one executable](../guides/running.md#a-rack-in-one-executable).

## Hot-plug devices

| Bound | Value | Beyond it |
|---|---|---|
| Hot-plug devices | The rack's `size`, less what the fixed instances take | The hot-plug devices that come last in the order of placement are left out. |
| Devices that an every need reaches | Those below its device, fewer than the rack's `size` | |
| Calls that wait for one device of an every need | `queueLimit`, for each device on its own | A call fails at once with `RACK_OVERLOADED`. |
| `changed()` calls | One for each change of what an every need reaches | |
| Commands of one device | 256, each named with 1 to 64 letters, digits, `.`, `_`, and `-`, from a letter | `commands()` throws `RACK_INVALID_INPUT`, and the device fails to power on. |
| Log entries about a file that is left out | One at each start, and one when the file changes or its reason, cut to 16 384 characters as the rack keeps it, changes | |
| The watch of `rack start` | As for `rack dev`, in [Watching](#watching) | |

See [Hot-plug devices](../guides/hotplug.md).

## Connected racks

| Bound | Value | Beyond it |
|---|---|---|
| Uplinks of a switch | 64, beside the connections that it leaves | The switch closes the connection of the next one with 1013, and that one tries again. |
| Connections of a switch on which an uplink hasn't proved yet that it has the token | 256, each for 5 s, and with messages of up to 1 KiB | The oldest one ends, so that the next one gets its place. |
| An attempt of an uplink to connect | 10 s | It fails, and the next one starts 100 ms later at first, and up to 2 s later after several. |
| `wait` of an uplink: how long its calls wait for a connection | 15 000 ms, or another that its `config` gives | They fail with `RACK_LINK_DOWN`, and so does each later call at once, until there is a connection. |
| Calls of an uplink under way, or waiting for a connection | 10 000 | A call fails at once with `RACK_OVERLOADED`. |
| A value that crosses, with what is around it in its message | 64 MiB, 100 levels, and 4 194 304 (2^22) arrays and objects, as which a `Date`, a `bigint`, and an `undefined` count as two, and each entry of a `Map` as one | It can't cross, as [What crosses](../guides/connected-racks.md#what-crosses) says. |
| Bytes unsent on a connection as a call comes, at either end | 64 MiB | The call fails with `RACK_OVERLOADED`. Calls that waited for the connection at the uplink go out once there is room. |
| Bytes unsent on a connection, with an answer that is to go | 128 MiB | The call fails with `RACK_LINK_DOWN`, and the message says that it has run. An answer of up to 2 KiB still goes. |
| Bytes unsent on a connection | 256 MiB | The connection ends. |
| Events that a switch keeps, for uplinks that come back or lag behind | The last 5 000, of up to 16 MiB together, or the last one alone | An uplink misses those that are gone, which the logs of both racks say, with their number. |
| Silence on a connection, on which each side sends something every 5 s | 15 s | The side that hears nothing ends the connection. |
| The wait for the other side to close a connection that is over | 5 s | The connection is dropped. |
| Connections that a switch has left and that an uplink keeps, for the calls still under way on them | 4 | The oldest one ends. |
| Warnings of a switch of one kind, such as of refused connections | 1 in 10 s | The next one says how many came since. |
| Warnings of missed events, at either end | 1 in 10 s | The next one has those that went missing since. |
| How often a switch reads its certificate files | 60 s | |

- **Streams** have the window of [Streams](#streams) between the racks too. So a connection that takes 100 ms there and back carries up to 2.6 MB/s for each stream.
- **The messages of a connection** go one after the other, in pieces of 64 KiB, so a large value holds up what comes behind it. A connection that takes longer than the silence above for one piece, at less than 4.4 KB/s, ends.
- **Large values** hold up the event loops of both devices while they are written and read. On a Linux workstation, one near the bounds took each over a second and about 1 GB of memory, and one of millions of small objects or byte arrays up to 8 s and almost 4 GB. So the `watchdog` can end the device, on a slower machine also with its default of 10 000 ms. Send such data as a stream.

See [Connected racks](../guides/connected-racks.md).

## The bench

| Bound | Value | Beyond it |
|---|---|---|
| Records of `calls`, `events`, `logs`, and `faults` | the last 10 000 each | `dropped` counts the older ones. |
| A stream in a call to a stub | 16 MiB, read whole | The call fails with `RACK_INVALID_INPUT` or `RACK_INVALID_OUTPUT`. |

See [Testing a device](../guides/testing.md).

## racku/ai

| Bound | Default | Beyond it |
|---|---|---|
| A value in the container, `pack` and `unpack` | 64 MiB and a depth of 100, options of each call | `AI_LIMIT`, before the work that exceeds it |
| A frame of `unpackStream` | as a value; one incomplete frame at a time | `AI_LIMIT`; bytes that end inside a frame fail with `AI_INVALID` |
| An event of server-sent events | 64 MiB, an option | `AI_LIMIT` |
| What readers keep of a vendor value | 64 levels deep | `AI_LIMIT` |
| Items that `AI_UNMAPPED` lists | 100, and the number of the others | — |
| Choices and parts of a chat stream | 128 choices, 4 096 parts each | `AI_LIMIT` at the event |
| What a chat stream writer repeats, and `collectChat()` holds | `maxBytes`, 64 MiB | `AI_LIMIT` |
| [A model's reasoning](ai.md#a-models-reasoning-in-chat-completions) that a reader holds of a stream of Chat Completions | 64 MiB | `AI_LIMIT` at the event |
| A body that `fromRequest` and `fromResponse` read | `maxBytes`, 64 MiB | `AI_LIMIT` |
| A request of the request functions | `timeout` 600 000 ms, to the end of the answer, or between a stream's chunks; `maxBytes` 64 MiB of an answer | `AI_VENDOR` of the type `timeout`; `AI_LIMIT` |
| A request of the AI device | the timeout of its call; `maxBytes` 64 MiB of an answer | the call fails; `AI_LIMIT` |
| A call of a client | `timeout` 600 000 ms for chat and generation, 30 000 ms for decisions, to the end of the answer, or for as long as nothing comes on a stream | `RACK_TIMEOUT` |
| An agent's run | the limits of [Limits of a run](ai.md#limits-of-a-run) | `AI_LIMIT`, or an error result for a tool |
| The runs of an agent host | `maxRuns` 64, those that wait for an approval included, `maxEnded` 64, `stopTimeout` 10 000 ms, then 5 000 ms for the last states to reach the store, `maxSnapshotBytes` 256 MiB | `RACK_OVERLOADED` for a new run; the oldest ended run gives way; a run that is interrupted, and goes on in the next instance; states that the next instance writes, from the snapshot; states of ended runs left out of a snapshot |
| A call that a stopped agent host can't answer | 100 ms | `AI_AGENT` with the reason `stopped` |

Every timeout of `racku/ai`, of the request functions, of a client and its calls, the limits `modelTimeout`, `toolTimeout`, and `hookTimeout`, a tool's, `commandTools()`'s, and an agent host's `stopTimeout`, takes a number of milliseconds from 1 to 2 147 483 647, about 24.8 days, the longest delay that a timer waits, and each wait of `retries` one from 0. Another value fails with `AI_INVALID` before anything waits; one left out, `undefined`, or `null` takes its default.
