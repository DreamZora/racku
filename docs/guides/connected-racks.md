# Connected racks

A rack can use the devices of another rack, in another process or on another machine. Two devices of `racku/racks` connect them: a **switch** offers ports of its rack to other racks, and an **uplink** provides them in another rack, as if their devices ran there. This guide connects a shop to a warehouse, whose rack keeps the stock.

Keep devices that belong together in one rack: a call there is faster, and no connection can break under it. Connect racks that run on several machines, or that are started, updated, or trusted apart.

## Connecting two racks

Both racks import the [connector](connectors.md) of the port that they share. Here they are parts of one app; two apps each have a copy of the file:

```ts
// retail/connectors.ts
import { connector, event, rpc } from "racku";
import * as v from "valibot";

const Item = v.object({ sku: v.string(), count: v.number() });
const Order = v.object({ order: v.string(), sku: v.string(), count: v.number() });

export const Stock = connector("stock/v1", {
  list: rpc(v.undefined(), v.array(Item)),
  /** Takes the items of an order, once, however often it is called for that order. */
  take: rpc(Order, Item),
  changed: event(Item),
});
```

In the warehouse, the stock is a device like any other:

```ts
// retail/warehouse/devices/stock.ts
import { device, RackError } from "racku";
import { Stock } from "../../connectors.ts";

// In memory here, and in a database in a real warehouse.
const counts = new Map([
  ["bolt", 40],
  ["nut", 25],
]);
const orders = new Set<string>();

export default device({
  model: "stock",
  provides: { stock: Stock },
  powerOn: (ctx) => ({
    stock: {
      list: () => [...counts].map(([sku, count]) => ({ sku, count })),
      async take({ order, sku, count }) {
        const left = counts.get(sku) ?? 0;
        if (orders.has(order)) return { sku, count: left };
        if (left < count) throw new RackError("SOLD_OUT", `${left} of ${sku} left`);
        orders.add(order);
        counts.set(sku, left - count);
        await ctx.emit.stock.changed({ sku, count: left - count });
        return { sku, count: left - count };
      },
    },
  }),
});
```

The switch offers the port of each of its needs, under the need's name:

```ts
// retail/warehouse/devices/to-shops.ts
import { rackSwitch } from "racku/racks";
import { Stock } from "../../connectors.ts";

export default rackSwitch({ model: "to-shops", needs: { stock: Stock } });
```

```ts
// retail/warehouse/rack.ts
import { rack, slot } from "racku";

export default rack("warehouse", {
  slots: {
    1: slot("./devices/stock.ts"),
    2: slot("./devices/to-shops.ts", {
      config: { port: 7000, token: process.env.SHOPS_TOKEN },
    }),
  },
});
```

In the shop, the uplink provides the port under the name that it has at the switch, and the devices above need it as they need any other:

```ts
// retail/shop/devices/warehouse.ts
import { uplink } from "racku/racks";
import { Stock } from "../../connectors.ts";

export default uplink({ model: "warehouse", provides: { stock: Stock } });
```

```ts
// retail/shop/devices/web.ts
import { device } from "racku";
import { Http, httpHandler } from "racku/std";
import { Stock } from "../../connectors.ts";

export default device({
  model: "web",
  needs: { stock: Stock },
  provides: { http: Http },
  powerOn: (ctx) => ({
    http: httpHandler(async () => Response.json(await ctx.ports.stock.list(undefined))),
  }),
});
```

```ts
// retail/shop/rack.ts
import { rack, slot } from "racku";
import { httpPanel } from "racku/std";

export default rack("shop", {
  slots: {
    1: slot("./devices/warehouse.ts", {
      config: { url: "ws://127.0.0.1:7000/", token: process.env.SHOPS_TOKEN },
    }),
    2: slot("./devices/web.ts"),
    3: httpPanel({ port: 3000, routes: { "/stock": "web.http" } }),
  },
});
```

[Make a token](#the-token) for both, and start each rack in a terminal of its own:

```sh
rack start retail/warehouse/rack.ts
rack start retail/shop/rack.ts
curl 127.0.0.1:3000/stock
# [{"sku":"bolt","count":40},{"sku":"nut","count":25}]
```

- **Each manifest has a directory of its own,** since two racks can't run from one base directory.
- **Either rack can start first.** The uplink connects once the switch is there, and calls wait for that, as [Without a connection](#without-a-connection) describes.
- **Several ports.** A switch has a need for each port that it offers, and an uplink provides those of them that its rack uses.
- **[Scanned racks](racks.md#scanned-racks)** hold both devices too: name the switch in `roots`, and give each its `config` by its model. The uplink comes with the devices that need it.
- **On the [bench](testing.md),** a device above an uplink needs no other rack: a stub stands in for each port of the uplink, and for `uplink` as well.

## The token

Both racks hold the same token, and prove that to each other as they connect, without sending it. Make it at random, since someone who poses as the switch could find out a password by trying:

```sh
bun -e "console.log(crypto.getRandomValues(Buffer.alloc(32)).toString('hex'))"
```

The manifests above take it from the environment, which keeps it out of version control. To try them, write it into a file named `.env` in the directory where you start the racks, which Bun reads, and keep that file out of version control too:

```text
SHOPS_TOKEN=<the token>
```

A manifest can also read it from a file, such as one that a secret store writes:

```ts
// In a manifest: the line feed that ends the file isn't part of the token.
token: (await Bun.file("/run/secrets/shops-token").text()).trim(),
```

- **Its length** is 32 characters or more. A rack whose switch or uplink has none, or a shorter one, doesn't start, with `RACK_INVALID_CONFIG`.
- **A new token** goes into both racks, with a restart of each. Until both have it, they aren't connected.
- **In an [executable](running.md#a-rack-in-one-executable),** connected racks work as under `rack start`, but it reads no `.env`: the token comes from the environment that the program which starts it gives it, or from a file.

## Beyond one machine

The switch above listens at `127.0.0.1`, where only its own machine reaches it. For others, give it an address of the network, and a certificate:

```ts
// In retail/warehouse/rack.ts:
2: slot("./devices/to-shops.ts", {
  config: {
    hostname: "0.0.0.0",
    port: 7000,
    tls: { cert: "cert.pem", key: "key.pem" },
    token: process.env.SHOPS_TOKEN,
  },
}),
```

```ts
// In retail/shop/rack.ts:
1: slot("./devices/warehouse.ts", {
  config: {
    url: "wss://warehouse.example:7000/",
    ca: "warehouse.pem",
    token: process.env.SHOPS_TOKEN,
  },
}),
```

Without `tls`, a switch listens only at a loopback address itself, such as `127.0.0.1`, and without `wss:`, an uplink connects only to one: anything else, `localhost` too, fails with `RACK_INVALID_CONFIG`. The paths are relative to each rack's base directory.

**A certificate of your own** needs no authority. OpenSSL makes one, here for a year. Linux and macOS have it, and so has Git Bash on Windows, where the command needs `MSYS_NO_PATHCONV=1` in front:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -keyout key.pem -out cert.pem -subj "/CN=warehouse.example" -addext "subjectAltName=DNS:warehouse.example"
```

Keep `key.pem` in the warehouse. The shop gets a copy of `cert.pem`, and names it as `ca`: then it trusts that certificate and no other. For an address in place of a name, write `IP:192.0.2.7` in place of `DNS:warehouse.example`.

**A certificate of a public authority,** such as Let's Encrypt, needs no `ca`. One of an authority that Bun doesn't know, such as a company's own, needs that authority's certificate as `ca`.

**A renewed certificate** needs no restart. The switch reads its files again every 60 s, and has its uplinks connect anew with the new one. No call fails for that, unless it still runs as the certificate changes once more. A certificate of your own has to be known to the shop first: `ca` can hold the old one and the new one, one after the other, and the uplink reads it for each connection.

**A proxy that ends TLS,** such as nginx or Caddy, can stand in front of a switch that listens at `127.0.0.1` without `tls`, on the same machine. The URL of the uplink then names the proxy, with any path. The proxy has to pass on WebSockets, and a `Host` that names the switch's own address, or `localhost`: the switch refuses any other with 403. nginx sends such a `Host` by itself when `proxy_pass` names the address, and Caddy with `header_up Host {upstream_hostport}`.

## What crosses

Calls, events, errors, and [streams](data.md#streams) cross as they do in one rack, and so do most values, `Date`, `Map`, `Set`, and `bigint` among them. What differs:

| Value | In another rack |
|---|---|
| An `Error` in a value | It has only its name and its message. |
| An array with holes, or with properties of its own | It has only its elements, with `undefined` for a hole. |
| An object that occurs twice in a value | It arrives as two. |
| Two views of one buffer | Each has a buffer of its own, with only its own bytes. |
| A `SharedArrayBuffer`, a `Blob`, a `RegExp`, and a value that holds itself | It can't cross. |
| A value of more than 64 MiB, or nested about 100 levels deep | It can't cross. Send large data as a stream. |

- **A value that can't cross** fails its call, with `RACK_INVALID_INPUT` for an input and `RACK_INVALID_OUTPUT` for a result, and the message names its place, such as `the value at .list[1] is an instance of RegExp, which can't cross to another rack`. An event with one is left out, with a warning in the log of the switch's rack, and an error goes without its data.
- **The provider checks values** against the schemas of its connector, in its own rack. The uplink passes on what comes, unchecked.

## Without a connection

An uplink connects as it starts, and again whenever there is no connection: 100 ms later at first, and then less often, every 2 s at last. Meanwhile:

| A call that | Outcome |
|---|---|
| comes while there's no connection | It waits for the next one, until `wait` has passed since the connection broke, or since the uplink started: 15 s, unless the uplink's `config` has another. Its own `timeout` holds as well. |
| still waits then, or comes later | It fails at once with `RACK_LINK_DOWN`, and the message says why, such as `no connection to ws://127.0.0.1:7000/: Failed to connect`. |
| was under way as the connection broke | It fails at once with `RACK_LINK_DOWN`, whether the provider has run it or not. So do its streams. |

The uplink makes no call a second time by itself, since only the caller knows what that would do. One that only reads can simply be made again. One that changes something needs a name by which the provider knows it again, as `take` has in `order`. Then the caller can repeat it, whether it ran before or not:

```ts
// retail/shop/devices/orders.ts
import { device, RackError } from "racku";
import { Http, httpHandler } from "racku/std";
import { Stock } from "../../connectors.ts";

export default device({
  model: "orders",
  needs: { stock: Stock },
  provides: { http: Http },
  powerOn: (ctx) => ({
    // PUT /orders/<order> with { "sku": "bolt", "count": 5 }
    http: httpHandler(async (request) => {
      const order = new URL(request.url).pathname.split("/").at(-1) ?? "";
      const { sku, count } = (await request.json()) as { sku: string; count: number };
      const take = () => ctx.ports.stock.take({ order, sku, count });
      const item = await take().catch((error) => {
        // It may have run. The second call waits for the next connection.
        if (error instanceof RackError && error.code === "RACK_LINK_DOWN") return take();
        throw error;
      });
      return Response.json(item);
    }),
  }),
});
```

A device that calls the other rack in `powerOn` ties its own rack's start to the other one: when no connection comes, the start fails. It can ask later instead, at its first call or in the background.

## Keeping a copy

A shop that shows the stock from a copy answers faster, and goes on while the warehouse is away. This device reads the stock once, and then follows its events:

```ts
// retail/shop/devices/shelf.ts
import { device } from "racku";
import { Uplink } from "racku/racks";
import { Stock } from "../../connectors.ts";

export default device({
  model: "shelf",
  needs: { warehouse: Stock, uplink: Uplink },
  provides: { stock: Stock },

  powerOn(ctx) {
    const fresh = (since: number | null) => ({
      since,
      counts: new Map<string, number>(),
      read: undefined as Promise<void> | undefined,
    });
    let copy = fresh(null);

    ctx.on.warehouse.changed(async (item) => {
      copy.counts.set(item.sku, item.count);
      await ctx.emit.stock.changed(item);
    });

    async function read(counts: Map<string, number>) {
      for (const { sku, count } of await ctx.ports.warehouse.list(undefined)) {
        // What an event has brought meanwhile is newer.
        if (!counts.has(sku)) counts.set(sku, count);
      }
    }

    return {
      stock: {
        async list() {
          const { eventsSince: since } = await ctx.ports.uplink.state(undefined);
          // Events may have gone missing, so the copy starts anew.
          if (since !== copy.since) copy = fresh(since);
          const now = copy;
          // All calls wait for the same read. One that fails makes way for the next.
          now.read ??= read(now.counts).catch((error) => {
            now.read = undefined;
            throw error;
          });
          await now.read;
          return [...now.counts].map(([sku, count]) => ({ sku, count }));
        },
        take: (order) => ctx.ports.warehouse.take(order),
      },
    };
  },
});
```

It provides the connector that it needs, so the devices above don't change, and patches give them its port in place of the uplink's:

```ts
// In retail/shop/rack.ts, above the uplink:
2: slot("./devices/shelf.ts"),
3: slot("./devices/web.ts"),
4: slot("./devices/orders.ts"),
5: httpPanel({
  port: 3000,
  routes: { "/stock": "web.http", "/orders/:order": "orders.http" },
}),
```

```ts
// In retail/shop/rack.ts, beside the slots:
patch: [
  ["web.stock", "shelf.stock"],
  ["orders.stock", "shelf.stock"],
],
```

- **Order.** Each event comes once, and events and answers come in the order in which the switch got them. So what `take` changed is in the copy before `take` returns, unless the switch is being replaced just then.
- **Gaps.** A switch keeps its last 5 000 events, in up to 16 MiB, for the uplinks that come back. Events go missing when there were more in the meantime, and when the switch starts anew, such as with its rack. Then `eventsSince` changes at the port [`uplink`](#watching-the-connection), and the copy has to be read anew. It stays the same when the connection broke and no event was lost.
- **What `eventsSince` leaves out.** It tells of the events that go missing between the two racks. It says nothing of an event that [can't cross](#what-crosses), of which the log of the switch's rack warns. Nor does it tell of [what a subscriber misses](updates.md#what-a-hot-swap-hands-over) in one rack as well. There, the events that come while `queueLimit` of them wait for a device already, 10 000 by default, go missing without a word, and only `dropped` in [`metrics()`](../reference/reports.md#metrics) counts them. That many can wait:
  - for a shelf, or a switch, that can't keep up with them, or that is being replaced;
  - for a shelf to which they come at once: as a connection is fast again that stood still, or was slower than the events, for some seconds, or as several connections come back together, of uplinks below it or of [racks in a row](#several-racks).

  A copy that has to be right all the same is read anew from time to time, too.
- **What an event says.** `changed` brings the new count, and not the difference. So the last event of an item is right, whatever the answer of `list` had.
- **A large stock.** The answer of `list` is one value, behind which the events wait. When more of them come meanwhile than the switch keeps, the copy has to be read anew right away, and so on for as long as they come so fast. A stock of several megabytes is better read as a [stream](data.md#streams), between whose pieces the events go on.

## Watching the connection

Each uplink also provides the port `uplink`, whose connector is `Uplink` of `racku/racks`. Its `state()` says how the connection is, and its event `changed` brings the same when that changes:

| Field | Meaning |
|---|---|
| `connected` | Whether there is a connection. |
| `since` | When the connection opened or broke, or the uplink started, in milliseconds since 1970. |
| `reason` | Why there is no connection; `null` while there is one. |
| `refused` | The ports whose calls fail since the switch doesn't offer them as this uplink provides them, each with the reason. |
| `eventsSince` | Since when no event has gone missing between the two racks, in milliseconds since 1970; `null` before the first connection. |

```ts
// In a device with `needs: { uplink: Uplink }`:
ctx.on.uplink.changed(({ connected, reason }) => {
  ctx.log.info(connected ? "the warehouse is back" : `the warehouse is away: ${reason}`);
});
```

For an operator, the logs of both racks say when a connection opens and ends, why, and when events are missing:

| Log entry | Rack | Level |
|---|---|---|
| `connected to <url>` | the uplink's | info |
| `no connection to <url>: <reason>` | the uplink's | warn, or info while the switch is being replaced |
| `calls of <port> fail: <reason>` | the uplink's | warn |
| `the switch at <url> started anew: events in between may be missing` | the uplink's | warn |
| `missed <n> events of <url>, which its switch no longer has` | the uplink's | warn |
| `events of <url> may be missing, since another version went on with them` | the uplink's | warn |
| `the uplink at <address> is connected` | the switch's | info |
| `the uplink at <address> is gone: <reason>` | the switch's | warn, or info when either rack closed the connection in order |
| `the uplink at <address> missed <n> events, which this switch no longer has` | the switch's | warn |
| `left out an event of <port>.<event>: <reason>` | the switch's | warn |
| `refused a connection from <address>: <reason>` | the switch's | warn |

A connection that is slower than the events misses some many times a second. So each log has an entry of missed events at once, and then one in 10 s at most, with how many went missing since the last one. When several uplinks have missed some, the switch's entry is `<k> uplinks missed <n> events, which this switch no longer has`, with the number of each.

When two racks don't connect, the reason in the uplink's log says where to look:

| Reason | What is wrong |
|---|---|
| `Failed to connect` | Nothing listens at the address, or a firewall refuses the connection. |
| `the switch didn't answer within 10000 ms` | A firewall drops the connection, or something else listens there. |
| `Connection ended` | Something else listens there, or the switch has `tls` and the URL begins with `ws:`. |
| `TLS handshake failed: <why>` | The uplink doesn't trust the certificate, which names another host, for example, or has expired. With `WRONG_VERSION_NUMBER`, the switch has no `tls`. |
| `Expected 101 status code: 403` | A proxy passes on a `Host` that isn't the switch's address. |
| `it closed with 1008: the token of the other rack isn't this one's` | The racks have different tokens. |
| `it closed with 1013: it has 64 uplinks already` | The switch has no room for another one. |

`status()` shows an uplink `online` with and without a connection. In the switch's rack, it counts the connections, as `webSockets` of the switch's listener. `metrics()` counts the calls and the events of both devices as those of any other.

## Updating either rack

Each rack changes on its own while the other runs:

- **Swaps** of the switch and of the uplink are [cold](updates.md#hot-swaps-cold-swaps-and-restarts), and hand over what the devices know of the events. The calls of the shop wait meanwhile, and no event goes missing, unless more of them come than the switch [keeps](#keeping-a-copy) before the uplinks are connected again, as after a loss.
- **`drainTimeout` and `wait`.** The swap of a switch lasts until the last call and the last stream that it still serves have ended, for the `drainTimeout` of its rack at most, 10 s by default. When that is longer, give the uplinks a `wait` that is 5 s longer still, as the defaults have it, so that no waiting call fails: the new instance also has to start, and the uplink to connect again. The swap of an uplink lets its calls end in the same way, and then cuts the streams of their answers with `RACK_LINK_DOWN`.
- **Restarts** of either device, or of its rack, hand nothing over, so events can go missing.
- **racku** can have another version in each rack, unless the notes of a release say otherwise.
- **Contracts.** The uplink compares the id and the members of each port with what the switch offers. Calls of a port that doesn't fit fail with `RACK_NO_ROUTE`, and the other ports work. It doesn't compare schemas, so an incompatible change takes a [new major version](connectors.md#ids-and-versions), as in one rack. While some racks use the old one, a switch offers both:

  ```ts
  // In retail/warehouse/devices/to-shops.ts: `stock2` is there for the shops that are updated.
  export default rackSwitch({ model: "to-shops", needs: { stock: Stock, stock2: Stock2 } });
  ```

- **The shared file.** `rack dev` watches its rack's own directory. So a change of `connectors.ts`, above both, applies at `rack ctl reload` in each.
- **A device that moves to another rack** gives its place to an uplink at a reload, while the devices above go on. Its state doesn't move along.

## An HTTP panel in front of another rack

An [HTTP panel](http.md) routes to the port of an uplink as to any other, so that one panel can stand before several racks. The rack behind offers the `http/v2` port of one of its devices, such as one with [`httpHandler()`](http.md#mounting-the-panel), and the rack in front provides it:

```ts
// In retail/warehouse/devices/to-shops.ts:
export default rackSwitch({ model: "to-shops", needs: { stock: Stock, http: Http } });
```

```ts
// In retail/shop/devices/warehouse.ts:
export default uplink({ model: "warehouse", provides: { stock: Stock, http: Http } });
```

```ts
// In retail/shop/rack.ts:
3: httpPanel({
  port: 3000,
  routes: { "/stock": "web.http", "/warehouse/*": "warehouse.http" },
}),
```

Requests, uploads, downloads, and WebSockets work as in one rack, with two differences:

- **Files** of [`fileResponse()`](listeners.md#files) cross as streams, since a path means nothing in another rack: they go out without `Content-Length`, and whole also to a client that asks for a part of one with `Range`.
- **WebSocket messages** go to every rack that is connected to the switch, and all but the one with the client drop them.

Without a connection, the panel answers as for any device that is down: with 503, once `wait` has passed.

## Several racks

- **Many uplinks** connect to one switch, up to 64. They get the same ports with the same token, and each gets every event.
- **Several switches.** Racks that may not use the same ports get a switch each, with a port and a token of its own. No load balancer can spread one URL over several: an uplink that finds another switch there takes it for one that started anew.
- **Racks in a row.** A switch offers the ports of an uplink below it as any others. An uplink knows only its own connection, so the rack in between passes on the port `uplink` too, under another name:

  ```ts
  // In the rack in between, whose uplink is below this switch:
  export default rackSwitch({ model: "to-stalls", needs: { stock: Stock, beyond: Uplink } });
  ```

  ```ts
  // In the rack behind it:
  export default uplink({ model: "shop", provides: { stock: Stock, beyond: Uplink } });
  ```

  A [copy](#keeping-a-copy) in the rack behind is read anew when events went missing on either connection. So its device needs `uplink` and `beyond`, each with a patch:

  ```ts
  // In the shelf of the rack behind, whose `copy.since` is a text then:
  let beyond: number | null = null;
  ctx.on.beyond.changed(({ eventsSince }) => {
    beyond = eventsSince;
  });

  // In its `list()`, in place of the first line:
  const { eventsSince } = await ctx.ports.uplink.state(undefined);
  // Only once, since this asks the rack in between. After that, the event brings it.
  beyond ??= (await ctx.ports.beyond.state(undefined)).eventsSince;
  const since = `${eventsSince} ${beyond}`;
  ```

- **No circles.** Two racks can each have a switch for the other. But in one rack, slots keep a call from coming back to the device that made it, and between racks nothing does. Such a call can go round without an end, even when its caller has given up. So let calls go one way, and have the other side emit events.

## Whom the racks trust

- **Who holds the token** can call every member of every port that the switch offers, and hears every event. Offer ports made for that, and not the database behind them.
- **The rack at the other end.** An uplink checks no value that comes from its switch's rack, so a device that doesn't trust that rack checks them itself. And that rack gets all that the calls carry, such as the key of an [AI vendor](ai.md).
- **The network.** With TLS, nobody in between reads or changes anything. An uplink always checks the switch's certificate, also where `NODE_TLS_REJECT_UNAUTHORIZED=0` turns that off for others. Without `ca`, it trusts every authority that Bun does.
- **The other users of the machine,** for racks on loopback without TLS. On Linux and macOS, a program of another user can take the switch's port for a moment while the switch is replaced, and then read and change what crosses. Where that matters, use TLS on loopback too.

## Cost and bounds

On one machine, a call to another rack takes about five times as long as a call in one rack, and one with 100 KB of text about twenty times, as measured: what crosses is written, sent, and read again. A network adds its own time.

- **Large data** goes as a stream. A large value holds up everything behind it on the connection, and can't be larger than 64 MiB.
- **A stream** moves up to 256 KiB at a time, so a connection that takes 100 ms there and back carries up to 2.6 MB/s for each stream.

[Connected racks](../reference/limits.md#connected-racks) lists the bounds of the connection, the events, and the calls.
