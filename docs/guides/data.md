# Binary data and streams

Calls and events copy their data from one Worker to the next. For large binary data, a device can move the data or share it instead. What a device of the form `chassis` sends and takes also crosses between two processes, as [What crosses a process](#what-crosses-a-process) describes, and what goes to or from another rack crosses a connection, as [Connected racks](connected-racks.md#what-crosses) describes.

## Moving buffers

**Moving** an `ArrayBuffer` hands its memory to the other side without a copy, and the devices stay fully isolated: the sender's buffer is detached, and every view on it becomes empty. A caller lists the buffers to move in the `transfer` option of the call. A provider passes the buffers of its result to `call.transfer`:

```ts
// In connectors.ts: bytes can move in both directions.
export const Gzip = connector("acme.gzip/v1", {
  compress: rpc(v.object({ bytes: v.instance(Uint8Array) }), v.instance(Uint8Array)),
});

// In the provider's powerOn:
return {
  gzip: {
    compress({ bytes }, call) {
      const packed = Bun.gzipSync(bytes);
      call.transfer(packed.buffer); // the result moves to the caller
      return packed;
    },
  },
};

// In a device that needs Gzip. The call takes data.buffer, so data is empty afterward.
const packed = await ctx.ports.gzip.compress({ bytes: data }, { transfer: [data.buffer] });
```

- **When buffers are taken:** a call takes the buffers in `transfer` as soon as it is made, whatever its outcome. This includes a call that waits while its provider is swapped. A caller therefore cannot retry with the same buffers.
- **Calls from outside the rack:** `rack.call` takes the same option.
- **Invalid lists:** the call fails with `RACK_INVALID_INPUT`, and nothing is detached, when an entry is not an attached `ArrayBuffer`, is a `SharedArrayBuffer`, or appears twice.
- **Results:** the buffers passed to `call.transfer` are gone once the result is sent, even when the call fails. Passing a `SharedArrayBuffer` fails the call with `RACK_INVALID_OUTPUT`.
- **Events:** an event is copied or shared, never moved, because it goes to every subscriber.
- **`chassis` devices:** a buffer that moves to or from a `chassis` device is detached at its sender in the same way, and its bytes are copied into the other process.

## Sharing buffers

**Sharing** a `SharedArrayBuffer` gives every receiver the same memory, so nothing is copied. This works in the input or the result of a call, in an event, and with `rack.call`, and a typed array on a `SharedArrayBuffer` is shared too. Declare such a field with `v.instance(SharedArrayBuffer)`. The devices that share it run `sled`: a `chassis` device's process shares no memory, and a shared buffer to or from it is refused, as [What crosses a process](#what-crosses-a-process) says, and so is one to or from [another rack](connected-racks.md#what-crosses). The rack cannot see or order access to shared memory, so these rules are up to the devices:

- **A shared buffer belongs to the call that carries it.** The caller leaves it alone until the call succeeds. The provider neither keeps it nor uses it after returning.
- **Drop the buffer after a failed call.** After a call fails, times out, or is cancelled, do not reuse the buffer: the provider may still be running and writing to it.
- **Events are read-only.** A shared buffer in an event is read-only for the publisher and for every subscriber.
- **Do not keep a shared buffer as a channel.** Do not exchange data with another device through a kept buffer outside calls and events, such as a ring buffer or `Atomics.wait` and `Atomics.notify`. The backplane cannot hold or switch that traffic during a swap, and the new instance never gets the buffer. `Atomics.wait` also blocks the device's whole Worker.
- **Validate the bytes.** A schema checks that a buffer is there, not what it holds.

## Streams

A call can stream bytes instead of carrying them in one message, in its input, in its result, or both. In device code a stream is a standard `ReadableStream` of `Uint8Array` chunks, which a connector declares with `stream()`:

```ts
// In connectors.ts:
import { connector, rpc, stream } from "racku";
import * as v from "valibot";

export const Files = connector("acme.files/v1", {
  // Input: a name and the bytes to store. Output: the size and the bytes of a stored file.
  put: rpc(v.object({ name: v.string(), bytes: stream() }), v.number()),
  get: rpc(v.string(), v.object({ size: v.number(), bytes: stream() })),
});

// In a device that needs Files:
await ctx.ports.files.put({ name: "a.bin", bytes: Bun.file("a.bin").stream() });
const { bytes } = await ctx.ports.files.get("a.bin");
for await (const chunk of bytes) total += chunk.byteLength;
```

- **Where a stream goes:** a call carries at most one stream in its input and one in its output, as the value itself or as a top-level property of an object. The rack finds the stream by its value, so other schema libraries work too, such as zod's `z.instanceof(ReadableStream)`. A stream nested deeper, a second one, or one in an event payload can't be cloned, and fails as such a value does, with `RACK_INVALID_INPUT` or `RACK_INVALID_OUTPUT`.
- **Flow control:** at most 256 KiB of a stream is in flight. The sending side reads its source only as fast as the reader takes chunks, so a slow reader slows the source. Each chunk is copied once and travels in pieces of at most 1 MiB, so the reader may get a large chunk as several pieces. A source keeps its buffers and may write into them again.
- **Timeouts:** a call whose input carries a stream times out from the end of that stream, so an upload doesn't time out while its bytes still move. Its provider sees `call.deadline` as `Infinity`. A stream fails with `RACK_TIMEOUT` at both ends when nothing moves on it for `streamTimeout`, a call option that defaults to the call's timeout.
- **Lifetimes:** a call takes its stream as soon as it is made, as it takes its `transfer` buffers. When the call fails before its provider reads the stream, the source is cancelled with `RACK_CANCELLED`. When a provider returns a result without a stream, the rest of its input is cancelled. When the result carries a stream, such as `input.pipeThrough(transform)`, the input stays open as long as that output stream.
- **Cancellation and errors:** a reader that cancels a stream cancels its source with `RACK_CANCELLED`, and a caller that aborts the `signal` that it gave its call cancels the call's streams, also after the result has arrived. A source that fails errors the reader's stream with its error, after the pieces it sent before; a `RackError` keeps its code, and any other error becomes `RACK_DEVICE_FAULT`. A chunk that isn't a `Uint8Array` fails the stream at both ends with `RACK_INVALID_INPUT` or `RACK_INVALID_OUTPUT`.
- **A provider that stops its work:** when the rack cancels the stream of a result, such as when the reader leaves, when nothing moves for `streamTimeout`, or when the reader's device is gone, the provider's `call.signal` aborts first, with the same error, and the stream's `cancel` runs then. So a source can stop its work by either, and by the `signal`, it can still close its stream. A stream that ends or fails by itself aborts nothing. Neither does the end of the provider's own instance, which ends all that runs in it.
- **Swaps and faults:** the open streams of a device that is hot swapped go on until its old instance retires, at most `drainTimeout` after the switch, and then fail with `RACK_LINK_DOWN`. So a long-lived stream, such as server-sent events, doesn't hold a state handover. A cold swap or a restart cuts the streams once the calls have returned, with `RACK_LINK_DOWN`, and a crash or a watchdog bite fails them with `RACK_DEVICE_FAULT`. A stream whose source has ended by then isn't open any more: its reader still gets the pieces that it hasn't taken.
- **Calls from outside the rack:** `rack.call` streams the same way, in both directions.
- **`chassis` devices:** a stream to or from a `chassis` device works the same way, within the same bounds. Its pieces hold up nothing for long, so it is the way to send such a device large data.
- **Other racks:** a stream to or from [another rack](connected-racks.md) works the same way, within the same bounds, and fails with `RACK_LINK_DOWN` when the connection breaks.
- **Counters:** in `rack.metrics()`, each RPC member whose calls carried streams gains `streams`, with `opened`, `open`, `bytesSent`, `bytesReceived`, and `errors` by code. `active` and `pending` count a call until its streams end, while `inFlight` in `status()` counts it until its result.
- **Limits:** the streams of a need are bounded by its unfinished calls, at most `queueLimit`, each with up to 256 KiB, or one piece of up to 1 MiB, in flight. With the defaults, that is about 2.4 GiB per need and direction, and up to 9.8 GiB in pieces of 1 MiB. Lower `queueLimit` for needs that can have many streams stalled at once.

## What crosses a process

A [`chassis` device](faults.md#faults-in-native-code) runs in a process of its own. Its calls, results, and events, its configuration, and the state that it hands over in a swap cross between that process and the rack's. They are copied, and arrive as they do between two Workers, except that these values can't cross, wherever a message holds them:

- **Memory and files:** a `SharedArrayBuffer` or a view on one, a shared `WebAssembly.Memory`, a `WebAssembly.Module`, a `Blob`, and a `File`, `Bun.file()` included.
- **Long strings:** a string of 268 435 456 characters (2^28) or more, be it a value, a key of an object or a map, an item of an array or a set, or an error's message, stack, or source URL; and boxed strings, as `new String()` makes them, of 65 536 characters (2^16) or more in all.
- **Many objects and keys:** a message whose objects and keys reach 4 194 304 (2^22) in all.
  - Each object counts one, arrays, maps, sets, and typed arrays among them, and each `ArrayBuffer` two.
  - Each property of an object counts one, and so do each index of an array, up to its length and holes included, and each character of a boxed string.
  - The entries of a map and the items of a set count only as the objects among them.
- **Depth and size:** a value nested as deep as `postMessage` can carry, about 40 000 levels, and a message that takes more than 2 GiB.

`sled` devices pass all of these to each other. To or from a `chassis` device, a message that holds one never arrives, and the devices serve on:

| A value that can't cross, in | What happens |
|---|---|
| the input of a call | The call fails with `RACK_INVALID_INPUT`, and a stream that it carries is cancelled. |
| a result | The call fails with `RACK_INVALID_OUTPUT`, and a stream that the result carries is cancelled. The provider counts the call as `ok`. |
| an event | The subscriber doesn't get the event, which takes nothing of the provider's `queueLimit`. The log warns once for each link. |
| the device's configuration | The start fails with `RACK_INVALID_CONFIG`. At a reload, the replacement fails with `RACK_SWAP_REJECTED`, and the running instance serves on. |
| the state of a hot swap | The swap fails with `RACK_HOOK_FAILED`, and the running instance serves on. |
| the `data` of an error | The error arrives with its code and its message, without its `data`. |

The message of such a failure names the device and the place, such as `scanner: the input holds a value that can't cross a process`, with each name cut to at most 1 024 characters, the last of them `…`. An error whose own message is too long arrives without its `data` too, and with at most 1 024 characters of its message, which end with `… (message cut: too long to cross a process)`. One whose code is too long arrives as `RACK_INVALID_INPUT` or `RACK_INVALID_OUTPUT`, by its direction, or as `RACK_HOOK_FAILED` from a hook.

- **What to send instead:**
  - bytes of any size as a [stream](#streams), and a file as its path, or as a stream of its bytes;
  - many numbers as a typed array, such as a `Float64Array`;
  - many records as a map or a set of strings and numbers, as text such as JSON, or in several calls. An object keyed by ids becomes a map from the ids to the values, and a sparse array a map from its indices to its items.
- **Large messages take their time.** What follows a message on its way to or from the device waits until it has crossed, and so do the reports that feed the device's [watchdogs](faults.md#hangs-and-watchdogs). On a Linux workstation, 256 MiB of bytes took about 0.9 s to cross, and 1 GiB about 2.9 s. An object with 4 million ids as its keys made the default watchdog of the device that sent it bite, where a map of the same ids to numbers crossed in under 2 s. A message past the bounds can take seconds too, until it is refused. A wait that passes meanwhile decides the outcome: `RACK_TIMEOUT` for the call's `timeout`, `RACK_DEVICE_FAULT` for a watchdog that bites, and `RACK_HOOK_FAILED` for the `hookTimeout` of a swap's hooks. So keep these waits longer than the largest message takes.
