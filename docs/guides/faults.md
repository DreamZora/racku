# Faults and overload

The options that this guide names, `watchdog`, `hookTimeout`, `drainTimeout`, `queueLimit`, and `logLimit`, stand in the manifest's `options`, as [Options that tune the rack](racks.md#options-that-tune-the-rack) describes, or go to `start()`.

## Crashes

When a device crashes (an uncaught exception, an unhandled rejection, or `process.exit`, and for a [`chassis` device](#faults-in-native-code) also a crash in native code), its calls in flight fail with `RACK_DEVICE_FAULT` and the rack resets it from the same firmware. Calls during the reset fail with `RACK_LINK_DOWN`; when a change is replacing the device already, they [wait for the new instance](updates.md#the-swap-sequence) instead. In-memory state does not survive a reset, so keep state that matters in a storage device. A test makes a device crash on purpose with `injectFault()`, as [Crashes and hangs](testing.md#crashes-and-hangs) describes. After more than 3 crashes within 60 seconds, the slot is marked `faulted` until a swap succeeds. When a device's longest watchdog timeout is longer than 15 seconds, the window is four times that timeout instead, so a device that hangs after every reset reaches the limit too.

A new instance can crash right after its hot swap, while the old one still [finishes its calls](updates.md#the-swap-sequence). The device then starts again at once, beside the old instance, whose calls go on. When that start fails, or its instance crashes too, though all that the device uses runs, the next one waits until the old instance has ended, since that one can hold what only one instance can have, such as a lock. That takes `drainTimeout` at the longest, and `hookTimeout` each for its `powerOff` and for the end of its thread. The log then says `<device> waits for its old instance to end before it starts again`. Firmware that declares `swap: "cold"` always waits so, and so does the [fallback](updates.md#fallback) after an update that changed a contract between devices, whether several go back or one alone. An update of the device comes only once the old instance has ended, as after every hot swap.

A device can also be down because another one is, such as when `powerOn` calls a device that crashed about the same time:

- **At once, then once the others run.** The first start after a crash comes at once, whatever else is down, so a device that can start without its provider serves again at once. When that start fails while a device that it uses is down, or the instance that started without that one crashes too, the next one waits until that device runs again. The log then says `<device> waits for <devices> before it starts again`.
- **What a device uses** are the providers of its needs, the devices that its every needs reach, and what each of these uses in turn, since a call to that one can fail for want of it. A device that is `faulted` isn't among them, since nothing brings it back by itself.
- **What counts.** A crash, or a start that fails, counts towards the limit only when each device that the failed one uses has been up since that one last failed, or came into the rack. Otherwise the fault can be the other device's, and the crash of that one counts for it. So once the others run again, the first failure is still free, and the next one counts. One that uses the failed device in turn doesn't excuse it.
- **What ends the wait.** The device starts again once none of the devices that it uses is down any more: each of them runs, is `faulted`, or has left the rack, or a need has another provider by then. It also waits for a reload that is still to replace it, to turn one of its needs to another provider, or to bring the port that one of them is to use. When all that takes longer than `hookTimeout`, 30 s by default, the device tries again all the same, and waits anew when that fails.
- **Meanwhile,** its slot is `resetting`, with the last failure as its error. An update of the device, such as a swap, a restart, or a reload of its changed file, replaces it at once, and an unplug takes it out of the rack. Right after a hot swap, each of these comes only once the old instance has ended. When its new instance doesn't start either, the device waits on with the firmware that it had.
- **Devices that need each other in a circle,** as a fallback or an update that failed in part can leave them, start one at a time, once none of them waits for a device outside the circle: first one of which a provider has come back since its last start began, of several the one that lacks the fewest others, and then the one whose last crash or failed start came first. When it fails again, it goes behind the others. Their failures count, unless a device outside the circle was down since the one before.

## Hangs and watchdogs

A device can hang without crashing: its event loop stays blocked, or one of its work loops stops making progress. Watchdogs catch both.

- **The event-loop watchdog.** Every device has one, which its Worker host feeds from a timer. If the device's event loop stays blocked for `watchdog` milliseconds, 10 000 by default, the watchdog bites. A device that only has much to do isn't taken for one that hangs: after 10 ms of calls in a row, or a single call that takes longer, its event loop turns before the next one, however many wait.
- **Device watchdogs.** In `activate`, a device arms a watchdog for each work loop it wants watched, and feeds it from that loop:

  ```ts
  activate(ctx, scope) {
    const dog = scope.watchdog(5_000, "poller");
    void (async () => {
      while (!scope.signal.aborted) {
        await pollOnce(ctx);
        dog.feed();
      }
    })();
  },
  ```

  - `scope.watchdog(ms, name?)` bites when `feed()` isn't called for `ms` milliseconds, at least 1 000. `name` defaults to `watchdog 1`, `watchdog 2`, and so on.
  - `cancel()` disarms the watchdog, and `deactivate` disarms them all. A device can have 16 armed at once.
  - A device can arm one for each job, and cancel it as the job ends. The rack hears at once of the first 100 that an instance arms in a second, and of a later one as that second ends. So such a one appears in `status()`, and bites, up to 1 s later, and counts only then for the window of the [crash limit](#crashes). While the device blocks its event loop, the rack may not hear of it, so only the watchdogs that it knows already are sure to bite. A device that arms so many, and whose blocks have to be caught sooner than the event-loop watchdog catches them, arms one more as it starts, and feeds it from a timer:

    ```ts
    const loop = scope.watchdog(1_000, "loop");
    scope.every(250, () => loop.feed());
    ```

- **What a bite does.** A watchdog bites between 1 and 1.25 times its timeout after its last feed.
  - The device's calls in flight fail with `RACK_DEVICE_FAULT`, and the rack resets the device as after a crash, or falls back to its known-good firmware during probation. Bites count toward the crash limit as [crashes](#crashes) do.
  - The slot's error names the watchdog in its `data`: `{ watchdog: "poller", timeout: 5000 }`, or `{ watchdog: "event loop", timeout: 10000 }`.
- **Hangs in native code.** A device blocked inside native code, such as a long SQLite query or a blocking file read, stops only when that call returns. If its thread hasn't stopped within `hookTimeout` of the bite, the thread is stuck, and the slot is `faulted` until the thread stops and a swap or restart succeeds, unless a hot swap was under way, as [Stuck threads](#stuck-threads) describes. A [`chassis` device](#faults-in-native-code) leaves no such thread: the rack kills its process, and resets the device.
- **Large messages of a `chassis` device.** The device's process reports every 100 ms that its loops run, and a report waits while a message crosses to or from the device. So a message that takes longer to cross than a watchdog's timeout makes the watchdog bite, though nothing hangs. Send large data as a stream, or raise the timeout, as [What crosses a process](data.md#what-crosses-a-process) describes.
- **When watchdogs watch.** The event-loop watchdog watches from the end of the first `activate` until the instance ends, also while a change or a stop waits for the instance to finish its calls. It leaves out the hooks, which `hookTimeout` bounds instead, so a `deactivate` or a `snapshot` may block the event loop for longer. The watchdogs that a device arms watch until it begins its `deactivate`, which disarms them.
- **Turning them off.** `watchdog: 0`, or `--no-watchdog` for `rack start` and `rack dev`, turns off every watchdog, for example while a debugger holds devices at breakpoints. Raise `watchdog` instead for devices with long synchronous work, such as large SQLite queries, and with it the timeouts that [Options that tune the rack](racks.md#options-that-tune-the-rack) names.
- **Observing them.** `status()` lists each device's `watchdogs`, the event loop's first, with their `name`, `timeout`, and `lastFed`. `metrics()` reports each device's event-loop delay as `loop: { delayMs, maxDelayMs }`, the delay of the last tick of the event-loop watchdog's timer and the largest since the instance booted.
- **What they can't see.** The event-loop watchdog reads a counter that the device's Worker shares with the rack. Code of the device that replaces the built-ins that racku uses in its Worker can reach that counter, and feed it from a thread of its own, which hides a hang of the device's event loop, as [A Worker shared with racku](devices.md#a-worker-shared-with-racku) says.

## Stuck threads

Wherever the rack stops an instance, in a swap, restart, rollback, unplug, reset, watchdog bite, or `stop()`, it does so in the same way: it ends the instance's Worker, and waits up to `hookTimeout` for the Worker's thread to stop. For a [`chassis` device](#faults-in-native-code), it kills the instance's process, and waits as long for the process to end.

- **Unanswered hooks.** While an instance stops, a hook that it doesn't answer within `hookTimeout` is its last. Its calls in flight fail with `RACK_DEVICE_FAULT`, and the rack ends it without waiting for its calls to drain or sending it `snapshot` or `powerOff`.
- **Stuck threads.** A thread blocked inside native code, such as a long SQLite query or a blocking file read, stops only when that call returns. One that hasn't stopped within `hookTimeout` of its termination is stuck. The rack logs it, emits a `fault` event, and lists it among the device's `stuck` threads in `status()`, with its `firmware` and `since`, when the rack terminated it. When the thread stops, the rack logs that too.
- **Stuck processes.** A killed process ends at once, also inside a native call, unless the system can't end it, such as one in uninterruptible sleep. A `chassis` device is stuck when its process, or on Linux and macOS a program that it started, still runs `hookTimeout` after the kill, and `status()` lists it in the same way, with its process id, `pid`.
- **A hot swap that is under way goes on** beside a stuck thread, so that the device serves again: it waits `hookTimeout` for the thread, and then the new instance activates. It fails, and the slot is `faulted`, only when the thread is stuck before the new instance begins its `powerOn`, or holds a port that the new instance needs alone, as [Listeners](listeners.md#other-programs-and-the-port) says. When the new instance crashes while the thread is still stuck, the slot is `faulted` too.
- **No other instance.** While a thread or a process of a device is stuck, no further instance of the device starts:
  - `swap()`, `restart()`, `rollback()`, and `reload()` fail with `RACK_SWAP_REJECTED` for the device.
  - A cold swap or restart whose old instance gets stuck fails with `RACK_DEVICE_FAULT`, and the slot is `faulted`.
  - A reset, after a crash or a watchdog bite, leaves the slot `faulted` instead.
  - `unplug()` fails with `RACK_DEVICE_FAULT`, and the device stays in the rack, `faulted`.

  Once the thread stops, or the process ends, a swap or restart brings the device back, and `unplug()` removes it.
- **Firmware that gets stuck loading.** If a device file's top-level code gets stuck in native code while the rack loads it, the operation fails, and the rack doesn't load that firmware again until the thread stops.
- **Limits.** Only a restart of the rack reclaims a thread whose native call never returns. `stop()` waits for the threads of all devices together, so a stuck thread delays it by one `hookTimeout` at most.

## Faults in native code

By default, each instance of a device runs in a Worker of the rack's process, the form `sled`. A Worker keeps the faults of JavaScript in the device. Two faults of native code, such as a native extension or a library that the device calls through `bun:ffi`, reach past it:

- **A crash in native code**, such as a segmentation fault or a call of `abort()`, ends the rack's process, and every device with it.
- **A hang in native code** holds the device's thread until the call returns, and the device can't start again before that, as [Stuck threads](#stuck-threads) describes.

A device of the form `chassis` keeps both to itself. Each of its instances runs in a child process of its own, which the rack can end at any moment:

- **After a crash,** the rack resets the device, or falls back during probation, as after any [crash](#crashes), and the other devices serve on. A crash that an input causes counts like any other: one during probation takes an update back, and more than 3 within 60 seconds leave the device `faulted`, for every input. So when inputs come from outside, such as uploaded files, find the ones that end the device, and don't send them again, as [Inputs that end a device](#inputs-that-end-a-device) shows.
- **After a hang,** the watchdog bites, the rack kills the process, and the device starts again, with its new firmware when a change is under way.
- **While the device's file loads,** a crash in its native code fails only the start, the swap, or the plug that loads it, since the rack reads the file in a child process too.
- **The programs that the device starts** end with its instance, also after a crash, where those of a `sled` device run on. [The processes of chassis devices](running.md#the-processes-of-chassis-devices) gives the exceptions.
- **The log names the process and the device:** `process 4711 ended by SIGSEGV`, then `scanner crashed: process 4711 ended by SIGSEGV`, or on Windows an exit code, such as `exited with code 0xC0000005`. Bun may write a report of its own before that, to the standard error that the process shares with the rack: `panic: Segmentation fault at address 0x0`, and `oh no: Bun has crashed. This indicates a bug in Bun, not your code.` It says so of every such crash, also of one in a library that the device calls, and names no device.

The manifest declares the form. The device's file stays the same, and so do its swaps, state handovers, streams, and listeners:

```ts
// In rack.ts: the driver of the scanner is native code.
slots: {
  1: sqlite({ path: "data/app.db" }),
  2: slot("./devices/scanner.ts", { form: "chassis" }),
},
```

[Racks](racks.md#placing-devices-by-hand) describes the option, which the standard devices take too, and the `chassis` paths of a scanned rack. [The bench](testing.md#the-bench) takes it as well, so a test can crash the device and run on.

The event-loop watchdog gives every device the same `watchdog` milliseconds. A device that is to be caught sooner in its native code arms a [watchdog of its own](#hangs-and-watchdogs) as it starts, and feeds it from a timer, which doesn't run while a native call holds the device's thread:

```ts
// In devices/scanner.ts: no scan takes longer than 2 s.
activate(_ctx, scope) {
  const scans = scope.watchdog(3_000, "scans");
  scope.every(500, () => scans.feed());
},
```

Its timeout is at least 1 000 ms. It watches until the device begins its `deactivate`, also while a change waits for that, but not after it, and not under `watchdog: 0`. The code of the device arms it, so only a device that the app writes can have one: no standard device does. For a device that may block for longer than the others, raise `watchdog` instead.

- **When to use `chassis`:** for a device whose native code can crash or block, such as one with a native extension, one that calls a library through `bun:ffi`, one that drives hardware, or a database whose queries can outlast the watchdog.
- **When to keep `sled`:** for every other device, and for devices that [share memory](data.md#sharing-buffers), which no two processes do.
- **What `chassis` costs:** a process for each instance, and a longer way for each call. On a Linux workstation with Bun 1.4.4, the process took about 10 MiB of memory and about 20 ms more to start, and a call of 1 KiB took 62 µs there and back, where one between two Workers took 16 µs. Data is always copied, and a few kinds of values can't cross, as [What crosses a process](data.md#what-crosses-a-process) lists.
- **What `chassis` doesn't do:** it contains faults, not access. The process runs as the rack's user, with the rack's environment and files, and reaches what every device reaches, so its code must be as trusted. Nor does it limit memory: a device that uses up the machine's memory takes it from the rack too.

[Chassis devices](../reference/limits.md#chassis-devices) lists the form's bounds, what the process gets of the rack's environment, and how to debug such a device.

## Inputs that end a device

An input that comes from outside, such as an uploaded image, can crash or hang a device's native code, and does so again each time it comes. A failed call doesn't say whether the device had begun with it: when the device ends, every call that it has fails with `RACK_DEVICE_FAULT`, those that waited behind the one that did it too. So let a single device call the native one, with one call at a time:

```ts
// In the device that calls the scanner: each call waits until the one before it has ended.
let last: Promise<unknown> = Promise.resolve();

function scan(ctx: Context, image: Uint8Array<ArrayBuffer>): Promise<string> {
  const result = last.then(() => ctx.ports.scanner.scan(image, { timeout: 15_000 }));
  last = result.catch(() => {});
  return result;
}
```

- **`RACK_DEVICE_FAULT`** then blames the input of its own call. Keep the input's hash, and refuse the input the next time.
- **The timeout** is longer than the event-loop watchdog takes to bite, at most 1.25 times `watchdog`, which is 12.5 s by default. So a hang fails its call with `RACK_DEVICE_FAULT` too. When the manifest raises `watchdog`, this timeout goes up with it, such as past 37.5 s for `watchdog: 30_000`. With a shorter one, a hang fails its own call with `RACK_TIMEOUT`, and the next one, whose input can be good, with `RACK_DEVICE_FAULT`.
- **Other codes of the rack** don't blame the input, and the caller can send it again: `RACK_LINK_DOWN` comes while the device starts again, and `RACK_TIMEOUT` when a swap held the call up.
- **An exception in the device's own code** also fails its call with `RACK_DEVICE_FAULT`, though the device runs on, unless it's a `RackError`. So have the device refuse an input with a [code of its own](devices.md#data-and-errors).

## Overload

A device that falls behind can't take the rack down with it: every backlog between devices has a limit, and what goes beyond the limit fails at once.

- **Calls.** A need has at most `queueLimit` calls unfinished, 10 000 by default: calls on their way, being served, and held while the provider swaps.
  - Calls that timed out or were cancelled count too until the provider has taken them, which it can't while its event loop is blocked.
  - Calls from outside the rack, through `call()`, are counted per device the same way. The HTTP panel's calls are calls of its needs, bounded as any.
  - A call beyond the limit fails at once with `RACK_OVERLOADED`, without reaching the provider. The HTTP panel answers it with 503.
- **Events.** A subscriber that falls `queueLimit` events behind misses the next ones. The provider counts them in `dropped`, and `emit` doesn't fail. Subscribers that keep up get every event, also when the provider is replaced, as [What a hot swap hands over](updates.md#what-a-hot-swap-hands-over) describes. As many events wait in a new instance until it's in service, and as many for a subscriber while it's replaced itself.
- **Expired calls.** A provider doesn't start a call whose deadline passed while the call waited. It answers `RACK_TIMEOUT` at once, so a provider that falls behind spends its time on calls that someone still waits for.
- **Observing it.**
  - A refused call counts under `RACK_OVERLOADED` among the errors of its need in `metrics()`, and an expired call under `RACK_TIMEOUT` among the errors of the provider's member.
  - A refused call from outside the rack counts in the `outside` counters of `metrics()`, under its port and member.
  - `pending`, `active`, and the event-loop delay `loop` show load building up. A call that timed out or was cancelled is finished, so `pending` doesn't count it, also while it still waits at its provider and counts toward `queueLimit`.
- **Log entries.** An instance logs at most `logLimit` entries of each level in each window of 10 seconds, 1 000 by default. The rest are dropped, and the log says so, and how many, as [The log](../reference/reports.md#the-log) describes. Raise the limit in the manifest's `options`, or with `--log-limit` for `rack start` and `rack dev`, for devices whose normal work logs more.
- **Policy stays in devices.** The rack doesn't retry, open circuit breakers, or limit the rate of calls on its own, since whether to retry, wait, or degrade depends on the device. A device can refuse work for a limit of its own, such as a pool of connections, by throwing `RACK_OVERLOADED`; callers and the HTTP panel treat it the same way.
