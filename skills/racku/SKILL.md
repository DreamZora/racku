---
name: racku
description: Build, test, and change apps on racku, the Bun framework whose apps are hot-swappable devices mounted in a rack. Use when an app depends on racku, to write connectors, devices, or rack manifests, to test a device on the bench, to run a rack with `rack start` or `rack dev`, to connect two racks, or to read what a running rack reports.
---

# racku

An app on racku is made of **devices**: modules of one file each, which the **rack**, one Bun process, runs in Workers of their own. Devices talk to each other only through the rack's **backplane**, by **connectors**, contracts with schemas, and the rack can replace any device while the others keep serving.

The documentation ships with the package, and this skill names each document by its path in the app's directory: `node_modules/racku/README.md`, and the map of the rest, `node_modules/racku/docs/README.md`. A `#` after a path names a section, by the anchor of its heading. Read `node_modules/racku/docs/getting-started.md` first: it builds a whole app in a few steps. `node_modules/racku/docs/concepts.md` explains each part of a rack.

## The workflow of an app

1. **Add racku** in the app's directory, once its `package.json` exists. racku isn't on npm yet, so it comes from its repository through git, at the tag of its newest version: `bun add git+https://github.com/DreamZora/racku.git#v1.2.0 valibot`. In a directory without a `package.json`, `bun add` changes the nearest one above it, another project's, without a warning. For a commit that isn't released yet, racku comes the same way, at that commit. Once racku is installed, `node_modules/racku/docs/getting-started.md#add-racku` says more.
2. **Define the connectors** between the devices, with a schema for every input, output, and event: `node_modules/racku/docs/guides/connectors.md`.
3. **Write the devices**, one file each, which provide some connectors and need others: `node_modules/racku/docs/guides/devices.md`.
4. **Mount them in a rack**, in a manifest, `rack.ts` by default: by hand in slots, or scanned from directories: `node_modules/racku/docs/guides/racks.md`.
5. **Test each device on the bench**, with a stub for each of its needs: `node_modules/racku/docs/guides/testing.md`.
6. **Run the rack** with `rack dev` while you work, which replaces the devices whose files change, and with `rack start` otherwise: `node_modules/racku/docs/guides/running.md`.
7. **Look at what it reports**: `status()`, `metrics()`, `history()`, `events()`, and the log, also through `rack ctl`, or in the browser with `rack dashboard`: `node_modules/racku/docs/guides/managing.md` and `node_modules/racku/docs/reference/reports.md`.

## Rules that keep devices swappable

- A device never imports another device, and never holds another device's objects. It calls the ports it needs, through `ctx.ports`, and the rack wires them: `node_modules/racku/docs/guides/devices.md#the-context`.
- A device may need only devices in lower slots: the rack starts devices from the bottom up and stops them from the top down. A lower device tells an upper one about changes with events: `node_modules/racku/docs/concepts.md#the-gravity-rule`.
- Data between devices must survive `structuredClone`: no functions, and class instances arrive as plain objects. Errors cross as `RackError` codes: `node_modules/racku/docs/guides/devices.md#data-and-errors`.
- Background work, such as timers and work loops, starts in `activate` and stops in `deactivate`, not in `powerOn`, since during a swap the old and the new instance briefly run side by side. After `deactivate`, an instance still finishes its calls and takes the events that have come to it, so what these leave for later, such as the rest of a batch, belongs in `powerOff`, as its last step: `node_modules/racku/docs/guides/devices.md#hooks`.
- In-memory state lives in the device file's module variables, which belong to one instance, since each instance runs in a Worker of its own: `node_modules/racku/docs/guides/devices.md#a-device-file`. It reaches a new instance only through `snapshot` and `restore`, and only in a swap; a crash or a restart starts the device without it. Keep state that matters in a storage device: `node_modules/racku/docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts` and `node_modules/racku/docs/guides/faults.md#crashes`.
- A device that must never run twice at once, such as one that holds a file or a lock, declares `swap: "cold"`: `node_modules/racku/docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts`.
- Device files import the framework as `racku`, `racku/std`, `racku/ai`, and `racku/racks`, tests as `racku/bench` too, and the app declares its dependencies in its `package.json`, so that firmware keeps them outside the bundle: `node_modules/racku/docs/concepts.md#firmware`.
- AI models sit behind the AI device: `aiDevice()` provides `ai-chat/v1`, `ai-generation/v1`, and `ai-decision/v1`, and holds no setting, so each device that needs a model holds its vendor's setting, `{ api, url?, key?, model? }`, in a client such as `chatClient(ctx.ports.ai, setting)`, which passes it with every call, and switches vendors and keys with `use()`. `sendChat` and the other request functions send to a vendor without the device. An agent device runs `agent()` with a chat client as its model and `agentHost()`, starting it in `activate` and stopping it in `deactivate`, passes its `snapshot` and `restore` on, declares `swap: "cold"`, so that the calls that come while its runs stop wait for the next instance, and offers nothing else; a device above it makes a call again that fails with the reason `stopped`: `node_modules/racku/docs/guides/ai.md`.
- A device reaches one in another rack, on the same machine or another, through two devices of `racku/racks`: `rackSwitch()` offers ports of its rack, and `uplink()` provides them in the other rack, where devices need them like the ports of any device. Devices that belong together stay in one rack; a second one is for another machine, or for what starts, updates, or is trusted apart: `node_modules/racku/docs/guides/connected-racks.md`.
- Plugins of an app are devices in a hot-plug directory, which start on their own and come and go with their files. A host reaches them with `every(connector)`, calls the extension points that they provide, and discovers their own calls through `commands/v1`; nothing registers by a call: `node_modules/racku/docs/guides/hotplug.md`.

## Pitfalls

- **A call to an RPC member without input** still passes its input: `ctx.ports.notes.list(undefined)`. The context's port functions take the input first: `node_modules/racku/docs/guides/devices.md#the-context`.
- **Several providers of one connector below a need** fail the rack's start. A manifest placed by hand picks one with a patch, and a scanned rack with `use`: `node_modules/racku/docs/guides/racks.md#placing-devices-by-hand` and `node_modules/racku/docs/guides/racks.md#shared-instances-and-own-copies`.
- **`bun run rack …` runs `rack.ts`**, the manifest, rather than the `rack` command, and prints nothing. Run the command through the scripts of `package.json`, such as `bun run start`: `node_modules/racku/docs/guides/running.md#running-a-rack-from-another-program`.
- **Every file in a scanned directory** must default-export a device; helpers go in files or folders whose names start with `_`: `node_modules/racku/docs/guides/racks.md#scanned-racks`.
- **A scanned rack under `rack start`** follows its plan file, and refuses to start when the plan no longer fits; `rack plan --write` updates it: `node_modules/racku/docs/guides/racks.md#the-plan-file`.
- **A rack whose devices follow a data file**, such as one device for each entry of a list, runs from a program of the app's own, which calls `reload(manifest)` when the file changes: `rack start` and `rack dev` don't read the manifest again when a file it reads changes: `node_modules/racku/docs/guides/running.md#a-layout-that-follows-data`.
- **An event that a new instance emits before its `activate` is dropped**, such as one from `powerOn` during a swap. From `activate` on, each reaches the devices in service that subscribe to it, also across swaps of the device and of theirs, but for what an instance emits in `powerOff` once it has handed its state over in a hot swap. So a device says in `deactivate` that it goes: `node_modules/racku/docs/guides/updates.md#what-a-hot-swap-hands-over`.
- **`ctx.serve()` works in `powerOn` only**, and the listener binds once the instance goes into service: `node_modules/racku/docs/guides/listeners.md#swaps-and-faults`.
- **A response body of 15 KiB or more**, from a listener's handler that answers after an `await`, goes out faster and with its `Content-Length` through `wholeResponse()`: `node_modules/racku/docs/guides/listeners.md#bodies-in-memory`.
- **A large file** goes out with its `Content-Length`, from disk, through `fileResponse()`, also through the HTTP panel, where a body in memory of 1 MiB or more, and any stream, goes out chunked: `node_modules/racku/docs/guides/listeners.md#files` and `node_modules/racku/docs/guides/http.md#requests`.
- **Listeners and the HTTP panel listen on `127.0.0.1`** unless their `hostname` says otherwise: `node_modules/racku/docs/guides/listeners.md#opening-a-listener` and `node_modules/racku/docs/guides/http.md#configuration`. For every address of the machine, name `0.0.0.0`, not `::`, on macOS and Windows: `node_modules/racku/docs/guides/listeners.md#other-programs-and-the-port`.
- **Any web page can send requests to `127.0.0.1`**, and browsers apply no CORS to WebSockets, so a device that answers HTTP, through the HTTP panel or a listener of its own, checks the `Origin` of WebSocket upgrades and of requests that change state: `node_modules/racku/docs/guides/http.md#websocket` and `node_modules/racku/docs/guides/listeners.md#opening-a-listener`.
- **A hot swap of the device behind the HTTP panel keeps its WebSockets open**, but the new instance knows them only when the old one hands them over, with `handler.list()` in `snapshot` and `handler.restore()` in `restore`; otherwise their next message closes them: `node_modules/racku/docs/guides/http.md#websocket`.
- **A fix for a device that hangs is applied like every other change.** Its hot swap goes on with the new instance once the watchdog has ended the old one, 10 to 12.5 s after it began to hang by default, and its callers wait for the new one. The state and the calls that the old one had are lost. So a device needs neither `swap: "cold"` nor a short `hookTimeout` for that: `node_modules/racku/docs/guides/updates.md#the-swap-sequence`. Only a `sled` device that native code holds refuses changes until its thread ends, so put a library that can hang in a `chassis` device.
- **A call to another rack that fails with `RACK_LINK_DOWN` may have run**, and nobody makes it again but its caller. So a call that changes something carries a name, such as an order's id, by which its provider runs it once: `node_modules/racku/docs/guides/connected-racks.md#without-a-connection`. While there is no connection, calls wait for up to 15 s first, so a device doesn't call another rack in `powerOn`, where its own rack's start would wait and fail with it.
- **A copy of another rack's data, kept up to date by its events,** is read anew when `eventsSince` of the uplink's port `uplink` changes, since events went missing: `node_modules/racku/docs/guides/connected-racks.md#keeping-a-copy`.
- **The token of two racks** is random, from the command in the guide, and comes from the environment or a file, never from the repository. Beyond loopback, both need TLS, which a certificate of one's own gives: `node_modules/racku/docs/guides/connected-racks.md#the-token` and `node_modules/racku/docs/guides/connected-racks.md#beyond-one-machine`.
- **Calls between two racks go one way**, and events the other: nothing stops a call that comes back to the rack that made it, and goes round: `node_modules/racku/docs/guides/connected-racks.md#several-racks`.
- **Every call times out**, after 30 s by default, and every queue between devices is bounded; work beyond a bound fails with `RACK_OVERLOADED`: `node_modules/racku/docs/reference/limits.md`.
- **The rack's timeouts and limits** go into the manifest's `options`, such as `options: { watchdog: 30_000, callTimeout: 45_000 }` for a device that blocks its event loop for longer than 10 s, not into a script that starts the rack. They change only with a restart: `rack dev` refuses an edit of them, and applies nothing until it's taken back: `node_modules/racku/docs/guides/racks.md#options-that-tune-the-rack`.
- **A device's own error codes** must not start with `RACK_`, except `RACK_OVERLOADED` for a limit of its own: `node_modules/racku/docs/guides/devices.md#data-and-errors`.
- **Each Worker gets a copy of `process.env`** as it is when the Worker starts: `node_modules/racku/docs/guides/devices.md#the-environment`.
- **A device neither posts nor listens on its Worker's own channel**, with `self.postMessage`, `self.onmessage`, or `parentPort`, which racku doesn't use, and leaves alone the built-ins that racku's Worker host uses in the same Worker, such as `EventTarget.prototype.addEventListener` and the methods of `MessagePort.prototype`: `node_modules/racku/docs/guides/devices.md#a-worker-shared-with-racku`.
- **Native code that crashes takes the whole rack down**, and native code that blocks can't be stopped. A device that uses a native extension, a library through `bun:ffi`, or hardware runs in a child process of its own with the form `chassis`: `slot("./devices/scanner.ts", { form: "chassis" })`, or its path in `chassis` in a scanned manifest. The other devices stay `sled`, the default, whose calls are faster: `node_modules/racku/docs/guides/faults.md#faults-in-native-code`.
- **A `chassis` device shares no memory** with other devices: a `SharedArrayBuffer`, a `Blob`, or a `File` fails the call that carries it, and a moved buffer is copied. Data of hundreds of megabytes goes as a stream, since a large message holds up the device's watchdogs: `node_modules/racku/docs/guides/data.md#what-crosses-a-process`.
- **A `chassis` device opens a terminal**, such as a serial port, with `O_NOCTTY`, or an interrupt on the line ends the programs that the device started. Those end with its instance too, unless it starts them `detached`, and on Windows even then: `node_modules/racku/docs/guides/running.md#the-processes-of-chassis-devices`.

## Where to look

| Question | Document |
|---|---|
| What does each part of a rack do? | `node_modules/racku/docs/concepts.md` |
| Why does racku work this way? | `node_modules/racku/docs/design.md` |
| How do I write a device, its hooks, its state, its background work? | `node_modules/racku/docs/guides/devices.md` |
| How do I move large binary data, or stream bytes? | `node_modules/racku/docs/guides/data.md` |
| How does a device serve HTTP or WebSocket itself? | `node_modules/racku/docs/guides/listeners.md` |
| How do I route HTTP and WebSocket to devices? | `node_modules/racku/docs/guides/http.md` |
| How do I store data? | `node_modules/racku/docs/guides/storage.md` |
| How do I call or serve AI models, convert between vendors' APIs, or run an agent that calls tools? | `node_modules/racku/docs/guides/ai.md` and `node_modules/racku/docs/reference/ai.md` |
| What happens when a device crashes, hangs, or falls behind? | `node_modules/racku/docs/guides/faults.md` |
| How do I keep a device's native code from taking the rack down? | `node_modules/racku/docs/guides/faults.md#faults-in-native-code` |
| How do swaps, reloads, fallback, and rollback work? | `node_modules/racku/docs/guides/updates.md` |
| How do a running rack's devices follow data, such as one per entry of a file? | `node_modules/racku/docs/guides/running.md#a-layout-that-follows-data` |
| How does a device use one of another rack, on this machine or another? | `node_modules/racku/docs/guides/connected-racks.md` |
| How do I ship the app as one executable, and replace a device in it with a file? | `node_modules/racku/docs/guides/running.md#a-rack-in-one-executable` |
| Which exports, options, and types are there? | `node_modules/racku/docs/reference/api.md` |
| Which commands, flags, and environment variables does `rack` take? | `node_modules/racku/docs/reference/cli.md` |
| What does an error code mean? | `node_modules/racku/docs/reference/errors.md` |
| What are the bounds, timeouts, and defaults? | `node_modules/racku/docs/reference/limits.md` |
