# Devices

A device is a module in one file, which the rack runs in a Worker of its own. It provides ports that other devices call, and needs ports of the devices below it.

## A device file

A device file default-exports `device({...})`. `powerOn` returns the implementation of every port in `provides`.

```ts
// devices/greeter.ts
import { device } from "racku";
import { Kv } from "racku/std";
import * as v from "valibot";
import { Greeter } from "../connectors.ts";

let greetings = 0;

export default device({
  model: "greeter",
  needs: { cache: Kv },
  provides: { greeter: Greeter },
  config: v.object({ prefix: v.string() }),

  powerOn(ctx) {
    return {
      greeter: {
        async greet({ name }, call) {
          // call.signal aborts when the caller cancels or the call times out.
          await ctx.ports.cache.set({ key: "last", value: name }, { signal: call.signal });
          await ctx.emit.greeter.greeted({ name });
          greetings++;
          return `${ctx.config.prefix} ${name}`;
        },
      },
    };
  },

  // Background tasks start in activate and stop automatically on deactivate.
  activate(ctx, scope) {
    scope.every(60_000, () => ctx.log.info("greetings so far", { greetings }));
  },

  // In-memory state moves to the new instance during a swap or hot reload.
  snapshot: () => ({ greetings }),
  restore(ctx, state) {
    const parsed = v.safeParse(v.object({ greetings: v.number() }), state);
    if (parsed.success) greetings = parsed.output.greetings;
  },
});
```

Each instance of a device runs in a Worker of its own, with its own copy of the device file's modules, so the file's module scope belongs to one instance, as the greeter's `greetings` does. The old and the new instance of a hot swap each have their own, and so does each device that one file makes under several names. Module scope is where the hooks share state: `snapshot` and `restore` get the context, but not what `powerOn` returned or keeps in its closures, so the state they hand over lives in module variables.

A device file runs as firmware, a bundle in `.rack/firmware/`, but its `import.meta.url`, `dir`, `dirname`, `path`, and `filename` keep naming the device file, and those of a helper it imports name the helper. So a device reads a file it ships with next to its source, such as `readFileSync(new URL("./template.html", import.meta.url))`. The build rewrites only those members; `import.meta` used whole, such as when destructured, names the bundle.

The build reads the `tsconfig.json` and the `package.json` closest to the device file, from its directory up to the app's directory, and none above it, so that a directory that holds the app, such as `/tmp`, can't change what a bundle holds. It runs with macros turned off: a device file whose imports include one, `with { type: "macro" }`, fails to build with Bun's "Macros are disabled", since a macro would run in the rack's own process, which runs no device code.

## Hooks

Hooks run in this order: `powerOn` → `selfTest` → `activate` ⇄ `deactivate` → `powerOff`. All but `powerOn` are optional, and `powerOn` is optional too when a device provides nothing. Start timers and other background work in `activate`, not in `powerOn`: during a swap the old and the new instance briefly run side by side.

`deactivate` stops the work that the device starts itself. After it, the instance still finishes its calls and takes the events that have come to it, for up to `drainTimeout`, and `powerOff` runs then. So what an event handler or a call leaves for later, such as the rest of a batch that a timer writes, belongs in `powerOff`, as its last step: in `deactivate`, it would come too soon, and events can still come to their handlers while `powerOff` runs, such as when the device is unplugged. [What a hot swap hands over](updates.md#what-a-hot-swap-hands-over) has the rest.

## The context

The first argument of every hook, `ctx`, provides:

| Member | Purpose |
|---|---|
| `ctx.ports.<need>.<method>(input, { timeout?, signal?, transfer?, streamTimeout? })` | Call a needed connector. For an [every need](hotplug.md#every-needs), `ctx.ports.<need>` lists the devices it reaches, and `get(name)` gives each one's port. |
| `ctx.on.<need>.<event>(handler)` | Subscribe to an event; returns an unsubscribe function. |
| `ctx.emit.<port>.<event>(payload)` | Publish an event on a provided port, from `activate` on. |
| `ctx.serve(options)` | Open a listener, in `powerOn` only; see [Listeners](listeners.md). |
| `ctx.config` | The configuration, validated by the `config` schema. |
| `ctx.log.debug/info/warn/error(message, data?)` | Log through the rack. The device's thread cuts the message to 16 384 characters, its first 16 383 and `…`, and writes `data` as JSON, within 4 096 characters, and cuts longer data, as [The log](../reference/reports.md#the-log) describes. JSON writes an `Error` by its own fields, without its message, so log an error's text, such as `{ error: String(error) }`. An instance logs at most `logLimit` entries of each level in each window of 10 seconds, 1 000 by default, and the log says what it lacks. |
| `ctx.signal` | Aborts after `powerOff`. |
| `ctx.slot`, `ctx.firmware`, `ctx.baseDir` | `{ name, u }`, the firmware hash, and the rack base directory. `u` is the device's slot as this instance started: a change of the rack can move a running device, which `status()` shows. |

A device mounted without a configuration gives its schema `undefined`, which an object schema refuses, even when each of its fields is optional. A device that can do without one gives the whole object a default:

```ts
// In a device file: ctx.config.retries is 3 unless the configuration gives another number.
config: v.optional(v.object({ retries: v.optional(v.number(), 3) }), {}),
```

A helper that takes `ctx` gives it the type `DeviceContext<Needs, Provides, Config>`, from the device's needs, provided ports, and configuration. Declared as constants, they have types to name:

```ts
// In devices/greeter.ts:
const needs = { cache: Kv };
const provides = { greeter: Greeter };
const Config = v.object({ prefix: v.string() });

/** The context of the greeter's hooks, for the helpers that take it. */
type Context = DeviceContext<typeof needs, typeof provides, v.InferOutput<typeof Config>>;

async function greet(ctx: Context, name: string): Promise<string> {
  await ctx.ports.cache.set({ key: "last", value: name });
  await ctx.emit.greeter.greeted({ name });
  return `${ctx.config.prefix} ${name}`;
}

export default device({
  model: "greeter",
  needs,
  provides,
  config: Config,
  powerOn: (ctx) => ({ greeter: { greet: ({ name }) => greet(ctx, name) } }),
});
```

The state that `restore` receives is `unknown`, since an older instance gave it, which may run another version of the device: `restore` checks it with a schema, as the greeter of [A device file](#a-device-file) does. Two more arguments follow:

- **`fromFirmware`,** the version of the firmware that gave the state.
- **`stale`,** whether another instance has gone on from that state since. It's `true` only when a [cold swap](updates.md#hot-swaps-cold-swaps-and-restarts), of the device alone or in a group, fails once the new instance has begun its `activate`: the old firmware then starts again with the snapshot from before, which has nothing of what the new one did. A device to which that matters, such as one that gives out numbers, starts without the state then, or checks it.

## Background work

`activate` also receives `scope`. `scope.every(ms, task)` and `scope.after(ms, task)` schedule timers that stop on `deactivate`, and each returns a function that cancels its timer; `scope.signal` aborts on `deactivate`. Errors thrown by timer tasks and event handlers are logged; they do not crash the device. `scope.watchdog(ms, name?)` arms a watchdog for a work loop, as [Hangs and watchdogs](faults.md#hangs-and-watchdogs) describes.

The delays of `scope.every()` and `scope.after()` have no maximum: one longer than 2 147 483 647 ms, about 24.8 days, such as a task every 30 days, waits in full. A device's own `setTimeout()` and `setInterval()` run such a delay after 1 ms, as Bun's timers do, so a device schedules long delays with `scope`.

## Data and errors

Data that crosses the backplane must survive `structuredClone`: no functions, no class instances. It is copied, unless you move or share binary data as [Binary data](data.md) describes. Throw `new RackError(code, message, data?)` to give callers a code they can branch on. Device codes must not start with `RACK_`, except `RACK_OVERLOADED` for a limit of the device's own, as [Overload](faults.md#overload) describes. Give the errors of one kind one code, and put what differs, such as an id, into their message or data: each counter of [`metrics()`](../reference/reports.md#metrics) keeps only the first 100 codes apart. Any other exception reaches the caller as `RACK_DEVICE_FAULT`.

When a hook throws, the rack's error is `RACK_HOOK_FAILED`. An error that the hook throws with that code keeps its `data`; one of any other code is wrapped, as `{ hook, cause: { code, message } }`, without its data, and the wrap's message, `<device>: <hook> failed: <message>`, holds at most 16 384 characters of the device's message, which `cause.message` holds whole. An operation that the hook fails, such as a swap, rejects with that error, the device's data whole, while `status()` and `history()` hold its reported form: a `bigint` as a string ending in `n`, and at most 4 096 characters, as [Errors in reports](../reference/reports.md#errors-in-reports) describes.

A call through `ctx.ports` that fails rejects with a `RackError`, whether the provider threw it or the rack did, such as `RACK_TIMEOUT`; [Error codes](../reference/errors.md) lists the rack's. It carries the `code`, `message`, and `data` it was thrown with, and `data` is `unknown` until the caller checks it:

```ts
try {
  await ctx.ports.db.run({ sql: "INSERT INTO links (code, url) VALUES (?, ?)", params: [code, url] });
} catch (error) {
  // The sqlite device's SQL_ERROR carries SQLite's own code in its data.
  const data = error instanceof RackError && error.code === "SQL_ERROR" ? error.data : undefined;
  if ((data as { code?: unknown } | undefined)?.code === "SQLITE_CONSTRAINT_UNIQUE") {
    throw new RackError("LINK_TAKEN", `the code ${code} is taken`);
  }
  throw error;
}
```

## The environment

Each Worker receives a copy of `process.env` as it is when the Worker starts. So does the process of a [`chassis` device](faults.md#faults-in-native-code), without the variables of Bun's own options, as [Chassis devices](../reference/limits.md#chassis-devices) lists.

## A Worker shared with racku

A device's code runs in its Worker beside racku's Worker host, which loads the device file, runs its hooks, and carries its calls and events.

- **The Worker's own channel belongs to the device.** The rack talks to the Worker host on a port of its own, which the host takes before the device file loads. So `self.onmessage`, a listener of `message` on the Worker's global, and `parentPort` of `node:worker_threads` get nothing from racku, and a library that takes each message there as one of its own works. Nothing takes what device code or a library posts there: the rack drops it, and logs `dropped a message that the device posted on its Worker's channel` once per instance.
- **Leave alone the built-ins that racku uses.** The Worker host uses the Worker's built-ins after the device file loads, such as `EventTarget.prototype.addEventListener`, the methods of `MessagePort.prototype`, the getter of `MessageEvent.prototype.data`, `Map.prototype.set`, `Atomics`, `Int32Array`, and `structuredClone`, and racku's classes that the device file imports, such as `RackError`. Code that replaces them, or changes `Object.prototype` or `Promise.prototype`, changes what the host does in that Worker. It reaches the host's control port, its data channel, the ends of its links, and the counters that it shares with the rack, so it can read the instance's traffic, send messages that the receivers act on, such as calls past its needs' `queueLimit`, outside their counters, and feed its own watchdogs from a thread of its own, which hides a hang, as [Hangs and watchdogs](faults.md#hangs-and-watchdogs) says. What it sends to another device or to the rack is still checked where it arrives: a malformed message is dropped, with a warning that names its sender, as [The log](../reference/reports.md#the-log) lists, and stops neither. Such code can also dispatch message events on a port that it took, which the device's own host takes as coming from the port's other end. On the control port, the host acts on them, which reaches only the device's own instance. On a link or the data channel, the host drops a malformed one with the warning of a message from the other end, which names the device at the link's other end, or the rack, though neither sent it.
- **racku contains faults, and is no sandbox.** A device's faults stay in its device, but its code is trusted: it shares the rack's process, with its memory, `process.exit`, the environment, and the files, and the process of a [`chassis` device](faults.md#faults-in-native-code) runs as the same user, with the same environment and files. Code that isn't trusted needs a boundary that racku doesn't give, such as a process in a sandbox of the operating system.

## Needs from configuration

`needs` can also be a function of the validated configuration, for a device whose configuration says what it depends on, such as a panel's routes. The rack calls it when the device boots. `patched(connector, address)` wires a need to the port at a `<device>.<port>` address:

```ts
// In a device file whose config is v.object({ stores: v.array(v.string()) }):
needs: (config) =>
  Object.fromEntries(config.stores.map((store) => [store, patched(Kv, `${store}.kv`)])),
```

- **Placed by hand:** a need that `patched()` wires acts as a patch to its address, and a patch in the manifest for the same need wins. Needs without `patched()` are wired as any need.
- **Scanned:** the address names a model, which the plan pulls in and wires the need to. A `use` entry keyed `<model>.<need>` wins, while one keyed by a connector id doesn't change the need. The plan computes the needs from the configuration of the model's shared instance: its entry in `config`, or else its spec's.
- **Failures:** a function that throws, or returns something that isn't needs, fails the device's configuration with `RACK_INVALID_CONFIG`.
- **Changes:** a reload with new configuration replaces the device, whose new instance gets the needs the function computes from it. When that fails, the device keeps its configuration, and its needs with it.
