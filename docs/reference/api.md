# API

racku has five entry points: `racku`, `racku/std`, `racku/bench`, `racku/ai`, and `racku/racks`. This page lists every export of each, in a table per topic, with links to the guides that show how to use them. Every export also has a JSDoc comment in the source, with its parameters, its return value, its errors, and when it may be called, which editors show.

## racku

The rack runtime: connectors, devices, manifests, starting a rack, and its handle.

### Connectors

| Export | Kind | What it is |
|---|---|---|
| `connector(id, members)` | function | Defines a connector: its id, `<name>/v<major>`, and its members. See [Connectors](../guides/connectors.md). |
| `rpc(input, output)` | function | Declares an RPC member, with the schemas of its input and its output. |
| `event(payload)` | function | Declares an event member, with the schema of its payload. |
| `stream()` | function | A schema for a byte stream in the input or the output of an RPC member: a `ReadableStream` of `Uint8Array` chunks. See [Streams](../guides/data.md#streams). |
| `Connector` | type | A connector, as `connector()` returns it. |
| `ConnectorInfo` | type | The description of a connector that a device reports when it loads: its id, and the kind of each member. |
| `Members` | type | The members of a connector, by name. |
| `MemberSpec` | type | One member of a connector: an `RpcSpec` or an `EventSpec`. |
| `RpcSpec` | type | An RPC member. The provider validates its input before the handler runs, and its output before the result goes back. |
| `EventSpec` | type | An event member. The publisher validates its payload before it is delivered. |
| `RpcInput` | type | The input type of an RPC member, as a caller passes it. |
| `RpcParsedInput` | type | The input type of an RPC member, as the provider sees it after validation. |
| `RpcOutput` | type | The result type of an RPC member, as the caller receives it. |
| `RpcReturn` | type | The result type that an RPC handler returns, before validation. |
| `EventInput` | type | The payload type that a publisher passes, before validation. |
| `EventPayload` | type | The payload type of an event, as subscribers receive it. |

### Devices

| Export | Kind | What it is |
|---|---|---|
| `device(spec)` | function | Defines a device, the default export of a device file. See [Devices](../guides/devices.md). |
| `own(connector)` | function | A need that gets a copy of its provider, serving only this consumer. See [Shared instances and own copies](../guides/racks.md#shared-instances-and-own-copies). |
| `patched(connector, address)` | function | A need wired to the port at a `<device>.<port>` address. See [Needs from configuration](../guides/devices.md#needs-from-configuration). |
| `every(connector)` | function | A need for every device below that provides the connector, by name. |
| `isOwn(need)` | function | Whether a need was made by `own()`. |
| `isPatched(need)` | function | Whether a need was made by `patched()`. |
| `isEvery(need)` | function | Whether a need was made by `every()`. |
| `DeviceSpec` | type | What a device file passes to `device()`: its model, height, priority, needs, provides, configuration schema, swap mode, and hooks, of which `restore` gets the state, the version of the firmware that gave it, and [`stale`](../guides/devices.md#the-context). |
| `DeviceDefinition` | type | A device, as `device()` returns it. |
| `DeviceContext` | type | `ctx`, the first argument of every hook: ports, events, `serve()`, configuration, log, signal, slot, firmware, and base directory. See [The context](../guides/devices.md#the-context). |
| `ActivateScope` | type | `scope`, the second argument of `activate`: timers, a signal, and watchdogs that stop on `deactivate`. See [Background work](../guides/devices.md#background-work). |
| `CallContext` | type | `call`, the second argument of an RPC implementation: its signal, its deadline, and `transfer()` for its result. |
| `CallOptions` | type | The options of an outgoing call: `timeout`, `streamTimeout`, `signal`, and `transfer`. |
| `ConfigOf` | type | The configuration type that a device sees for its configuration schema. |
| `DeviceLog` | type | `ctx.log`: `debug`, `info`, `warn`, and `error`, which reach the rack's log, at most `logLimit` entries of each level from an instance in each window of 10 seconds, 1 000 by default, with a message that the device's own thread cuts to 16 384 characters, and details that it writes as JSON, within 4 096 characters. See [The log](reports.md#the-log). |
| `LogLevel` | type | `"debug"`, `"info"`, `"warn"`, or `"error"`. |
| `Need` | type | One need: a connector, which shares its provider, an `own()` need, a `patched()` need, or an `every()` need. |
| `Needs` | type | A device's needs, by name. |
| `NeedConnector` | type | The connector that a need calls, whatever kind of need it is. |
| `Own` | type | A need made by `own()`. |
| `Patched` | type | A need made by `patched()`. |
| `Every` | type | A need made by `every()`. |
| `NoPorts` | type | The ports of a device that declares none. |
| `Ports` | type | Connectors by need or port name. |
| `PortClient` | type | `ctx.ports.<need>`: one function per RPC member of the needed connector. |
| `PortEvents` | type | `ctx.on.<need>`: one subscription function per event member of the needed connector. |
| `PortSet` | type | `ctx.ports.<need>` of an every need: `list()`, `get(name)`, and `changed(handler)`. |
| `ReachedDevice` | type | One device that an every need reaches: its `name`, `model`, `firmware`, and `hotplug`. |
| `EveryEvents` | type | `ctx.on.<need>` of an every need, whose handlers also get the name of the device that emitted the event. |
| `PortEmitter` | type | `ctx.emit.<port>`: one publishing function per event member of the provided connector. |
| `PortImpl` | type | The implementation of one provided port: one function per RPC member. |
| `PortImpls` | type | The implementations of every provided port, as `powerOn` returns them. |
| `Watchdog` | type | A watchdog that `scope.watchdog()` arms, with `feed()` and `cancel()`. See [Hangs and watchdogs](../guides/faults.md#hangs-and-watchdogs). |

### Errors

| Export | Kind | What it is |
|---|---|---|
| `RackError` | class | An error with a stable code and optional data that can be cloned, which keeps both across the backplane, and in what calls and operations throw: its whole message too, while an error that the rack builds around a device's text holds at most 16 384 characters of it. See [Error codes](errors.md). |
| `isRackError(value)` | function | Whether a value is a `RackError`. |
| `RackErrorCode` | type | The rack's own codes, which start with `RACK_`. |
| `WireError` | type | An error as it travels between threads: its code, message, and data. |
| `ReportedError` | type | An error as a report holds it: a `WireError` with `cut?: true`, its data as JSON writes it, within 4 096 characters. See [Errors in reports](reports.md#errors-in-reports). |

### Listeners

| Export | Kind | What it is |
|---|---|---|
| `wholeResponse(request, body, init?)` | function | A `Response` for a body in memory, in the form that Bun sends in one write, with its `Content-Length`. See [Bodies in memory](../guides/listeners.md#bodies-in-memory). |
| `fileResponse(file, init?)` | function | A `Response` for a file, which Bun sends from disk with its `Content-Length`, from a listener or through the HTTP panel. See [Files](../guides/listeners.md#files). |
| `ServeOptions` | type | The options of `ctx.serve()`: those of `Bun.serve` that a device needs, and `allowedHosts`. See [Listeners](../guides/listeners.md). |
| `Listener` | type | A listener, as `ctx.serve()` resolves with it and as its handlers receive it, with `url`, `hostname`, `port`, `upgrade()`, `timeout()`, `requestIP()`, `reload()`, `setTls()`, and `publish()`. |
| `ListenerHandlers` | type | The handlers of a listener: `fetch`, `routes`, `error`, and `websocket`, which `reload()` replaces. |
| `ListenerHandler` | type | A handler of a listener's requests. |
| `ListenerRoute` | type | What a route answers with: a handler, a `Response`, or one of those per method. |
| `ListenerRouteHandler` | type | A handler of a route, which gets the route's parameters as `request.params`. |
| `ListenerMethod` | type | An HTTP method that a route may give a handler of its own. |
| `ListenerTls` | type | A certificate and its key, in PEM, for a listener. |
| `ListenerWebSocket` | type | The WebSocket handlers and limits of a listener. |

### Manifests

| Export | Kind | What it is |
|---|---|---|
| `rack(name, spec)` | function | Declares a rack manifest, the default export of a manifest file. See [Racks](../guides/racks.md). |
| `slot(source, options?)` | function | Describes a device to mount: its file, and its name and configuration. |
| `RackManifest` | type | A validated manifest, as `rack()` returns it. |
| `RackSpec` | type | What a manifest passes to `rack()`: a `PlacedRackSpec` or a `ScannedRackSpec`, each with the rack's `options`, a `RackOptions`, when it gives any. |
| `RackOptions` | type | The options that tune a rack, those from `callTimeout` to `logLimit` in the table of [start()](#start). A manifest gives them in its `options`, and `start()` takes them too. `rack()` fails with `RACK_MANIFEST` for a value that an option doesn't take, for another name in `options`, and for one of these names beside `options`. See [Options that tune the rack](../guides/racks.md#options-that-tune-the-rack). |
| `PlacedRackSpec` | type | A rack whose devices are placed in slots by hand, with its `size`, its `slots`, and its `patch` list. Each slot's spec gives its device's form, so `rack()` fails with `RACK_MANIFEST` for a placed rack with `chassis` paths. |
| `ScannedRackSpec` | type | A rack whose devices are scanned from directories, and placed by its plan. Its `chassis` lists paths of directories and device files, relative to the base directory and inside it, `.` among them, whose device files run `chassis`, hot-plug ones included: a path covers each file of the app whose real path, from the base directory's real path, is the path or lies under it, by whole names, but no file in `node_modules` or outside the base directory, such as racku's standard devices and the devices of packages, which only a spec's `form` makes `chassis`. A path covers the file of a hot-plug device also by its path through the hot-plug directory, wherever a symbolic link leads. A spec that gives `form: "chassis"` makes its file `chassis` too. A file has one form, which every model of it, and every instance of a model, runs in, but for a hot-plug device whose file a path covers only through its directory: specs of one file that give it both forms, and a spec that gives `form: "sled"` to a file that a path covers, fail the start with `RACK_MANIFEST`, as a path outside the base directory fails `rack()`. A path that covers no device file warns in [the log](reports.md#the-log). |
| `ScanSpec` | type | How a scanned rack finds and plans its devices: `devices`, `hotplug`, `chassis`, `roots`, `use`, and `config`. |
| `SlotSpec` | type | A device to mount, as `slot()` and the factories of `racku/std` return it. |
| `SlotOptions` | type | The options of `slot()`: `name`, `config`, and `form`, how the device's instances run: `"sled"`, the default, each in a Worker of the rack's process, or `"chassis"`, each in a child process of its own, so that a crash or a hang in native code ends only its instance. Another `form` fails with `RACK_MANIFEST`. In a scanned rack, a spec's form is its file's, for every model of the file, as `ScannedRackSpec` says. A later swap, restart, or rollback starts the device by the forms that it was given, as [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests) describes. See [status()](reports.md#status) for what a `chassis` device reports. |

### start()

`start(manifest, options?)` starts a rack from its manifest, and resolves with the rack's handle once every device is online. Its options, the type `StartOptions`:

| `start` option | Default | Meaning |
|---|---|---|
| `baseDir` | working directory | Where relative paths resolve and `.rack/` is written. It lies inside the app, below the `node_modules` that holds racku: firmware in `.rack/firmware/` imports racku and the app's packages from there, and one outside the app fails to load with `RACK_MANIFEST`. |
| `logger` | one line per entry on the console | Receives every log entry but those that a device's instance drops past `logLimit`. |
| `callTimeout` | 30 000 ms | Timeout of calls that set none. |
| `hookTimeout` | 30 000 ms | Timeout of boot, each lifecycle hook, and each `metrics()` request. |
| `drainTimeout` | 10 000 ms | How long a retiring instance may finish its calls, and take the events that have come to it. |
| `probation` | 60 000 ms | How long a new instance may crash before it falls back to known-good firmware. With 0, each new firmware is known-good at once, so no update falls back, and a crash resets it, as [Fallback](../guides/updates.md#fallback) describes. |
| `historyLimit` | 256 | Most update records `history()` keeps. |
| `watchdog` | 10 000 ms | Timeout of every device's event-loop watchdog, at least 1 000; 0 turns off every watchdog. See [Hangs and watchdogs](../guides/faults.md#hangs-and-watchdogs). |
| `queueLimit` | 10 000 | Most calls a need has unfinished, with those it gave up until the provider has taken them, and most events that wait for one subscriber, also while it's replaced, or in a new instance until it's in service. See [Overload](../guides/faults.md#overload). |
| `logLimit` | 1 000 | Most entries of one level that an instance of a device logs in each window of 10 seconds, an integer of at least 1 000. Together, their messages and data hold at most 250 characters for each entry of the limit. See [The log](reports.md#the-log). |
| `control` | off | Open the management endpoint: `true` for the platform's default, or `{ port, token? }` for loopback TCP. |
| `plan` | `true` | How a scanned rack uses its plan file: `true` follows it, `"update"` rewrites it as `rack dev` does, and `false` neither reads nor writes it. |
| `faultInjection` | `false` | Let `injectFault()` make devices crash or hang on purpose, for tests. See [Crashes and hangs](../guides/testing.md#crashes-and-hangs). |

The options from `callTimeout` to `logLimit` tune the rack, and its manifest can give them too, in its `options`. For each of them on its own, the value that `start()` gets holds, else the manifest's, else the default, and one that is `undefined` or `null` counts as left out. The other options say how one run of the rack is operated, so only `start()` takes them.

| Export | Kind | What it is |
|---|---|---|
| `start(manifest, options?)` | function | Starts a rack: builds the firmware, boots and checks every device, and powers them on from the bottom up. |
| `StartOptions` | type | The options above, those of `RackOptions` among them. |

### The rack handle

`start()` resolves with a `RackHandle`, whose methods are these. `status()`, `history()`, `events()`, and `subscribe()` answer at once, and the others return promises. Each read, each result, and each event that each listener gets is an object of the reader's own, with its errors in their reported form, `ReportedError`, while an operation that fails rejects with its error as it came, the device's data and the whole message of the device's own error included. An error that the rack builds around a device's text, such as the wrap of a hook's error of another code, holds at most 16 384 characters of that text, as [Errors in reports](reports.md#errors-in-reports) describes:

| Method | Returns | Purpose |
|---|---|---|
| `status()` | `SlotStatus[]` | Each device's slot, height, state, firmware and known-good hashes, probation, calls in flight, recent crashes, watchdogs, stuck threads, for a copy, its `owner`, and for a `chassis` device, its `form` and its child's process id, `pid`. |
| `call(address, method, input, options?)` | `Promise<unknown>` | Call a port from outside the rack; the promise resolves with the member's output. |
| `swap(name, source?)` | `Promise<void>` | Replace a device now: with a new build of its own file, even when that hasn't changed, or, in a rack placed by hand, with another device file, a path relative to the base directory. Code that the manifest or a plug last put in a child process starts in one, as [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests) describes. The promise resolves once the new instance serves. When the swap fails, it rejects, and the device keeps its old firmware. |
| `restart(name, { cascade? })` | `Promise<ReloadResult[]>` | Stop a device and start it again from scratch, in the form that the manifest or a plug gave its code, as [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests) describes; its direct consumers then reload, in the forms in which they ran. |
| `reload(manifest?)` | `Promise<ReloadResult[]>` | Rebuild all firmware and replace the devices whose hash changed, with the consumers that a [contract change](../guides/updates.md#hot-swaps-cold-swaps-and-restarts) takes along; with a manifest, also move to its layout, and replace the devices whose configuration or form it changes. A manifest that changes what needs a restart, which is the rack's name, its kind, or the value that holds for one of its options, is refused with `RACK_SWAP_REJECTED`, and nothing changes. The rack holds the manifest's configuration objects themselves, so give a changed configuration as a new object: a reload sees no change made inside the old one, with which the device's next instance starts all the same. A scanned rack compares each device's configuration and form with its manifest's at every reload, so it tries again a change of either that failed, as a swap and a restart of the device do. See [Changed plans and edited manifests](../guides/updates.md#changed-plans-and-edited-manifests). |
| `rollback(name, { to? })` | `Promise<ReloadResult[]>` | Go back to earlier firmware that the history keeps, in the form that the manifest or a plug last gave it, or in a child process while the device is `chassis`. |
| `history(name?)` | `UpdateRecord[]` | List the updates, newest first. |
| `events(after?)` | `EventRecord[]` | List the rack's recent events, oldest first: those whose `seq` is greater than `after`, or every one the rack keeps. See [Reports](reports.md#events). |
| `plug(u, slot(...))` / `unplug(name)` | `Promise<void>` | Add a device to a free slot, or remove one that nothing uses. |
| `subscribe(listener)` | `() => void` | Receive power, swap, fault, and log events, until the function it returns is called. |
| `metrics()` | `Promise<RackMetrics>` | Read each device's call and event counters, and the rack's counters of calls from outside the rack. |
| `injectFault(name, kind)` | `Promise<void>` | Make a device crash, `"crash"`, or hang, `"hang"`, on purpose, for a test, in a rack started with `faultInjection`. A crash is an uncaught exception, which ends the device also when its own code takes uncaught exceptions. See [Crashes and hangs](../guides/testing.md#crashes-and-hangs). |
| `stop()` | `Promise<void>` | Shut down from the top down. |

The types of what the methods take and return:

| Export | Kind | What it is |
|---|---|---|
| `RackHandle` | type | A running rack, with the methods above. |
| `SlotStatus` | type | One device, as `status()` reports it. See [Reports](reports.md#status). |
| `SlotState` | type | The state of a slot: `"online"`, `"swapping"`, `"degraded"`, `"resetting"`, or `"faulted"`. |
| `StuckThread` | type | A thread of an ended instance that is still stuck in native code, with its firmware and since when; for a `chassis` device, an ended instance whose child, or a process of the child's group, still runs, with the child's `pid`. |
| `WatchdogStatus` | type | A watchdog of an instance, as `status()` reports it: its name, timeout, and last feed. |
| `ListenerStatus` | type | A listener of an instance, as `status()` reports it: its URL, certificates, requests in flight, and open WebSockets. |
| `ListenerState` | type | Deprecated: a `ListenerStatus` with the listener's `index` and whether it is `listening`, which `status()` doesn't report. It goes in the next major version. |
| `CertificateInfo` | type | A certificate of a listener, as `status()` reports it: its subject, server name, and expiry. |
| `RackEvent` | type | What `subscribe()` delivers: a `power`, `swap`, `fault`, or `log` event. |
| `EventRecord` | type | One record of the rack's recent events, as `events()` lists it: an event with its `seq` and `time`, and `cut` when it was cut. See [Reports](reports.md#events). |
| `ReloadResult` | type | One device that `reload()` or `restart()` tried to replace, with its old and new firmware, its mode, and its error. |
| `ReloadMode` | type | How a device was replaced: `"hot"`, `"cold"`, `"restart"`, `"plug"`, or `"unplug"`. |
| `RestartOptions` | type | The options of `restart()`: `cascade`. |
| `RollbackOptions` | type | The options of `rollback()`: `to`. |
| `SwapAction` | type | What a management operation did to a device: `"plug"`, `"unplug"`, or `"swap"`. |
| `UpdateRecord` | type | One update of a device, as `history()` lists it. See [Reports](reports.md#history). |
| `UpdateCause` | type | What asked for an update: `"reload"`, `"swap"`, `"restart"`, `"rollback"`, `"fallback"`, `"plug"`, or `"unplug"`. |

### Metrics

| Export | Kind | What it is |
|---|---|---|
| `RackMetrics` | type | What `metrics()` resolves with: `devices` and `outside`. See [Reports](reports.md#metrics). |
| `DeviceMetrics` | type | The counters of one device's installed instance. |
| `PortMetrics` | type | The counters of a provided port, by member. |
| `NeedMetrics` | type | The counters of a need, by member. |
| `ServedRpcMetrics` | type | The counters of one RPC member of a provided port: the calls the device served. |
| `CalledRpcMetrics` | type | The counters of one RPC member of a need: the calls the device made. |
| `EmittedEventMetrics` | type | The counters of one event member of a provided port: `emitted` and `dropped`. |
| `ReceivedEventMetrics` | type | The counters of one event member of a need: `received`. |
| `StreamMetrics` | type | The counters of the byte streams that one RPC member's calls carried. |
| `LoopMetrics` | type | The delay of a device's event loop: `delayMs` and `maxDelayMs`. |
| `OutsideMetrics` | type | The counters of the calls from outside the rack, which the main thread keeps. |

### Logs

| Export | Kind | What it is |
|---|---|---|
| `LogEntry` | type | One entry of the log: its time, level, message of at most 16 384 characters, data, the device that wrote it, if one did, and `cut` when the rack cut that device's data. See [Reports](reports.md#the-log). |
| `Logger` | type | A function that receives every log entry of a rack but those that a device's instance drops past `logLimit`, as the `logger` option of `start()`. |

### Schemas

| Export | Kind | What it is |
|---|---|---|
| `StandardSchemaV1` | type | The Standard Schema interface, which the schemas of connectors and configurations implement, as valibot's and zod's do. |

## racku/std

The standard connectors, and the factories that mount the standard devices. See [Storage devices](../guides/storage.md) and [The HTTP panel](../guides/http.md).

### Standard connectors

| Export | Kind | What it is |
|---|---|---|
| `Kv` | constant | `kv/v1`, a store of string keys and string values: `get`, `set`, `delete`, `keys`, and the event `changed`. |
| `Sql` | constant | `sql/v1`, a SQL database: `query`, `run`, and `batch`. |
| `Http` | constant | `http/v2`, which the HTTP panel calls: `handle` for each request, `opened`, `message`, and `closed` for each WebSocket, `sockets`, and the events `send` and `close`. See [The http/v2 connector](../guides/http.md#the-httpv2-connector). |
| `Commands` | constant | `commands/v1`, the commands that a device offers: `list`, which describes them, and `run`, which runs one by name. |

### Standard devices

| Export | Kind | What it is |
|---|---|---|
| `memkv(options?)` | function | Mounts `memkv`, an in-memory `kv/v1` store whose entries move to the new instance in a swap. |
| `sqlite(config, options?)` | function | Mounts `sqlite`, a `sql/v1` database on `bun:sqlite`. |
| `httpPanel(config, options?)` | function | Mounts `http-panel`, the standard HTTP panel. |
| `StdDeviceOptions` | type | The options of every factory: `name`, to rename the device, and `form`, `"sled"` or `"chassis"`, as `slot()` takes it. |
| `SqliteConfig` | type | The configuration of `sqlite`: `path`, a file relative to the base directory, or `":memory:"`. |
| `HttpPanelConfig` | type | The configuration of `http-panel`, as [Configuration](../guides/http.md#configuration) lists it. |
| `HttpPanelPair` | type | A certificate and its key for the HTTP panel: paths of PEM files, relative to the base directory. |

### HTTP handlers

| Export | Kind | What it is |
|---|---|---|
| `httpHandler(handlers, emit?)` | function | Implements `http/v2` with a fetch-style function, or with `fetch` and `websocket` handlers and the port's emitter. See [Mounting the panel](../guides/http.md#mounting-the-panel). |
| `FetchHandler` | type | A fetch-style function from `Request` to `Response`, such as the `fetch` of a routing library. |
| `HttpHandlers` | type | The handlers that `httpHandler()` adapts: `fetch`, `websocket`, and `streamThreshold`. |
| `HttpHandler` | type | An implementation of `http/v2`, as `httpHandler()` returns it, with `list()` and `restore()` for the sockets it knows. |
| `HttpServer` | type | What `fetch` gets beside the request, as Bun's `Server`: `upgrade()`. |
| `HttpSocket` | type | A WebSocket that a panel holds for the device: its `id`, its `data`, `send()`, and `close()`. |
| `HttpSocketState` | type | A socket and its data, as `list()` returns them and `restore()` takes them. |

### Commands

| Export | Kind | What it is |
|---|---|---|
| `commands(table)` | function | Implements `commands/v1` from a table of commands by name, and validates the input and output of each. |
| `Command` | type | One command of the table: `title`, `description`, `input` and `output` schemas, and `run`. |
| `CommandInfo` | type | One command as `list()` describes it: `name`, `title`, `description`, and the JSON Schemas of its `input` and `output`. |

## racku/bench

The test bench, which runs one device in a rack of its own. See [Testing a device](../guides/testing.md).

### The bench

| Export | Kind | What it is |
|---|---|---|
| `bench(source, options)` | function | Builds a device file into firmware and runs it in a rack of its own, with a stub below it for each of its needs, and a probe above it that records its events. |
| `stub(connector, implementation)` | function | Makes a stand-in for one need of a device on a bench. |
| `Bench` | type | A device running on a bench, as `bench()` resolves with it. |
| `BenchOptions` | type | The options of `bench()`: `needs`, `config`, `name`, `form`, the device's form as `slot()` takes it, in which the bench reads and runs the device, while its stubs and its probe run `sled`, and those of `start()`. |
| `BenchNeeds` | type | The stubs of `options.needs`: one per need, and for an every need, stubs by device name. |
| `BenchEvent` | type | An event that the device on a bench emitted. |
| `BenchFault` | type | A fault of the device on a bench: a crash, or a watchdog bite, with its error in its reported form. |
| `Stub` | type | A stand-in for one need, as `stub()` returns it, with its `calls`, `dropped`, and `emit`. |
| `StubCall` | type | One call that a stub received: its member, its input, and when. |

### Device files of the bench

The bench writes a device file for each stub and for its probe, which import these. A test doesn't call them.

| Export | Kind | What it is |
|---|---|---|
| `stubDevice(spec)` | function | Defines the device that stands in for one need, and passes each call to the test. |
| `probeDevice(spec)` | function | Defines the device above the device on a bench, which passes every event it receives to the test. |
| `StubDeviceSpec` | type | What a stub's device file passes to `stubDevice()`. |
| `ProbeDeviceSpec` | type | What a probe's device file passes to `probeDevice()`. |

## racku/ai

The forms of AI APIs, their converters, the container, the connectors, and the agent loop. See [AI formats](../guides/ai.md), and the [reference of AI formats](ai.md) for what maps to what.

### Chat

| Export | Kind | What it is |
|---|---|---|
| `readChatRequest(api, body)`, `writeChatRequest(api, request, options?)` | function | Read a request of a chat API into the chat form, and write one. |
| `chatHttp(api, body)` | function | The HTTP description of a request of a chat API with a body that a writer gave: `POST`, the prefix `/v1`, and the API's path. |
| `readChatResponse(api, body)`, `writeChatResponse(api, response, options?)` | function | The same for responses that don't stream. |
| `convertChatRequest(from, to, body, options?)`, `convertChatResponse(from, to, body, options?)` | function | Read with one API and write with another. |
| `readChatStream(api)`, `writeChatStream(api, options?)` | function | A reader of an API's server-sent events into the form's events, a `ChatStreamReader`, and a writer back, a `ChatStreamWriter`. |
| `convertChatStream(from, to, options?)` | function | A `TransformStream` from the bytes of one API's stream to another's. |
| `collectChat(options?)` | function | A `ChatCollector`, which collects a stream's events into the response that they describe, of at most `options.maxBytes`, 64 MiB by default. |
| `chatEvents(response)` | function | The events of a response, a list of `ChatStreamEvent`s. |
| `ChatRequestSchema`, `ChatResponseSchema`, `ChatStreamEventSchema` | constant | The schemas of the chat form. |
| `AiChat` | constant | `ai-chat/v1`: `complete` and `stream`, each taking `{ vendor, request }`. |
| `ChatApi` | type | `"anthropic.messages"`, `"openai.chat"`, or `"openai.responses"`. |
| `ChatRequest`, `ChatResponse`, `ChatMessage`, `ChatPart`, `ChatCitation`, `ChatTool`, `ChatToolChoice`, `ChatChoice`, `ChatStopReason`, `ChatUsage`, `ChatReasoning`, `ChatOutputFormat` | type | The chat form. |
| `ChatStreamEvent` | type | An event of a stream of the chat form, with the fields that [Streams of the chat APIs](ai.md#streams-of-the-chat-apis) lists. |
| `ChatWriteOptions` | type | The options of the chat writers: `fallback`, `anthropicVersion`, `includeUsage`, and `maxBytes`. |
| `ChatStreamReader`, `ChatStreamWriter` | type | `push(event)` takes the next event, and returns those that it gives on the other side; `end()` ends the stream, and returns those that are left. |
| `ChatCollector` | type | `push(event)` takes the stream's next event; `result()` returns the `ChatResponse`, once the last event has come. |

### Generation

| Export | Kind | What it is |
|---|---|---|
| `readGenerationRequest(api, http)`, `writeGenerationRequest(api, request, options?)` | function | Read an HTTP request of a generation API into the generation form, and write one. |
| `readGenerationTask(api, http)`, `writeGenerationTask(api, task, options?)` | function | Read an answer below 400 as a task, and write a task as an answer, to a poll or, with `answer: "start"`, to the request that started it. |
| `pollGeneration(api, task)`, `cancelGeneration(api, task)` | function | The HTTP request that polls a task, and the one that cancels it, or `undefined`. |
| `convertGenerationRequest(from, to, http, options?)`, `convertGenerationTask(from, to, http, options?)` | function | Read with one API and write with another. |
| `GenerationRequestSchema`, `GenerationTaskSchema` | constant | The schemas of the generation form. |
| `AiGeneration` | constant | `ai-generation/v1`: `start`, taking `{ vendor, request }`, and `get` and `cancel`, taking `{ vendor, task }`. |
| `GenerationApi` | type | The id of a generation API, such as `"openai.images"`. |
| `GenerationRequest`, `GenerationInput`, `GenerationRole`, `GenerationTask`, `GenerationStatus`, `GenerationOutput`, `GenerationMediaOutput`, `GenerationTextOutput`, `GenerationUsage` | type | The generation form. |
| `GenerationWriteOptions` | type | The options of the generation writers: `fallback` and `answer`. |

### Decisions

| Export | Kind | What it is |
|---|---|---|
| `readDecisionRequest(api, http)`, `writeDecisionRequest(api, request, options?)` | function | Read an HTTP request of a decision API into the decision form, and write one. |
| `readDecisionResponse(api, body)`, `writeDecisionResponse(api, response, options?)` | function | Read an answer's body, and write one, its answers in the order of `options.questions` where given. |
| `convertDecisionRequest(from, to, http, options?)`, `convertDecisionResponse(from, to, body, options?)` | function | Read with one API and write with another. |
| `DecisionRequestSchema`, `DecisionResponseSchema`, `DecisionQuestionSchema`, `DecisionAnswerSchema`, `DecisionContentSchema`, `DecisionPartSchema`, `DecisionOptionSchema`, `DecisionLevelSchema`, `DecisionUsageSchema` | constant | The schemas of the decision form. |
| `AiDecision` | constant | `ai-decision/v1`: `decide`, taking `{ vendor, request }`. |
| `DecisionApi` | type | The id of a decision API, such as `"typesafe.systemone"`. |
| `DecisionRequest`, `DecisionResponse`, `DecisionUsage` | type | A request and a response of the decision form. |
| `DecisionQuestion`, `DecisionBooleanQuestion`, `DecisionChoiceQuestion`, `DecisionScoreQuestion`, `DecisionBoxQuestion`, `DecisionOption`, `DecisionLevel` | type | The questions, and the options and levels of choices and scores. |
| `DecisionAnswer`, `DecisionBooleanAnswer`, `DecisionChoiceAnswer`, `DecisionScoreAnswer`, `DecisionBoxAnswer`, `DecisionRefusalAnswer`, `DecisionChoiceProbability`, `DecisionScoreProbability`, `DecisionBox` | type | The answers, and their probabilities and boxes. |
| `DecisionContent`, `DecisionPart`, `DecisionTextPart`, `DecisionJsonPart`, `DecisionImagePart`, `DecisionMediaPart` | type | The evidence, instructions, and descriptions: a string, or parts. |
| `DecisionWriteOptions` | type | The options of the decision writers: `fallback`, and for responses, `questions`. |

### HTTP descriptions

| Export | Kind | What it is |
|---|---|---|
| `toRequest(endpoint, http, init?)`, `fromRequest(request, options?)` | function | A `Request` from a description, sent to an endpoint, and a description from a `Request`, without its credentials. |
| `toResponse(http)`, `fromResponse(response, options?)` | function | The same for responses. |
| `AiHttpRequest`, `AiHttpResponse`, `AiHttpPart` | type | The descriptions of HTTP messages; a request's carries its API's version prefix apart from its path. |
| `AiEndpoint` | type | Where requests go: `url`, and `versionPrefix`, `true` by default, and `direct`, `false` by default. |
| `AiEndpointSchema` | constant | The schema of an endpoint, such as in a device's configuration. |
| `HttpReadOptions` | type | The options of `fromRequest` and `fromResponse`: `maxBytes`, and for `fromRequest`, `prefix`. |

### Vendors

| Export | Kind | What it is |
|---|---|---|
| `sendChat(vendor, request, options?)`, `streamChat(vendor, request, options?)` | function | Send a chat request to the vendor that a setting names, and read its answer, whole or as the form's events. |
| `sendGeneration(vendor, request, options?)`, `sendGenerationPoll(vendor, task, options?)`, `sendGenerationCancel(vendor, task, options?)` | function | Start a generation task at a vendor, ask for its state now, and cancel it. |
| `sendDecision(vendor, request, options?)` | function | Send a decision request to a vendor, and read its answer, in the order of the questions. |
| `aiDevice(options?)` | function | Mounts the AI device, which provides the three connectors and holds no setting. |
| `chatClient(port, vendor, options?)`, `generationClient(port, vendor, options?)`, `decisionClient(port, vendor, options?)` | function | A client that holds a setting for its caller and passes it with every call through a port; `use(vendor)` switches it. |
| `AiVendorSchema` | constant | The schema of a setting, such as in a device's configuration. |
| `AiVendor` | type | A vendor's setting: `api`, `url`, `versionPrefix`, `direct`, `key`, `headers`, `body`, and `model`. |
| `AiApi` | type | The id of a chat, generation, or decision API. |
| `AiSendOptions` | type | The options of the request functions: `signal`, `timeout`, `maxBytes`, `headers`, `body`, and `fallback`. |
| `AiDeviceOptions` | type | The options of `aiDevice()`: `name`. |
| `ChatClient`, `GenerationClient`, `DecisionClient` | type | What the clients return. |
| `ChatPort`, `GenerationPort`, `DecisionPort` | type | The ports that the clients call through. |
| `AiCallOptions`, `AiClientOptions` | type | The options of a client's call, `signal`, `timeout`, `headers`, and `body`, and of a client, `timeout`. |

### Agents

| Export | Kind | What it is |
|---|---|---|
| `agent(definition)` | function | An agent, whose `run()` starts a run and whose `resume()` goes on from a state. |
| `commandTools(port, options?)` | function | Tools from the commands of a port of `commands/v1`. |
| `agentHost(agent, options?)` | function | The runs of an agent behind a device, as a port of `ai-agent/v1`. |
| `AiAgent` | constant | `ai-agent/v1`: `start`, `resume`, `pause`, `cancel`, `get`, `wait`, `list`, and the event `event`. |
| `AgentStateSchema`, `AgentInputSchema`, `AgentInfoSchema`, `AgentResultSchema`, `AgentRunEventSchema` | constant | The schemas of a run's state, input, info, result, and events. |
| `Agent`, `AgentDefinition`, `AgentRun`, `AgentRunOptions`, `AgentResumeOptions`, `AgentInput`, `AgentResult` | type | An agent, its definition, a run, and their options and results. |
| `AgentTool`, `AgentToolContext`, `AgentCall`, `AgentResultParts` | type | A tool, what its `run` gets, a call of the model, and a call's result. |
| `AgentHooks`, `AgentHookContext`, `AgentToolAnswer`, `AgentApproval` | type | The hooks, what they get, and the answers of `beforeTool` and of approvals. |
| `AgentLimits`, `AgentState`, `AgentStatus`, `AgentPendingCall`, `AgentError`, `AgentEvent` | type | The [limits of a run](ai.md#limits-of-a-run), its [state](ai.md#the-state-of-a-run), and its [events](ai.md#events-of-a-run). |
| `ChatModel`, `CommandsPort`, `CommandInfoLike`, `CommandToolOptions` | type | A model, which a chat client is, and the port and options of `commandTools()`. |
| `AgentHost`, `AgentHostOptions`, `AgentPort`, `AgentStore`, `AgentInfo` | type | The host, its options, its port, its store, and what it tells about a run, as [The agent connector](ai.md#the-agent-connector) has them. |

### Errors and extensions

| Export | Kind | What it is |
|---|---|---|
| `readError(api, body, status?)`, `writeError(api, error)` | function | Read a vendor's error body into the error form, and write one with its status. |
| `aiError(error)` | function | A `RackError` with the code `AI_VENDOR`, which a provider throws for a vendor's error. |
| `dropExtensions(form, keep?)` | function | A copy of a form without its extension fields, except those that `keep` accepts. |
| `AiErrorSchema` | constant | The schema of the error form. |
| `AiError`, `AiErrorType` | type | The error form, and its types. |
| `Extensions`, `VendorItem`, `Media` | type | What the forms share. |
| `Unmapped`, `Fallback`, `FallbackAnswer`, `WriteOptions` | type | An item without an equivalent, the fallback that settles it, its answers, and the options of every writer. |

### The container and server-sent events

| Export | Kind | What it is |
|---|---|---|
| `pack(kind, value, limits?)`, `unpack(bytes, kind?, limits?)` | function | A value of a form as a MessagePack envelope, and back, checked against its kind's schema. |
| `packStream(kind, limits?)`, `unpackStream(kind?, limits?)` | function | `TransformStream`s of envelopes, one after another. |
| `readSse(options?)`, `writeSse()`, `formatSse(event)` | function | Server-sent events from bytes, to bytes, and one event as text. |
| `SseReader` | class | A reader of server-sent events, to push bytes into. |
| `AiKind` | type | A kind of the container, such as `"chat.request"`. |
| `CodecLimits` | type | The bounds of the container: `maxBytes` and `maxDepth`. |
| `SseEvent`, `SseReadOptions` | type | An event, and the options of reading. |

## racku/racks

The two devices that connect racks. See [Connected racks](../guides/connected-racks.md).

| Export | Kind | What it is |
|---|---|---|
| `rackSwitch(spec)` | function | Makes a switch, the default export of a device file: a device that offers the ports of its needs to other racks. |
| `uplink(spec)` | function | Makes an uplink, the default export of a device file: a device that provides ports which a switch offers in another rack, and the port `uplink`. |
| `Uplink` | constant | `uplink/v1`, the connector of the port `uplink`: `state`, which says how the connection is, and the event `changed`. See [Watching the connection](../guides/connected-racks.md#watching-the-connection). |
| `SwitchSpec` | type | What `rackSwitch()` takes: the `model`, and the `needs`, which are connectors, without `own()`, `patched()`, or `every()`. |
| `UplinkSpec` | type | What `uplink()` takes: the `model`, and the ports that it `provides`, none of them named `uplink`. |

The manifest configures both. A `config` that doesn't fit fails the device's start with `RACK_INVALID_CONFIG`.

| Field of a switch | Default | Meaning |
|---|---|---|
| `port` | required | 0 to 65 535. 0, such as in a test, picks a free port, which the switch keeps until its rack stops, and which `status()` and the log's `listening` entry show. |
| `hostname` | `127.0.0.1` | The address to listen on. Without `tls`, it has to be a loopback address itself, such as `127.0.0.1` or `::1`. |
| `tls` | none | `{ cert, key }`: paths of PEM files, relative to the base directory. |
| `token` | required | The secret of at least 32 characters that the switch and its uplinks share. |

| Field of an uplink | Default | Meaning |
|---|---|---|
| `url` | required | Where the switch is: a `wss:` URL, or a `ws:` URL with a loopback address itself, such as `ws://127.0.0.1:7000/`. It has no user, no password, and no fragment. |
| `ca` | none | The path of a PEM file, relative to the base directory, with the certificates that the uplink trusts in place of the authorities that Bun knows. |
| `wait` | 15 000 ms | How long calls wait for a connection, from the moment at which the last one broke, or the uplink started. 0 has them fail at once. |
| `token` | required | The token of the switch. |
