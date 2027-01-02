# Decision: Connected racks: a switch device offers ports of its rack to other racks, and an uplink device brings them into another one

Status: accepted

## Background

- [Rack runtime architecture](261112_035942-rack-architecture.md#multiple-racks) plans a top-of-rack switch, a device that "extends the backplane to other racks, that is, other processes or other machines", such that "device code does not change; only the rack manifest does". It is the last part of P4 without a decision, and the README lists it as not supported.
- [What child processes and connected racks must meet](261119_054850-main-thread-runs-no-devices.md#child-processes-and-connected-racks), in the user's direction of 2026-11-19:
  - links between processes run on a Unix socket or TCP on Linux and macOS, and on a pipe or TCP on Windows;
  - every connection is authenticated before it carries anything, by one method that is simple enough to get right and to test;
  - the decision settles how links between machines are protected in transit.
- On 2026-12-25 the user approved a plan whose third step, after a round of trials and version 1.2.0, is connected racks, with a decision first: "1. 按你的顺序来" ("1. Go in your order").
- [Vendors of racku/ai](261203_231022-ai-vendors.md) leaves it to this decision to say how a setting that holds a vendor's key crosses to another rack.
- What is there to build on:
  - `ctx.serve`, by which a device opens a listener that the rack hands over across swaps, WebSockets and TLS included, as [Panels as devices](261118_070617-panels-as-devices.md) and [the decision on their handover](261226_221627-listener-handover.md) decide;
  - the codec of `racku/ai`'s container, a strict subset of MessagePack with bounds of size and depth, as [racku/ai](261128_012949-ai-api-formats.md#the-container) decides;
  - `StreamChannel` in `src/streams.ts`, which runs byte streams with credit over any function that sends its messages;
  - how the HTTP panel loads its certificates, and takes up new ones without a restart.
- What is missing: when a cold replacement fails after a new instance of it was in service, the rack starts the old firmware again from the snapshot that it took before, as [Cold swaps](261116_233956-cold-swaps-and-restarts.md#cold-swaps) decides. The device can't tell that another instance went on from that state. [A device that hosts agents](261225_232340-agent-host-while-it-stops.md) finds out by its store, which these devices don't have.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them:
  - extensibility, since an app grows beyond one process and one machine without a change to its devices;
  - reliability, since a fault of the connection, or of the other rack, stays a failed call in this one, is reported, and heals on its own.

### Evidence

Measured on 2026-12-26 with Bun 1.5.0 on Linux, with a prototype of this decision, the commit 2397006, two racks in one process, and loopback. The names are those of the probes that [Decision process](#decision-process) lists.

**Swaps, losses, and slow connections**

- **Swaps under load** (`swaps`). Eight swaps and a restart, of the switch, the uplink, both at once, and the provider, with 20 callers and 1,000 events a second: none of 129,995 calls failed, and all 9,852 events came once, in order. The slowest call took 107 ms. With both devices `chassis` (`chassis`), a swap of each failed none of 30,331 calls, and all 3,753 events came.
- **A swap beside a long call** (`wait`). With the defaults, a swap of the switch waited 8.9 s for a call of 9 s. Four calls placed meanwhile waited for up to 8.7 s, and none failed.
- **Streams and long calls** (`streams`). A download of 6 MB, an upload of 5 MB, and a call of 500 ms went on through a swap of either device, which took 364 and 750 ms. A call of 3 s, past a `drainTimeout` of 2 s, failed, and ran once.
- **New certificates under load** (`certs`). The switch's certificate changed three times within 3 s, beside calls of 700 ms and downloads of 20 MB: none of 42,904 short calls failed, nor of the 30 long ones, each of which ran once, nor of the 90 downloads, and all 3,893 events came once, in order.
- **A switch that leaves a slow connection** (`unsent`). As the switch was swapped, an answer of 40 MB at 20 MB/s, and a stream of 6 MB at 4 MB/s, still arrived whole, with a small answer behind each. The swaps took 1.6 and 1.2 s. With the prototype of draft 4, which closed the connection itself, the answer failed with `RACK_LINK_DOWN` after 0.6 s, and the stream lost its end.
- **A swap that fails late** (`late`). With the prototype of draft 3, whose devices took the snapshot again as the old firmware started, an uplink missed 962 events without a word, was refused until the switch had passed the numbers that it had used twice, and passed 955 events on twice. With `stale`, no event came twice in either form, and `eventsSince` changed each time.
- **Losses** (`loss`). Five cuts of the connection under the load of `swaps` failed the 32 calls of 29,313 that were under way, and no other. All 2,346 events came. With the other rack away, the first call failed after its wait, and later ones in 0.2 ms. The uplink connected 0.6 s after that rack was back.
- **A connection on which nothing passes** ended after 15 to 16 s at both ends (`stall`), which look once a second whether 15 s have gone by. **An address that takes the connection and says nothing,** with `ws:` and with `wss:`, held an attempt for 10.0 s, and the log, `state()`, and the calls' errors said why it ended (`dial`).
- **A slow connection,** of 4 MB/s (`slow`, `order`). With 60,000 events of 1 KB within 1.5 s, 37,975 events were missed, which both ends counted right, and a call among them took 4.4 s, since its answer waited behind events. Behind an answer of 16 MB, each event came before the answer of the call that had caused it, as in one rack.
- **Large answers on a slow connection,** of 20 MB/s (`big`). Of three answers of 50 MB at once, two arrived, and the third one failed with `RACK_LINK_DOWN`, whose message said that the call had run. Of 20 small calls placed beside them within 2 s, 7 were answered, and 13 failed with `RACK_OVERLOADED`. Four answers of 30 MB arrived, beside 1 and 19. At full speed, six of 50 MB arrived, and every small call. With the prototype of draft 4, three of 50 MB broke the connection, with every call on it.
- **Many streams** (`many-streams`). 600 downloads of 400 KB at once, on a connection of 40 MB/s, all arrived, as did as many uploads, and the small calls beside them took 755 and 465 ms at most.
- **A stream beside answers that wait** (`gives-way`) took its turn behind them, one window of 256 KiB at a time: 2 MB took 11.0 s, until the callers were done, whose slowest call took 2.6 s.
- **A peer that asks and doesn't read** (`unread`) was cut off after 10.0 s, with 256 MiB unsent. Another uplink's 1,598 calls meanwhile took 41 ms at most. The process held up to 396 MB, and 99 MB 20 s later.

**The connection**

- **Certificates that don't hold** (`certs`, `tlsenv`, `only-ca`). One that had expired, one that wasn't valid yet, one for another host, and one of another authority each ended the attempt before anything crossed, and the uplink's errors name the cause, such as `TLS handshake failed: certificate has expired`. `NODE_TLS_REJECT_UNAUTHORIZED=0` changed nothing about it, nor did an authority that the system trusts when `ca` names another. Without the uplink's own word on it, that variable turns the check off in Bun's client.
- **Whom an uplink trusts** (`catrust`). Without `ca`, it took a certificate of an authority in the file that `NODE_EXTRA_CA_CERTS` or `SSL_CERT_FILE` named, and refused the same one without them. With `ca`, it refused that one in each case.
- **Versions** (`version`). A hello that named a higher version than 1 was taken, and version 1 spoken. A proof over other versions than the two hellos had named was refused with 1008.
- **Messages that a side doesn't take** (`hostile`, `auth`). 21 kinds of them, from a peer that knew the token, each ended the connection with a reason that names the fault, such as a call's number that came twice. Neither device crashed, and both racks served on.
  - Random messages from such peers, 456,612 on 11,584 connections, crashed neither device either (`fuzz-peers`).
  - An event whose payload the connector doesn't allow, from such a peer, reached the device above the uplink. An answer that named a file of the uplink's machine didn't: the panel sent 502, and the streams beside it ended (`path`).
- **Silent connections** (`flood`, `rtt`, `silent`). Beside 600 clients that connected again and again on loopback, about 19,000 times a second, and said nothing, each uplink connected within 7 ms, with the rule that the oldest connection without a proof makes room for the next, and 256 places. With a round trip of 100 ms, an uplink connected after 203 ms beside 1,000 and 2,000 of them a second, and not within 10 s beside 4,000. 256 of them take 6 to 8 MB.
- **Connections that never ask for a WebSocket** (`tcp`). 3,000 of them, silent, or in the middle of a request, kept no uplink out, which connected after 7 ms, and took 25 to 28 MB. They were still open after 11 s, and gone after 16 s, by the listener's idle time.
- **A program in between,** on loopback without TLS:
  - One that got the uplink's connection at `[::1]`, and passed it on to the switch at `127.0.0.1`, could read the values of calls, though not the token (`relay`).
  - So could one that took the switch's port for 0.1 s of a swap, kept the uplink's next connection, left the port again, and passed the connection on to the switch's new instance. The swap succeeded, neither log said a word, and 20 s later that program still read what crossed (`between`).
- **A port that is taken in a swap** (`squat`). A program bound the switch's port 57 ms after the start of a swap beside a call of 1.5 s, and kept it. The new instance couldn't listen, nor could the old one, and the switch was `faulted` after four crashes. It stayed so once the program had left.
- **Who can join the port of a switch that listens:** no program of another user gets its connections, as the evidence of [the decision on the handover](261226_221627-listener-handover.md#evidence) has it, measured on all three systems.
- **Bun's WebSocket client** uses no proxy that the environment names, such as in `HTTPS_PROXY` (`proxyenv`), follows no redirect (`redirect`), and has no timeout of its own, for an attempt or for a close: when the other side answered no close, its socket stayed for as long as that side kept it (`leak`). It takes one message of up to 134,217,728 bytes, before racku sees any of it, for which the process took up to 451 MB more for a moment (`client`, `frame`).
- **Bun's listeners.** When a Worker ends, Bun closes the WebSockets of its listeners with 1001, `Server closed`; racku closes those of a device that leaves service with 1012 or 1001, once every call of their `message` handler has returned. As a listener's certificate changes a second time, it closes those from before the first change with 1012, whatever runs on them.

**What crosses, and at what cost**

- **Cost** (`cost`), beside the same in one rack, in four runs: 53 to 60 µs for a call, against 10 to 12; 62,000 to 66,000 calls a second with 100 at a time, against 441,000 to 464,000; 248 to 256 µs for a call with a text of 100 KB both ways, against 11 to 17; and 670 to 788 MB/s for a stream, against 2,850 to 3,598.
- **Events** (`rate`). At 78,000 a second, of 100 bytes each, all came, as in one rack. At 152,000, the link from the device below to the switch dropped 4.9 % past its `queueLimit`, and counted them in `metrics()`, as a link does in one rack. The uplink's rack learned nothing of those. In the same run, one rack dropped none at that rate. In two earlier ones, the switch's link dropped 1.3 %, and none.
- **Large messages** (`time`, `bounds`). 60 MB of 30 million texts of one letter took 1.1 s to encode, 1.4 s to decode, and 1.1 GB of memory. The codec alone decodes 8 MiB of empty maps into 640 MB, 76 bytes for each byte, so the bound of bytes isn't enough.
- **Values** (`values`, `fuzz-values`). Of 374,000 random values, none came out other than from a structured clone, but for what [What crosses](#what-crosses) names.
- **Errors** (`errors`, `ended`). An error of a call, or of a stream's source, reached the other rack with its code and message, also with text that UTF-8 lacks, and without data that can't cross. The streams of a call that failed ended at both ends, and the next swap waited for none of them. A peer that didn't close a connection that the switch had left held a swap for 5.0 s.
- **A port that the switch stopped offering** for a while (`since`): its calls failed, the device above missed the events of that time, and `eventsSince` changed when the port was back, also with a swap of the uplink in between.
- **Files.** `fileResponse()` answers through `http/v2` with the path of the file, as [Files that a device answers with](261119_205344-file-responses.md#fileresponse) decides. In another rack, the panel would open that path on its own machine, and so send whatever file the other rack names.
- **Three racks in a row** (`chain`) worked as two do, also through swaps of each device in between, and the third one heard from the second one's `uplink` port that the first switch had started anew.
- **A device that gave way to an uplink** of its name, by a reload, while its rack ran (`other-kind`): the device above went on with the one in the other rack.
- **Two racks that `rack compile` packaged,** each in one executable, worked as well (`packaged`).

## Decision

### Two devices

- Two factories, in an entry point of their own, `racku/racks`, make device definitions:
  - `rackSwitch({ model, needs })` makes a device that offers the ports of its needs to other racks, each under the name of its need. It listens for them.
  - `uplink({ model, provides })` makes a device that provides the same ports in another rack. It connects to the switch.
- Each is a device file of the app, with connectors that both racks share. The devices below the switch, and those above the uplink, stay as they are.

  ```ts
  // warehouse/devices/to-shops.ts
  export default rackSwitch({ model: "to-shops", needs: { stock: Stock } });
  // shop/devices/warehouse.ts
  export default uplink({ model: "warehouse", provides: { stock: Stock } });
  ```

- Their configurations:

  | Device | Option | Default | What it is |
  |---|---|---|---|
  | switch | `port` | none | the port to listen on; 0 picks a free one, and another one at each cold start, so it's for tests |
  | switch | `hostname` | `127.0.0.1` | the address to listen on; without `tls`, a loopback address itself |
  | switch | `tls` | none | `{ cert, key }`, paths of PEM files, relative to the base directory |
  | uplink | `url` | none | the switch's address, `ws://127.0.0.1:7000/` or `wss://warehouse.example:7000/`; [TLS](#the-connection) says when it is which. It has no user, password, or fragment, since logs and errors show it whole |
  | uplink | `ca` | none | the path of a PEM file with the authorities that may have signed the switch's certificate, in place of those that Bun trusts, as [TLS](#the-connection) names them; one that signed itself is its own |
  | uplink | `wait` | 15,000 | how long, in ms, calls wait for a connection, as [While the connection is down](#while-the-connection-is-down) says |
  | both | `token` | none | the secret that both racks share, of at least 32 characters; the guide has the manifest take it from the environment, or from a file, so that it stays out of the repository |

- One switch serves many uplinks, all with the same ports and the same token. Racks that may use different ports, or may not see each other's events, get switches of their own, each with its own token.
- One URL leads to one switch. Behind a balancer with two of them, each connection to the other one would look like a new start of the switch.
- An uplink also provides `uplink`, a port of the connector `uplink/v1`: `state()` answers with the state of the connection, and the event `changed` carries it whenever it changes. So an uplink has no other port of that name.

  | Field | What it says |
  |---|---|
  | `connected` | whether there is a connection |
  | `since` | when it connected, or when the connection broke, or the uplink started |
  | `reason` | why there is no connection, or `null` |
  | `refused` | the ports that the switch doesn't offer as this uplink provides them, each with the reason |
  | `eventsSince` | since when no event has gone missing between the racks, or may have; `null` before the first connection |

  - A device that keeps a copy of what events tell it reads that copy anew when `eventsSince` has changed. It changes with each gap, and with each start of the uplink that can't go on from the state of the one before, as after a crash, and not with a loss of the connection that cost no event. What a link within either rack drops past `queueLimit`, that rack counts and logs, as ever.
  - While the switch doesn't offer a port as the uplink provides it, its events go nowhere, and `refused` says so. Once it does again, `eventsSince` changes.
  - An uplink speaks of its own connection only. With racks in a row, the switch in the middle offers the `uplink` port of the uplink in its rack too, like any port, and so the racks behind it hear of gaps before it.
- An edit can put an uplink in the place of a device, under its name, while the rack runs, such as when that device moves to another rack. The two take none of each other's state.

### Contracts

- An uplink checks no value against the connector's schemas. The provider does, in its rack, as for a consumer beside it. A schema that transforms a value would otherwise transform it twice. So the devices above an uplink trust the other rack for the form of what it answers, and of its events.
- As a connection opens, the uplink compares each of its ports with the switch's of the same name, as the rack compares a need with a port: the same id, and each member of the uplink's with its kind.
- A port that the switch doesn't offer in that way fails its calls with `RACK_NO_ROUTE`, whose message says what is missing, and brings no events. The other ports work. So an update of one rack that breaks one contract leaves the others in service.
- A contract moves to a new version without an interruption when the switch offers both for a while, as two needs, `stock` and `stock2`.

### What crosses

- Calls with their input, result, error, time left, and cancellation; events; and byte streams, as between two devices of one rack.
- Values of the types that JSON has, text with unpaired surrogates included, and `undefined`, `bigint`, `Date`, `Map`, `Set`, `NaN`, the infinities, `-0`, `ArrayBuffer`, and its views. Some come out simpler than from a structured clone:
  - an `Error` has only its name and its message;
  - an array has only its elements, so the one of a regular expression's match has no `index`, and a hole is `undefined`;
  - an object that occurs twice in a value arrives as two.
- Any other value can't cross, such as a `SharedArrayBuffer`, a `Blob`, an object of a class, or a value that holds itself:
  - an input fails its call at the uplink with `RACK_INVALID_INPUT`, and a result at the switch with `RACK_INVALID_OUTPUT`;
  - an error whose data can't cross, a stream's among them, goes without the data, and with at most 16,384 characters of its code and of its message;
  - an event is left out, with a warning in the log of the switch's rack.
- A message holds at most 64 MiB, 2^22 arrays and maps, and 100 levels of them, as it is written in MessagePack, its own few included. What MessagePack lacks takes some more: a `Date` two, for example. A value beyond that can't cross either. Larger data goes as a stream.
- An answer of `http/v2` that names a file, as `fileResponse()` gives it, crosses as a stream of the file's bytes. An uplink refuses an answer that names a path with `RACK_INVALID_OUTPUT`, so that no other rack can have a file of this machine read and sent. As with every stream, the client gets no `Content-Length`.
- A setting of `racku/ai` crosses as any other value, its key included: inside TLS, or on loopback, to the rack whose AI device uses it. Neither device writes a value of a call into a log, an error, or a report, but for two parts of one:
  - An error for a value that can't cross names its place by the keys on the way to it, up to 200 characters.
  - The switch logs the path of a file that an answer of `http/v2` names, and that it can't read. The error that crosses doesn't have it.

### Calls

- A call runs at most once, as in one rack. A call that is under way as the connection breaks fails with `RACK_LINK_DOWN`, whether the provider ran it or not.
- **A switch that leaves a connection says which calls it took.** It leaves one as it goes out of service itself, and as its certificate changes. An uplink numbers its calls, and the switch names the last one that it took. It takes none after that, answers those that it has, and says once it has said all. Then the uplink closes the connection: the switch would cut off what is still on its way. The uplink sends the later calls on the next connection, and only those. Whatever else ends a connection, no call goes a second time.
- An answer for which the connection has no room, as [Bounds](#bounds) says, fails its call with `RACK_LINK_DOWN`, whose message says that the call has run. The other calls go on. A stream of an answer that has gone never fails for want of room: its pieces wait their turn, as [Bounds](#bounds) says.
- The time that a call has left crosses, not a point in time, since the clocks of two machines differ.
- A call that its caller gives up is cancelled at the provider, and so are all calls of a connection that breaks.

### Events

- The switch numbers the events of its ports, and keeps the last 10,000 of them, 16 MiB together at most, or the newest one alone when it is larger, for all its uplinks. A slow connection sends from there too, so events take no memory of its own.
- An uplink that connects again names the last event that it has, and gets those after it. When the switch no longer has some of them, the log of both racks says how many, and `eventsSince` changes.
- An uplink that connects for the first time gets the events from then on.
- A switch that started anew, after a crash, a restart, or a restart of its rack, numbers anew. An uplink then gets what the switch has since, logs that it may have missed others, and changes `eventsSince`.
- **Order.** The events and the answers of one connection come in the order in which the switch got them, on a slow connection too: an answer waits behind the events that came before it. So a device above an uplink hears an event that its call caused before the call returns, as in one rack. Only when the switch leaves a connection, the answers that it still gives there and the events on the next one come in any order, as they do in one rack while a subscriber is replaced.
- Every uplink gets the events of all ports that the switch offers. That includes `http/v2`, whose event `send` carries what a device sends to a WebSocket at one panel: each other uplink's rack gets it too, and only its panel drops it.

### The connection

- A WebSocket from the uplink to the switch, over TCP on every platform. `ctx.serve` has no Unix sockets, and loopback TCP serves two racks of one machine as well.
- **Handshake.** As the connection opens, each side sends the highest version of the protocol that it speaks, and a nonce of 32 random bytes. Then the uplink, and after it the switch, proves that it knows the token, by an HMAC-SHA-256 with the token as its key, over the name of its side, both versions, and both nonces. The other side compares it in constant time.
  - The token itself never crosses. So whoever listens at the switch's port while the switch is away can't open it later with what came, and an uplink sends nothing of its rack to one that can't prove itself. What came does let an impostor try out tokens on its own, as fast as it can. A random token of 32 characters withstands that, and a sentence may not, so the guide gives the command that makes one.
  - Before the proof, neither side takes anything else from the other, nor a message of more than 1 KiB. At the uplink, though, Bun's WebSocket client takes in a WebSocket message of up to 128 MiB before racku sees any of it, so an impostor at the switch's address can make the uplink's process take that much for a moment, at each attempt.
  - The switch ends a connection whose uplink hasn't proved itself within 5 s of the WebSocket's start. It keeps 256 such connections at most, and ends the oldest one for the next: an uplink's proof arrives one round trip after its connection opened, so those that only hold their places go first. Uplinks get in for as long as fewer than 256 connections open within their round trip, which is 2,560 a second at 100 ms. Against more than that, a firewall helps.
  - A connection that hasn't asked for a WebSocket yet is only the listener's, as at every listener of racku: it ends after its idle time, 10 s by default, and nothing counts it.
  - Both speak the lower one of the two versions, so that racks can be updated one after the other. A later version of racku says which ones it still speaks.
- **An attempt to connect** takes at most 10 s, from its start, with the name's lookup, TCP, and TLS, until the switch has named its ports. After that it ends, with its reason, and the next one comes.
- **TLS** is needed beyond loopback. Without it, both sides name a loopback address itself, such as `127.0.0.1` or `::1`, and not `localhost`, which can stand for both, or lead elsewhere. A switch with another `hostname` and no `tls`, and an uplink with another `ws:` URL, fail with `RACK_INVALID_CONFIG`.
  - An uplink always checks the certificate, and the name against the URL's host: `NODE_TLS_REJECT_UNAUTHORIZED=0`, which turns this off in Bun and Node.js, doesn't here.
  - With `ca`, it trusts the authorities in that file, and no other. Without it, it trusts those that Bun does, as every client in Bun: Bun's own list, the file and the directory that OpenSSL looks at, or that `SSL_CERT_FILE` and `SSL_CERT_DIR` name, and the file that `NODE_EXTRA_CA_CERTS` names. An authority in the store of macOS or Windows, such as a company's, counts only with `--use-system-ca` or `NODE_USE_SYSTEM_CA=1`, and otherwise needs `ca`.
  - **On loopback without TLS, the other users of the machine have to be trusted.** The proofs don't tell who carries the messages, so a program that gets the uplink's connection, and passes it on to the switch, can read and change what crosses. While the switch listens, no other user's program gets it, by [the rules for its listener](261226_221627-listener-handover.md#which-listeners-share-their-port). But on Linux and macOS, a swap, a restart, or a reset of the switch frees the port, and a program that takes it for a moment then can stay in between for as long as that connection lasts. On Windows, [the rack's guard of the port](261226_221627-listener-handover.md#guards-on-windows) keeps other users' programs off it meanwhile, unless the rack couldn't take one, of which the log warns. Racks on a machine whose other users aren't to read what crosses use TLS on loopback too, which leaves such a program nothing to read.
  - The switch reads its files again every 60 s, and takes up a new certificate, as the HTTP panel does by default. Where its listener binds alone, as [the decision on the handover](261226_221627-listener-handover.md#settls) has it, nothing listens for a moment then, and a program that takes the port in it ends the switch as a crash. The switch then leaves each connection as [Calls](#calls) says, so that the uplinks connect with the new certificate, and no call is lost, but one that still runs as the certificate changes again. An uplink reads `ca` for each connection.
- A request with an `Origin` header, as browsers send it, gets 403.
- Each side sends a sign of life every 5 s when it has sent nothing else, and ends a connection from which nothing came for 15 s.

### While the connection is down

- The uplink connects again after 100 ms, and then after twice as long each time, up to 2 s, for as long as it runs, whatever the reason was.
- For the first 15 s, `wait`, after the connection broke or the uplink started, calls wait for the next one, for their time left at the longest. After that, they fail at once with `RACK_LINK_DOWN`, whose message says why there is no connection.
  - A swap of the switch lasts for as long as the calls under way let it, up to the `drainTimeout` of its rack, 10 s by default, since nothing listens in between, and the next attempt comes within 2 s after it. So with the defaults, no swap fails a call that waits. Where the switch's rack has a longer `drainTimeout`, `wait` has to be longer too.
- Either rack can start first: an uplink's `powerOn` doesn't wait for the switch. A device above it that needs an answer to start waits for it itself, or starts without.

### Swaps, resets, and stops

- Both devices are replaced by cold swaps, with `snapshot` and `restore`: the switch hands over its numbers and the events that it keeps, and the uplink the number of its last event, and `eventsSince`. So each comes back as after a short loss, and no event is missed.
- In its `deactivate`, the switch leaves each connection as [Calls](#calls) says. A listener's WebSockets stop reading by then, as [Panels as devices](261118_070617-panels-as-devices.md) decides, so the switch has them read on, with `ws.resume()`: the calls that it still answers need the credit, the pieces, and the cancellations that come for them. The rack closes a WebSocket at once when no call of its `message` handler runs. So the one of a connection's first message returns only as the connection ends, for `drainTimeout` at the longest. An uplink that hasn't closed a connection 5 s after the switch has sent the last of it, such as one that died without a word, is cut off then.
- A call, or a stream of its, that takes longer than `drainTimeout` after a swap of either device began fails, as in one rack.
- While the switch doesn't listen, from the stop of its old instance until the new one is in service, any program can take its port, and on Windows only one of the rack's own user, unless the switch listens at `::`, or the rack couldn't take its guard, as [Listeners](../../docs/guides/listeners.md) says of every listener. As long as such a program keeps it, no instance of the switch can listen. So the swap fails, the switch resets up to its crash limit, and is then `faulted`, until the port is free and an operator restarts it.
- A crash of either device fails the calls under way, as any loss, and it resets as any device. A switch that stops with its rack, or is unplugged, leaves its connections likewise, and its uplinks try again until it is back.
- An uplink whose `url` changed takes the new switch as another one: it gets the events from then on, and changes `eventsSince`.

### A state that another instance went on from

- `restore` gets a fourth argument, `stale`. It is `true` when another instance has gone on from the state since, as far as the start of its `activate`. That is so after one failure only: a cold replacement, of one device or of a group, fails late, and the rack starts the old firmware from the snapshots that it took before.
- A hot swap that fails restores nothing: the old instance serves on from its own memory, as before.
- What the other instance did isn't in the state, such as numbers that it gave out, or events that it passed on. A device to which that matters starts without the state, or checks it.
- That holds in both forms. A `restore` that takes three arguments goes on as before.
- The switch takes no stale state: it starts anew, as after a crash. An uplink takes only `eventsSince` from one, and goes on as at its first connection, with a warning. So no number ever stands for two events, no event comes twice, and the devices above learn that some may be missing.

### Bounds

| What | Bound | Beyond it |
|---|---|---|
| Uplinks connected to a switch | 64, beside the connections that it leaves | the next one is closed with 1013, and tries again |
| WebSockets that haven't proved themselves | 256, 5 s each, 1 KiB a message | the oldest one ends |
| An attempt to connect | 10 s; one at a time, 100 ms to 2 s apart | it ends, and the next one comes |
| A message | 64 MiB, 2^22 arrays and maps, 100 levels | the value can't cross |
| Calls of an uplink that are under way, or wait for a connection | 10,000 | `RACK_OVERLOADED` |
| Unsent bytes of a connection, at either end, with the answers that wait | 1 MiB | events wait in the switch's record, and answers behind them; a stream waits while 1 MiB of streams is unsent |
| | 64 MiB | new calls fail with `RACK_OVERLOADED` |
| | 128 MiB | an answer that would go beyond fails its call with `RACK_LINK_DOWN`; one of up to 2 KiB still goes, and an error, without its data and cut to that; a piece of a stream goes whatever waits, since at most 1 MiB of streams, and one piece more, are unsent at a time |
| | 256 MiB, which only small messages can reach | the connection ends, and says so |
| Events that a switch keeps | 10,000, 16 MiB together | the oldest go |
| A connection without a message | 15 s, looked at once a second | either side ends it |
| A connection that one side is done with | 5 s for the other one to close it too | it's dropped |
| A call without a connection | `wait`, 15 s | `RACK_LINK_DOWN` |
| Log entries on refused connections | one of each kind in 10 s, with the number of the others | |

- A stream has the window of a stream in one rack, 256 KiB. So it moves at most 256 KiB in the time that a message takes to the other rack and back: 2.6 MB/s at 100 ms. What waits unsent is part of that time.
- Messages go one after the other, so a large one holds up everything behind it: 64 MiB at 4 MB/s, for 16 s. In one rack, it holds up nothing. Data like that goes as a stream, whose pieces take turns with the rest.
- Messages cross in pieces of 64 KiB, and only a whole piece counts as a sign of life. So a connection has to carry 64 KiB in 15 s, 4.4 KB/s, or it ends once a larger message is on its way.
- A message within its bounds can hold up a device's thread. The worst of the probes, 60 MB of one-letter texts, took 1.1 s to encode, 1.4 s to decode, and 1.1 GB of memory. A rack whose `watchdog` is set to 1,000 ms can end the switch, or the uplink, for such a message, so data like that goes as a stream.
- Each connection can hold one message that hasn't come whole, 64 MiB at most, and 256 MiB unsent, so 64 uplinks that ask and don't read can have a switch hold 20 GiB. A switch can have an uplink hold as much for each connection that it leaves and doesn't end, and nothing bounds how many those are. Both know the token.

### Failure modes

| Failure | Outcome |
|---|---|
| The other rack is down, or the network is | the uplink tries again, calls fail after `wait`, and the log and `state()` say why |
| Something takes the connection, and doesn't answer, before or after TLS | the attempt ends after 10 s, likewise |
| The connection breaks | the calls under way fail with `RACK_LINK_DOWN`; the events in between come with the next one |
| Nothing arrives any more, but nothing breaks | both ends hold the connection dead after 15 s |
| The provider is down, or fails, or a stream's source does | its error crosses with its code, message, and data, or without the data when that can't |
| The tokens differ, or one end is an impostor | the connection ends before anything crossed; the log says that the token isn't this rack's |
| The certificate has expired, isn't valid yet, or names another host, or its authority is unknown | the uplink's log, its calls' errors, and `state()` name the cause |
| `ca` can't be read, or holds no certificate | the attempt ends, likewise, and the next one reads it again |
| A new certificate and its key don't load, or a program has joined the port | the switch keeps the old ones, logs an error, and tries again with the next check |
| A contract differs | that port's calls fail with `RACK_NO_ROUTE`, and it has no events; the others work; once the contracts fit again, `eventsSince` changes |
| A peer sends what isn't a message, or one that its side doesn't take, or not then | the connection ends, and its reason says what was wrong |
| Answers come faster than the connection takes them | new calls fail with `RACK_OVERLOADED`, and an answer without room fails its call with `RACK_LINK_DOWN`; the connection, and what else is on it, goes on |
| A peer asks, and doesn't read | the connection ends at 256 MiB unsent, or 15 s after its last message |
| The uplink doesn't close a connection that the switch has left | the switch ends it after 5 s |
| A program takes the switch's port while nothing listens there, and keeps it | the swap, the reset, or the change of the certificate fails with `RACK_HOOK_FAILED` and `holder: "another process"`; the switch is `faulted` until an operator restarts it; its uplinks go on trying, and calls fail after `wait` |
| A program takes the port for a moment, and passes the connection on | with TLS, it can read nothing; without, it reads and changes what crosses, and neither rack notices |
| A swap of either device fails after its new instance was in service | the old firmware starts again without what another instance went on from; no event comes twice, and `eventsSince` changes |
| Two racks call each other in a circle | only the calls' timeouts end that, as in no single rack, whose slots rule circles out |

### What an operator sees

- The log of each rack: a connection that opens, breaks, and comes back, each once, with the reason; refused connections; ports that the switch doesn't offer; and events that were missed.
- A loss logs at `warn`. When the switch said that it leaves, as in a swap, the attempts until it is back log at `info`, and the first one after `wait` at `warn`, since calls fail from then on.
- `status()` of the switch's rack counts its connections, as the WebSockets of the switch's listener. `metrics()` counts the calls, events, streams, and errors of the uplink's ports in one rack, and of the switch's needs in the other, as for any device.
- Whether an uplink has a connection, an operator learns from the log alone: `status()` shows the uplink `online` without one, too, and neither `rack ctl` nor the dashboard asks its port `uplink`. That port is for the devices above, and for a program that holds the rack's handle.

### The protocol

Version 1 is racku's own, between its own two devices, and no part of the public API. What follows is all of it. Where it looks like the messages of a link within a rack, it stays as it is when those change.

- Each message is a MessagePack map whose `t` names its kind. A side takes only the kinds that the other one sends, checks the fields of each, and ignores fields that it doesn't know.

  | `t` | From | Other fields |
  |---|---|---|
  | `hello` | both, as the connection opens | `v`, the highest version; `nonce`, 32 random bytes |
  | `proof` | the uplink on the switch's `hello`, then the switch | `mac` |
  | `ports` | the switch, after its proof | `epoch`; `next`, the number of the next event; `ports`, by name `{ id, members }`: the connector's id, such as `kv/v1`, and by name the kind of each member, `rpc` or `event` |
  | `open` | the uplink, once | `after`: it wants the events after this number |
  | `call` | the uplink | `id`, larger than that of the call before; `port`, `member`, `input`; `ms`, the time left, unless it has no end; `s`, when the input has a stream: `[key, number]`, the key of the property whose place it takes, or `null` when it is the input, and the number that the sender gave it |
  | `cancel` | the uplink | `id` |
  | `result` | the switch | `id`, and either `ok: true` with `value`, and `s` as in `call`, or `ok: false` with `error`: `{ code, message, data }`, two texts and any value, or none |
  | `event` | the switch | `n`, its number; `port`, `event`, `payload` |
  | `missed` | the switch | `count`, of the events that it no longer has |
  | `leaving` | the switch | `taken`, the `id` of the last call that it took, or 0 |
  | `left` | the switch, once it has sent the last of a connection that it leaves | none; the uplink closes the connection |
  | `stream` | both | `s`, the stream's number, and `k`: from its sender `chunk`, with `data` of 1 to 1,048,576 bytes, `end`, or `error`, with an `error` as in `result`; from its receiver `credit`, with `bytes` from 1 to 1,048,576, or `cancel`, with an `error` |
  | `alive` | both | none |

- A `result` or a `cancel` whose call has ended at the side that gets it, and a `stream` message whose stream has, is ignored; the stream of such a `result` is cancelled.
- **The proof's `mac`** is over the text `racku racks <side> <uplink's version> <switch's version>` with a line feed, the uplink's nonce, and the switch's, with the token's UTF-8 as the key. `<side>` is `uplink` or `switch`, whichever proves itself.
- **A stream's credit.** Its receiver grants 262,144 bytes as the stream arrives, and then, for each chunk that its reader takes, as many as that had. Its sender sends a chunk when the credit left covers it, or when nothing of the stream is on its way.
- **The epoch** is a random name that a switch takes as it starts anew, and hands over with its numbers. An uplink that finds another one than before knows by it that the numbers are others.
- **What MessagePack lacks** is a map with the single key U+0000, whose value is an array of the kind and what makes the value, such as `["Date", 1798342277427]`:

  | Kind | What makes the value |
  |---|---|
  | `undefined` | nothing |
  | `number` | `NaN`, `Infinity`, or `-Infinity`, as text |
  | `bigint` | its hexadecimal digits, as text, after a `-` for a negative one |
  | `utf16` | for text with unpaired surrogates, its UTF-16 units, the low byte first |
  | `Date` | ms since 1970, or `null` for one that isn't valid |
  | `Map`, `Set` | an array of the entries, or of the values |
  | `Error` | the name and the message |
  | `object` | an array of the entries, for an object with the key U+0000, or with a key that UTF-8 lacks |
  | `ArrayBuffer`, and each view by its name, but `Uint8Array`, which MessagePack has | the bytes, in the order of the machine, which on each of racku's platforms is the low byte first |

- **On the wire,** a message is one binary WebSocket message for each 64 KiB of it, without compression. Each has a first byte, 1 when more follow and 0 when not, and each but the last is full.
- **Close codes.** The switch closes with 1001 when nothing came for 15 s, when a connection that it has left stays open, and, as it goes out of service, one without a proof; with 1002 for a message that it doesn't take; with 1008 for a proof that fails or doesn't come; and with 1013 for a bound. Bun closes with 1009 for a WebSocket message above 64 KiB. The uplink closes with 1000 once the switch has left a connection, and as it stops itself, and with 4001, 4002, 4008, and 4013 for the rest, since a WebSocket client may not send the others. The reason comes along, cut to the 123 bytes that a close frame has for it. Neither side acts on a code. When the switch hasn't closed as well 5 s after the uplink has, the uplink drops the connection.

### Tests

- The codec: every type that crosses, at every depth, and through MessagePack's bytes; each type that can't; errors, of calls and of streams, whose data can't cross, or whose text UTF-8 lacks; and hostile bytes, which end the connection and nothing else.
- The handshake: a wrong token, an impostor at either end, which sees neither the token nor a value; each message out of turn, and each with fields that aren't its own; a version above this one; silence, of one connection, and of enough to fill their places while an uplink connects; an oversized message; and a proof replayed from another connection. A higher version in a hello, and a proof over other versions than the hellos named. A request with an `Origin`, which gets 403.
- The bytes of each kind of message of version 1, written out in the test, so that no change to the messages within a rack alters them unnoticed.
- An address that takes the connection and says nothing, with `ws:` and with `wss:`; and connections that end while the other side is silent, which leave no socket behind. Connections that never ask for a WebSocket, which keep no uplink out, and end.
- Calls, errors with codes and data, timeouts, cancellation, events, and streams both ways, between two racks, in both forms, and through a rack in between. The streams of calls that fail, at each step.
- The order of events and answers on a slow connection. Answers there that have no room, beside small calls, which go on; a stream whose source gives a piece while answers have used up the room, which arrives whole; many streams at once; a peer that doesn't read; and what the switch still has to send as it leaves. Each with the words that the caller and the log get.
- Swaps, restarts, crashes, and stops of either device, and of the provider, under load: no call fails that needn't, none runs twice, and each event comes once and in order. A swap beside a call that takes almost `drainTimeout`.
- Swaps of each device that fail after its new instance was in service, alone and in a group; and `stale` itself, in both forms, with the core's tests.
- Losses, through a proxy that cuts, stalls, and slows the connection.
- Each bound, and the loopback rules at both ends; a `ca` that isn't one; certificates of one's own, ones that don't hold, also with `NODE_TLS_REJECT_UNAUTHORIZED=0`, and ones that are renewed, twice in a row, with calls under way. The authorities that `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE` name, with and without `ca`.
- A port that another program takes while the switch is replaced, and keeps, and the way back; and one that it takes for a moment, to pass the connection on, with TLS.
- `http/v2` across racks: requests, uploads, downloads, files, WebSockets, and an answer that names a path, alone, beside a stream, and to an upload.
- A port that the switch stops offering, and offers again, also with a swap of the uplink in between.
- A device that gives way to an uplink of its name in a running rack.
- A test for each section of the documentation.

### Where it lives

- `src/racks/`: the messages and their codec, the session with its handshake, the switch, and the uplink. `package.json` exports it as `"./racks"`. The runtime imports it no more than `src/ai/`.
- What it shares moves to where both can use it: the loading of certificates and the sampled warnings, out of the HTTP panel.
- `stale`: `restore` in `src/device.ts`, the hook's request in `src/protocol.ts`, and the start of the old firmware in `src/rack.ts`.
- `StreamChannel` in `src/streams.ts` learns to have a stream wait while its channel has no room, which only connected racks use. The links of a rack go on as before.
- A guide of its own, `docs/guides/connected-racks.md`, the guides to devices and to updates for `stale`, the reference, the concepts, the design, the README, `SECURITY.md`, and the skill. `AGENTS.md` takes both devices into its glossary, as Switch, `rackSwitch`, and Uplink, `uplink`.

### Where this decision changes others

- [Rack runtime architecture](261112_035942-rack-architecture.md#multiple-racks) has only the manifest change. Here a device file comes with it in each rack, for the connectors, which are code. The devices below and above stay as they are, as it says.
- [Files that a device answers with](261119_205344-file-responses.md) are sent with their length. Across racks they aren't.
- [racku/ai](261128_012949-ai-api-formats.md#what-rackuai-is) isn't imported by the runtime, which a test checks for all of `src/` outside `src/ai/`. `src/racks/` isn't part of the runtime either, and imports the codec, `src/ai/msgpack.ts`, and nothing else of `src/ai/`. The test says so, and checks that the runtime imports neither.
- [The device API](261112_043034-device-api.md) gives `restore` three arguments, and gets the fourth.

### Not in this version

- Unix sockets and pipes, which `ctx.serve` doesn't open; needs that reach every device of another rack; several addresses for one uplink, and the discovery of racks.
- `ws:` beyond loopback, such as inside a VPN, or to a proxy that ends TLS elsewhere. It would need an option that turns the protection off. A certificate of one's own takes one command, which the guide shows. A proxy that ends TLS on the switch's machine, before a switch on loopback, works, with a `wss:` URL.
- A switch that connects to its uplinks, for a rack behind a NAT that others are to call.
- Two tokens at once. A new token goes into both configurations, and the connection is down from one change to the other.

## Alternatives

- **Carry the messages of the links themselves,** below the device API, as the `chassis` form does. No relay would have to know calls and events. But they are racku's internal protocol, which changes between versions; the two ends of a child process always are the same racku, and two racks seldom are.
- **Have the rack itself connect to others,** by an entry of the manifest, without devices. It would need no device files. But hard constraint 5 keeps external connections out of the main thread, and a device brings swaps, resets, counters, and a place in the plan with it. The contracts have to be code in any case.
- **Serve the switch behind the HTTP panel,** as an `http/v2` route with WebSockets. That is one listener less. But each message would cross one more device, in a call with a schema of its own and under the panel's limits, and a rack without a panel would need one.
- **One HTTP request for each call, and server-sent events.** They are simple to see through. But each call would authenticate anew, credit and cancellation would each need a way of their own, and the order between results and events would go.
- **A bearer token in the upgrade request,** as the management endpoint takes it. That is simpler. But on loopback without TLS, it goes to whoever listens at the port while the switch is away, which `rack ctl` avoids by sending its token only while the rack's process runs. An uplink can't know that of another machine.
- **TLS client certificates.** They need no token. But they need an authority, and renewal, at both ends, on loopback too, which is neither simple nor one method for every transport.
- **TLS on loopback, always.** No program could then get in between there, as one can in a swap of the switch. But most machines that run two racks, such as a developer's or a container, have no other user to fear, and each would need a certificate, and `ca` for it. So the text, the guide, and `SECURITY.md` say who has to be trusted without it.
- **Encrypt what crosses with keys made from the token,** so that no program in between could read or change it, on loopback too, and without a certificate. But that would be a security protocol of racku's own, beside the one that does this already. Each step of it could be wrong without a sign, and unless it agreed on new keys for each connection, a token that leaks would open what was recorded before.
- **Bun's own serialization,** `bun:jsc`. It takes every type that a structured clone takes. But its format depends on the version of JavaScriptCore, and it isn't meant for bytes of another machine.
- **JSON,** as racku's other interfaces use it. But bytes grow by a third in it, and both directions would parse them.
- **A copy of the codec in `src/racks/`,** or the codec at a place that belongs to neither. Then `src/racks/` would import nothing of `src/ai/`. But a copy has two owners, and a move would take the codec's errors, `AI_INVALID` and `AI_LIMIT`, which are part of the API of `racku/ai`, out of the entry point that promises them.
- **Hot swaps of the two devices,** without a pause. But without a handover, the old switch's connections close before it has passed on the events that wait at it; with one, a swap is refused while a call takes longer than `drainTimeout`.
- **Tell by the code of the close which calls the switch took,** with 1012 for a device that is replaced once it has answered all that it took. That needs no message, and the prototype of draft 2 did so. But the listener closes with 1012 as its certificate changes a second time as well, with calls under way, which would then run twice; and a proxy may close with a code of its own.
- **Have the switch close the connections that it leaves,** once it has given the last answer, as the prototype of draft 4 did. That needs no message `left`. But the switch then ends, and what its connection hasn't sent by then is lost, though the calls have run.
- **End a connection whose answers are too many,** as the prototype of draft 4 did at 128 MiB. That is one bound less. But a few answers within a message's bound, on a connection that is slower than they come, would fail the calls of every other device above the uplink, again and again.
- **`RACK_OVERLOADED` for an answer without room.** In one rack, that code says that a call never reached its provider, so its caller may send it again. This one has run, as may those that `RACK_LINK_DOWN` fails.
- **Send a call again after any loss.** The caller would see fewer failures. But a call that isn't idempotent could run twice, which racku rules out in one rack.
- **Let answers pass the events that wait,** as the prototype of draft 3 did. Answers would come sooner on a connection that is too slow for its events: a call took 1.7 s there instead of 4.4. But a caller would then miss, now and then and only under load, the event that its own call caused, and a device that works in one rack would fail in two.
- **Have the switch say, as it leaves, how long it may take,** so that calls wait just that long, and `wait` can stay short. But it doesn't know: its rack may stop for good, and what starts next may take its time. A longer `wait` costs only that calls to a rack that is down fail after 15 s instead of 5, for the first 15 s.
- **`stale` in an object, `{ stale }`,** so that a later fact could come without a fifth argument. But it's one fact, the rack calls the hook, so nobody writes a bare `true`, and a later fact can come as a further argument.
- **Notice a late failure without the core's help:**
  - *by `fromFirmware`,* which names the device's own firmware when the old one starts again. But so it does after a swap to an unchanged file, which carries a good state, and events would be lost for nothing.
  - *by names of the instances in the protocol,* by which an uplink notices that the switch isn't the one that it last heard, nor went on from that. But an uplink that never heard the instance in between can't notice, and each side has to keep the names of several.
  - *by a snapshot of the instance that failed.* But that comes from newer firmware, which the older one may not read, and an instance that failed may not give any.
- **Refuse the connection when one contract differs,** as a rack refuses a device whose needs aren't met. That is simpler by a table. But an update of the other rack can break a contract at any time, and all ports of the uplink would then be down for the one that differs.
- **Check values at the uplink too,** with the connector's schemas, as the design principles ask for a check at every boundary. But a schema may transform what it checks, such as a text into a number, and the second check would refuse, or transform again, what the first one made. A connector can't say which of its schemas do. The provider's check stays, in its rack, with its schemas, and the uplink checks the messages around the values.
- **Tie the proofs to the address that the uplink dialed,** so that a switch refuses a connection that another program passed on. But a tunnel of one's own, such as one of `ssh`, passes connections on as well, and is a sound way to connect two machines.
- **Forward each event only to the uplinks that have its port.** That saves bandwidth. But the numbers of the events that an uplink skips would have to cross all the same, or a reconnect would count them as missed. And it would keep nothing from a rack that holds the token, which can ask for every port.

## Impact

- `racku` gains an entry point, `racku/racks`, with two factories and one connector, a guide, and rows in the reference. `restore` gains an argument. Both are backward compatible, for a minor version after 1.2.0.
- The runtime behaves as before, but for that argument. `src/racks/` uses what three other modules keep to themselves today: the check of loopback names in `src/listeners.ts`; the checks of stream messages, stream slots, and errors in `src/protocol.ts`; and, in the codec of `racku/ai`, a bound of a message's arrays and maps, which its public options go on without.
- A small call to another rack costs about five times one within a rack, and one with a text of 100 KB about twenty times, before the network. Which contracts cross is the app's choice.
- racku speaks a protocol between versions of itself for the first time. A change to it must keep the versions that racks in service speak, or say in its release notes that both racks have to be updated together.
- Who holds the token of a switch can call every member of every port that it offers, with any input that the provider's schema takes, and gets every event of those ports. `SECURITY.md` says so, and that the devices above an uplink trust the switch's rack; that racks on loopback without TLS trust the machine's other users, and why; whom an uplink trusts to sign a certificate; what a flood of connections, an impostor's large message, or a rack that holds the token and doesn't read, can do; and what a program can do that takes the port of a switch while nothing listens there.
- The reference's row of `RACK_LINK_DOWN` says that the call may have run. The agent loop of `racku/ai` counts that code as one that may pass, and asks its chat model again after it, up to three times by default, as it does today when a swap of the AI device cuts a call off. So a model in another rack may work on the same request twice when the connection breaks. A tool's call isn't sent again.
- Follow-up, when an app needs it: Unix sockets, several addresses, tokens that overlap, connections whose protection lies elsewhere, and, on Linux and macOS, a port that no other user's program can take while a listener is replaced cold, as [a guard](261226_221627-listener-handover.md#guards-on-windows) keeps it on Windows, which concerns every listener of racku.

## Decision process

- **Start:** the user asked for connected racks on 2026-11-19, as [What child processes and connected racks must meet](261119_054850-main-thread-runs-no-devices.md#child-processes-and-connected-racks) records, and approved them as the third step of a plan on 2026-12-25, with the words that [Background](#background) quotes.
- **Read:** the decisions that [Background](#background) names, and [Backplane protocol](261116_024226-backplane-links.md), [Byte streams](261118_071155-backplane-streams.md), [Hot swaps, cold swaps, and restarts](261116_233956-cold-swaps-and-restarts.md), [Management endpoint](261117_005821-management-endpoint.md), [The fixes from the security review](261122_011655-security-review-fixes.md), [Files that a device answers with](261119_205344-file-responses.md), and [Each event reaches its subscribers once](261226_001038-events-across-swaps.md); `src/listeners.ts`, `src/streams.ts`, `src/protocol.ts`, `src/worker.ts`, `src/rack.ts`, `src/ai/msgpack.ts`, and `src/std/http-panel.ts`.
- **Measured and probed:** on 2026-12-26, with a prototype on the branch `keep/racks-proto`, in a worktree in `.scratch/`, and probes beside it, each run there as `bun <name>.ts`. What [Evidence](#evidence) has comes from one run of all of them on the prototype's commit 2397006, on an otherwise idle machine of 32 cores, in four groups, one after the other, but for what this list says ran later:
  - Each alone: `cost`, four times, `rate`, `time`, `flood`, `silent`, and `rtt`.
  - Four at once, under load: `swaps`, `certs`, `loss`, `stall`, `slow`, `streams`, `wait`, `chassis`, `unsent`, `big`, `many-streams`, `gives-way`, and `unread`.
  - Three at once, for their memory: `client`, `frame`, `bounds`, `packaged`, and `tcp`.
  - Eight at once, the others:
    - what crosses: `first`, `values`, `fuzz-values`, `errors`, `ended`, `out`, `order`, `http`, `path`, `many`, and `chain`;
    - the connection: `auth`, `hostile`, `fuzz-peers`, `contracts`, `loopback`, `dial`, `leak`, `tlsenv`, `only-ca`, `catrust` with each of two variables and with neither, `bad-ca`, `relay`, `redirect`, `proxyenv`, and `version`;
    - swaps and starts: `since`, `stop`, `late` and `ring` in both forms, `squat`, and `other-kind`.
  - Later, alone: `catrust` without a variable, which had failed, since two of its runs had shared a directory; `flood`, once it printed the rate of its connections; and `between`, which the Agent wrote then. `flood` ran three times more on 2026-12-27, on 8d3f866, alone, since the output of that later run hadn't been kept, and [Evidence](#evidence) has what these runs gave.
  - Earlier prototypes failed some of them, as a review or the Agent had expected from their code: that of draft 3, 6e3428b, failed `late` and `ended`; the first one of draft 4, ce3d8dd, failed `errors`, `leak`, `bad-ca`, and `since`; and the last one of draft 4, 8baea72, failed `big` and `unsent`.
  - racku's own tests, on 2397006: 3,055 passed and one failed, and all 1,108 of the chassis pass passed. The one that failed says that nothing outside `src/ai/` imports it, as [Where this decision changes others](#where-this-decision-changes-others) has it.
- **Drafts 1 to 3,** by the Agent (Claude Opus 5.6), on 2026-12-26, each after what the prototype had shown. What changed between them:
  - The Agent's notes before draft 1 had a bearer token in the upgrade request, and a hot swap of the switch. [Alternatives](#alternatives) says why not.
  - Draft 2 took a close with 1012 or 1001 to say that the switch never took the calls that it hadn't answered. In a probe, a call of 3 s then ran twice, since Bun closes with 1001 as a Worker ends, too. And a listener closes with 1012 as its certificate changes a second time, with calls under way. The switch says in a message now which calls it took.
  - Draft 3 had the uplink count its gaps. A crash of the uplink lost that count, so a device above might not have noticed. Changed to a point in time, `eventsSince`.
  - In draft 3, the Agent also found that a program in between can read a connection that `localhost` led to it, that 64 silent connections kept every uplink out, and that a message of a million empty pieces was within the bounds. Changed: the rule for `ws:` URLs, the oldest connection makes room, and each piece but the last has its full size.
- The Agent has this decision go to Fable, since it adds a way for other machines to reach a rack, with an authentication of its own.
- **Review, round 1,** on 2026-12-26, by a fresh agent (Claude Fable 5.2). It got draft 3 with its record, the decisions that it links, `main` at 218e4f5, the prototype 6e3428b, the probes, and their outputs, not the Agent's view of them. It reran four probes, and wrote nine of its own. Its verdict: accept once findings 1 to 4 are made, and reviewed again. It didn't say whether the decision goes to Fable, where it was already. The findings, the first four blocking:
  1. *Blocking.* An attempt to connect had no bound at the uplink: with a listener that accepts and says nothing, one attempt lasted 30 s and more, without a word in the log. → [An attempt takes at most 10 s](#the-connection), with rows in [Bounds](#bounds) and [Failure modes](#failure-modes).
  2. *Blocking.* `NODE_TLS_REJECT_UNAUTHORIZED=0` in the environment turned the check of the certificate off. → The uplink checks it [whatever the environment says](#the-connection).
  3. *Blocking.* An answer could pass an event from before it, on a slow connection. → [The order holds](#events): answers wait behind the events, and count toward the unsent bytes. The review recommended this over a sentence that gives the order up.
  4. *Blocking.* After a cold replacement that fails late, the switch gave the same numbers to other events, and refused its uplinks until it had passed them; and an uplink passed events on twice. The review had read this from the code, and `late` confirmed it: 962 events lost without a word, and 955 that came twice. → [`stale`](#a-state-that-another-instance-went-on-from), which the review didn't propose. [Alternatives](#alternatives) says why not one of its two ways.
  5. With `wait` at 5 s, a swap beside a call of 8 s failed other calls. → 15 s, [and why](#while-the-connection-is-down), and attempts at most 2 s apart.
  6. At the uplink, Bun takes a whole WebSocket message in before racku sees its size. → Said, with [the size](#the-connection).
  7. The rule for silent connections holds only for as many as places are there within a round trip. → 256 places instead of 64, a proof one round trip after the connection opened instead of two, and [the limit said](#the-connection).
  8. What a message within its bounds costs wasn't said. → [Bounds](#bounds).
  9. Every uplink gets the WebSocket data of `http/v2`. → [Events](#events), and [a switch of their own](#two-devices) for racks that may not see each other's data.
  10. The record named runs whose outputs weren't there, or were of an older prototype. → All probes ran again on one commit, as above.
  11. Which code a value that can't cross fails with. → [What crosses](#what-crosses). The prototype had the wrong one for results.
  12. The text didn't give the protocol. → [The protocol](#the-protocol).
  13. Values that change without an error. → [What crosses](#what-crosses).
  14. Where the token comes from, keys of values in messages, and a password in `url`. → [Two devices](#two-devices) and [What crosses](#what-crosses); such a `url` is refused.
  15. Five smaller points: a proxy that ends TLS, a balancer, what changes in earlier decisions, the uplink's close codes, and reasons too long for a close frame. → [Not in this version](#not-in-this-version), [Two devices](#two-devices), [Where this decision changes others](#where-this-decision-changes-others), and [The protocol](#the-protocol).
- **Draft 4,** by the Agent, on 2026-12-26, with these changes, and with what it found itself while it made them and read the prototype again:
  - Nothing bounded the calls that wait at an uplink, nor what waits unsent there. → 10,000 calls, and 128 MiB at either end.
  - Pieces of 256 KiB asked for 17 KB/s of every connection. → 64 KiB, and the speed said. Texts of 100 KB took somewhat longer with them in runs of `cost`, and streams the same.
  - The fields of a message weren't checked, only its kind. → Each is, as within a rack.
  - A result with a stream that couldn't cross left its stream open, and a refused call that of its input, and the next swap waited all of `drainTimeout` for them, 11.4 s. → Each ends as within a rack.
  - A state of a device of another kind made `restore` fail, so that no uplink could take a device's place. → It's passed over.
  - The log called each swap of the switch a loss. → `info`, for as long as calls wait.
  - An error whose text UTF-8 lacks, such as one cut in the middle of a character, crashed the switch, and a stream that failed with data that can't cross never ended in the other rack. → An error crosses as any value, and [without its data](#what-crosses) when that can't.
  - An uplink dropped the events of a port that the switch didn't offer, and `eventsSince` stayed the same once it did again. → [It changes](#two-devices).
  - A `ca` without a certificate failed with no better reason than `Failed to connect`. → [The reason says so](#failure-modes).
  - Each connection that an uplink closed while the other side was there, but silent, left a socket behind. → It's dropped [after 5 s](#the-protocol).
  - A switch at `localhost` went without TLS, wherever that name leads. → [A loopback address itself](#the-connection), as at the uplink.
  - The text said of every system that no other user's program can get an uplink's connection on loopback. → [On Windows, one can](#the-connection), by Microsoft's documentation.
- **Review, round 2,** on 2026-12-26, by another fresh agent (Claude Fable 5.2). It got draft 4 with its record, the decisions that it links, the prototype 8baea72, the probes, and their outputs, and round 1's report with its probes, not the Agent's view of them. It checked each figure of [Evidence](#evidence) against the outputs, reran ten probes, and wrote six of its own. Its verdict: accept once findings 1 to 8 are made. The decision stays at Fable. Of its findings, it held the first one blocking, and left 9 to 12 to the Agent to weigh:
  1. *Blocking.* Three answers of 50 MB, on a connection slower than they come, ended the connection at 128 MiB, and with it every other call. And the reason that the caller read was the listener's, `try again later`. → [Contained](#bounds), as the review recommended over a sentence that says so: an answer without room fails its own call, and only small messages can end the connection, with a reason of the switch's own. What differs from the review's proposal: the code is `RACK_LINK_DOWN`, for [the reason that Alternatives gives](#alternatives), new calls are refused at 64 MiB, one of the largest messages, instead of 16, and a stream waits instead of failing.
  2. Without `ca`, the authorities aren't the system's, and the environment adds to them. → [TLS](#the-connection) names them, and the table and `SECURITY.md` follow. A test with each variable.
  3. The places and the 5 s of a connection without a proof count only from the WebSocket's start. → [Said](#the-connection), and in the table of [Bounds](#bounds).
  4. The switch logs the path of a file that it can't read, which is a part of an answer. → [Named](#what-crosses) as a second exception.
  5. While nothing listens, any program can take the switch's port, and the switch is `faulted` then. → [Swaps, resets, and stops](#swaps-resets-and-stops), a row in [Failure modes](#failure-modes), `SECURITY.md`, and a test.
  6. The text gave the messages `stream`, `result`, and `ports` by the names of racku's internal ones. → [The protocol](#the-protocol) has their fields, and the numbers of a stream's credit, and a test holds the bytes of each message.
  7. Tests that the text's own statements need. → [Tests](#tests) has each.
  8. The record: what wasn't checked, figures whose runs left no output, whether round 1 had the decision go to Fable, the open questions, and what a call with a large text costs. → Each is here now, or in [Impact](#impact); the figures are gone.
  9. A large message holds up all that is behind it. → [Said](#bounds).
  10. An operator sees an uplink's connection in the log alone. → [Said](#what-an-operator-sees).
  11. `stale` could come in an object. → Declined, for [the reason that Alternatives gives](#alternatives).
  12. Three smaller points: a variable of the prototype that changed the size of a piece, a `port` of 0, and what `RACK_LINK_DOWN` means. → The variable is gone, and [the table](#two-devices) and [Impact](#impact) have the others.
- **Draft 5,** by the Agent, on 2026-12-26, with these changes, and with what it found itself while it made them:
  - The switch closed a connection that it had left once it had given its last answer, and then ended, so that what a slow connection hadn't taken was lost. → [The switch says that it has said all, and the uplink closes](#calls), for which version 1 got the message `left`. `unsent` failed before, and passes now.
  - 600 streams at once could bring the unsent bytes past the bound at which a connection ends, since each had a window of its own. → [They wait](#bounds) while 1 MiB of streams is unsent.
  - A program that has the switch's port for a moment, during a swap, can stay between two racks on loopback for as long as the connection lasts, as `between` showed, on every system. Draft 4 had said that such a program gets in only on Windows. → [The other users of the machine have to be trusted](#the-connection) where there is no TLS, a row in [Failure modes](#failure-modes), and `SECURITY.md`.
  - What draft 4 had said of other accounts on Windows, from documentation, was measured since, and led to [a decision of its own](261226_221627-listener-handover.md) for all of racku's listeners. → The text refers to it.
  - On 2026-12-27, that decision was accepted, with a guard of a listener's port on Windows, which stays while the switch doesn't listen. → [The other users of the machine](#the-connection), [the port of a switch that doesn't listen](#swaps-resets-and-stops), and the follow-up in [Impact](#impact) say on which systems a program can take the port.
- **Review, round 3,** on 2026-12-27, by a third fresh agent (Claude Fable 5.2). It got draft 5 with its record, drafts 3 and 4, the reports of rounds 1 and 2 with their probes, the prototype 2397006, the Agent's probes and their outputs, the decision on the ports of listeners with its code, and the decisions that this one links, not the Agent's view of them. It checked each figure of [Evidence](#evidence) against the outputs, reran nine probes, and wrote three of its own. Its verdict: not acceptable by this round, since its first finding needs more than wording. It found the design sound apart from that, with no way around the authentication, no call that runs twice, and no event that comes twice, and it recommends that the user accept the decision once the first finding is made as it worded it, and the others, which are wording. The findings:
  1. *Blocking.* While answers have used up a connection's 128 MiB, a piece of a stream found no room, and the prototype dropped it without a word: the stream ended as if whole, with one or two of its 30 pieces missing, in two runs of its probe `hole`. The text had no rule for this. → A piece [goes whatever waits](#bounds), as the review words it, there and in [Calls](#calls) and [Tests](#tests). In the prototype, 8d3f866, no piece is held to the 128 MiB, and an error on the way fails the stream at both ends. `hole` ran twice on it, and the stream came whole both times. The 256 MiB still hold: 128 MiB of answers, 2 MiB of streams, and small messages.
  2. No output had the rate of the connections in `flood`. → The probe ran again, and [Evidence](#evidence) has its figures.
  3. Peers that hold the token can have the other side hold more than 4 GiB. → [Bounds](#bounds) has the review's words, and `SECURITY.md` says so, as [Impact](#impact) has it. A bound on the connections that an uplink keeps would be better, the review says, and can come with the implementation or later.
  4. Where the switch's listener binds alone, nothing listens for a moment as its certificate changes. → [The connection](#the-connection), and two rows in [Failure modes](#failure-modes).
  5. What a side does with the number of a call or a stream that has ended. → [The protocol](#the-protocol).
  6. The record didn't say that the prototype hadn't run with the code of the decision on the ports of listeners. → It has since, as the next entry says.
  7. Three smaller points of wording. → [Two devices](#two-devices), [A state that another instance went on from](#a-state-that-another-instance-went-on-from), and [Swaps, resets, and stops](#swaps-resets-and-stops).
- **Draft 6,** by the Agent, on 2026-12-27, with these changes and no others. The prototype then ran together with [the decision on the ports of listeners](261226_221627-listener-handover.md), as 46ecba5, which merges it with that one's code, b188af8. Each of the 59 runs of the probes gave what it had given on the prototype alone, but for its times, which were longer beside up to 15 others. Two of them did so only in a run of their own: `catrust` with `NODE_EXTRA_CA_CERTS` had shared a directory with a run beside it, and failed; and in `unread`, the peer that doesn't read was cut off after 18.1 s, when nothing had come from it for 15 s, instead of after 10 s, at 256 MiB unsent. racku's own tests didn't run on 46ecba5.
- **Left for the user:** by [the rules for decisions](261210_204253-agents-accept-decisions.md), one that still needs a change beyond wording after its third review is the user's. The Agent recommends to accept it, as the review does.
- **Open questions:** there was none, but whether to accept the decision, which that left to the user.
- **Accepted by the user, 2026-12-27**, as it stands, with the change of round 3 that no review has read: "1. Accept." The Agent's message of that day, in Chinese, had asked whether to accept it, and advised to. It named the two devices, the token that both sides prove to each other and that never crosses, TLS between machines, that racks on loopback without it trust the machine's other users, what the swaps under load showed, the wait of 15 s after which calls fail, and what a small call costs. It also said that Fable's third review had still asked for one change beyond wording, which the Agent had made and tested and no review had read, and that the implementation starts once 1.2.0 is out, as [the plan of 2026-12-25](#background) has it.
- **Not checked:** Windows and macOS, on which nothing of this ran yet; two machines, or anything beyond loopback, but for the delays and rates of the proxy; Bun later than 1.5.0, such as whether its client's largest message, or its close codes, change; a rack that speaks a later version of the protocol, since there is none; and a run of hours.
- **2027-01-01, added by the Agent: an earlier start of the implementation.** [The plan of 2026-12-25](#background) has connected racks begin once version 1.2.0 is out. On 2026-12-27, at 13:53 PST, the Agent wrote to the user that it would begin then, and: "如果想早点开始，我也可以现在就在单独的分支上做，不影响发布。" ("If you would like an earlier start, I can also begin now, on a branch of its own, without an effect on the release.") No answer to this had come on 2027-01-01, at 20:53 PST, when the last commit of 1.2.0 was on `main`, and only its run of `check.yml` was left before the tag. The Agent could wait for the tag, or begin in a worktree of its own. It began, by [When the user doesn't answer a question in time, the Agent chooses what it holds most suitable](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md): nothing of the implementation reaches `main` before the tag, the version's commits are the same either way, and the work can be stopped at any time. An answer of the user's replaces this choice.
- **2027-01-02, added by the Agent: sentences that the implementation shows inexact.** The design holds as it was accepted. These sentences say more than what is so, and the documentation says what is:
  - **Streams in a swap of the uplink.** [Swaps, resets, and stops](#swaps-resets-and-stops) has a stream fail, in a swap of either device, when it takes longer than `drainTimeout`, "as in one rack". In one rack, a cold swap cuts the streams as soon as the calls of the device have returned, and so does an uplink's. Only the swap of a switch waits for the streams of its answers, for `drainTimeout` at most. The download of `streams`, in [Evidence](#evidence), ended while the uplink still waited for a call of 500 ms.
  - **Calls in a circle.** [Failure modes](#failure-modes) has the calls' timeouts end them. They don't, since each device on the way makes a call of its own, with a time of its own. Such a circle ends with `RACK_OVERLOADED`, once 10,000 calls of an uplink are under way. Where each device passes the `signal` of its call on, it goes round without an end: in a probe of 45 s, whose caller had given up after 0.2 s, the cancellations ran behind the calls, with about 2,340 of them under way in each rack, and 11,000 more a second. So the guide, the design, the skill, and a test have calls go one way, and events the other.
  - **Views of a buffer.** The list under [What crosses](#what-crosses) lacks one difference from a structured clone: a view of a part of a buffer arrives over a buffer of its own, which holds only that part, and two views of one buffer arrive over two.
  - **A proxy on the switch's machine.** [Not in this version](#not-in-this-version) has one that ends TLS work before a switch on loopback. It does, when it passes on a `Host` that names the switch's address, or `localhost`: a listener on loopback refuses any other with 403, as [the security review](261122_011655-security-review-fixes.md#the-http-panel-and-listeners) decides.
  - **Connections that a switch has left.** [Bounds](#bounds) has nothing bound how many an uplink keeps. It keeps four, and ends the oldest one for the next, as round 3 had recommended.
  - **The worst message.** [Bounds](#bounds) has one of 60 MB take 1.1 s to encode, 1.4 s to decode, and 1.1 GB of memory. Others within the bounds take more: 63 MiB of empty byte arrays took 3.0 s to decode, and 3.7 GB, and 56 MiB of two million objects, each with keys of its own, took 5.1 s and 3.2 GB, and 8.3 s beside other work. Only a rack that holds the token can send one. The reference and `SECURITY.md` say so.
  - **A large message before the proof.** [Evidence](#evidence) has one of 128 MiB at the uplink's client cost up to 451 MB for a moment. Those of several attempts add up until the garbage is collected: 31 attempts within 60 s held up to 812 MiB. Bun's client has no option that bounds a message.
  - **The end of a connection.** [Bounds](#bounds) has one that a side is done with dropped after 5 s. So it is for the racks. Bun keeps its socket at the switch for up to 20 s when the other side never ends its own.
  - **The close code of a switch that leaves service.** By [The protocol](#the-protocol), a connection without a proof closes with 1001. One that has sent nothing yet closes with 1012 instead, since the rack closes each WebSocket of which no message is being handled.
  - **What a rack drops.** [Two devices](#two-devices) has a rack count and log what a link drops past `queueLimit`. It only counts it, in `dropped` of `metrics()`.
  - **An event that can't cross** is left out, as [What crosses](#what-crosses) has it, and is no gap with which `eventsSince` changes. The guide says so.
  - **A crash of the uplink.** By [Swaps, resets, and stops](#swaps-resets-and-stops), a crash of either device fails the calls under way "as any loss". One of the uplink fails them with `RACK_DEVICE_FAULT`, as the crash of any provider does in one rack, and one of the switch with `RACK_LINK_DOWN`.
  - **The log in a swap of the switch.** [What an operator sees](#what-an-operator-sees) has the attempts until it is back log at `info`. An uplink that is itself replaced meanwhile doesn't know that the switch has left, and logs the attempt that fails at `warn`.
  - **What one connection holds.** [Bounds](#bounds) counts 64 MiB of a message that hasn't come whole, and 256 MiB unsent. What its calls hold while they are under way comes on top: each of up to 10,000 has about twice the bytes of its input, of up to 64 MiB, or 2 MiB of a stream that nobody reads. In probes of a review, 40 inputs of 50 MB took 4.5 GB, and 2,000 uploads 4.1 GB. `SECURITY.md` says so.
- **2027-01-02, added by the Agent: a switch keeps 5,000 events, and not 10,000.** [A switch keeps its last 5,000 events](270102_043229-events-kept-by-a-switch.md), which the Agent accepted on that day, takes the place of the bound in [Events](#events) and [Bounds](#bounds), and of what [Swaps, resets, and stops](#swaps-resets-and-stops) says of a swap of the switch. With as many events as a rack lets wait for a device by default, those that came right after a loss could find no room above the uplink, and went missing without a word.
- **2027-01-02, added by the Agent: a run of `check.yml` before the landing, without an answer.** A change to platform behavior needs a run on its branch before it merges, which the user starts, by [the development workflow](../../AGENTS.md#development-workflow). On 2027-01-02, at 01:07 PST, the Agent asked the user whether it may push a branch and start one run of `check.yml` on it, for macOS and Windows, and said what it would do without an answer. None had come at 07:41 PST, when the code, its tests, and its last reviews were done. The Agent could wait for the answer, land without that run, or start it. It started it, by [When the user doesn't answer a question in time, the Agent chooses what it holds most suitable](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md): a run changes nothing, and can be cancelled, while a failure that only macOS or Windows shows would otherwise reach `main` first, from which apps can add racku. An answer of the user's replaces this choice. Run 53319158854, on `40dc043`, whose code is the same as that of the commits that landed, passed in all nine jobs, as [Implementation](#implementation) has it.

## Implementation

- Built on 2027-01-02, in nine commits: a call whose provider gives up at its deadline, a stream whose source gives up its call, the console host of Windows's tests, `stale`, what the HTTP panel shares, the codec's bound, the streams that wait for room, the two devices with their tests and their documentation, and this record. Two decisions to which its reviews led came with them: [a call's `signal` aborts before the stream of its answer is cancelled](270102_051400-answers-that-stream-as-in-buns-server.md), and [a switch keeps its last 5,000 events](270102_043229-events-kept-by-a-switch.md).
- `src/racks/`, which `package.json` exports as `"./racks"`:
  - `wire.ts` has [the protocol's messages](#the-protocol). `encodeMessage()` and `decodeMessage()` make and read the bytes of one, with the values that MessagePack lacks; `checkMessage()` checks the fields of each kind; `piecesOf()` splits it, and a `Joiner` puts it together. The bounds are `PIECE`, `MESSAGE_MAX`, `CONTAINERS_MAX`, `DEPTH_MAX`, and `SMALL`.
  - `session.ts` has what both ends share. A `Session` is one connection, over a `Socket` that either WebSocket gives: its proofs, its signs of life, and the bounds of what waits to go out. `Token`, `isOwnAddress()`, and `checkConnectors()` check what the devices are given, `namesFile()` finds an answer that names a path, and `streamOptions()` has a piece without credit end the connection.
  - `switch.ts` has `rackSwitch()`. A `Switch` is what an instance holds: an `EventRecord`, and a `Peer` for each connection, which keeps an answer behind the events that came before it.
  - `uplink.ts` has `uplink()`. A `SwitchClient` is what an instance holds: a `Connection` for each WebSocket, up to `LEFT_MAX` of which the switch has left, and a `Pending` for each call.
- In the runtime:
  - `stale`, the fourth argument of `restore`: an `Instance` notes in `wentOn` that the rack has asked for its `activate`, and `#rollBackCold()` in `src/rack.ts` passes that on with the snapshot. So it's `true` only as the old firmware starts again after a cold replacement that failed. A hot swap that fails goes on with the old instance itself, and a new instance in place of one that hangs or has died gets no state.
  - `StreamChannel` in `src/streams.ts` takes `room`, and has the senders wait, and take turns, until `resume()`. `onExcess` of `StreamOptions` runs for a piece that comes without credit.
  - `DecodeLimits` in `src/ai/msgpack.ts` adds `maxContainers` to the codec's bounds.
  - `src/std/listening.ts`, new, has `Certificates` and `SampledWarnings`, which were in `src/std/http-panel.ts`.
  - `isLoopback()` in `src/listeners.ts`, and `isWireError()`, `isSlot()`, and `isStreamMessage()` in `src/protocol.ts`, are exported for `src/racks/`.
- What the sections above leave open, or what the tests brought:
  - **A walk through a value** adds up the fewest bytes that each part takes, and ends at 64 MiB. A value can hold one array many times over, and takes little memory then, while a walk through all that it stands for could last for hours.
  - **Calls that waited for a connection** go out as it takes them, in their order, beyond 64 MiB unsent, at which the uplink refuses new calls. They came over a while, and only the loss, or the swap of the switch, has them go at once.
  - **A call whose provider gives up at its deadline** fails with `RACK_TIMEOUT`, in one rack as well. The clocks of two threads differ by a little, so that a provider could hear first that the time was over, and its caller got `RACK_CANCELLED`, as about 4 of 100 calls did across racks. `answerTo()` in `src/worker.ts` answers such a call with the reason of its `signal`. The provider's counters keep the error that the implementation threw.
  - **A ping before the proof** ends the connection with 1002. Bun answers pings by itself, and keeps up to 16 MiB of answers for a peer that reads none, so that 64 strangers had a switch hold 880 MiB.
  - **The events of a port that changes at the switch.** With each event that it keeps, the switch says in `counted` which connector each event of its ports had. A switch whose needs have changed leaves out the kept events of a port that has come back, or has another contract, and counts them as missed, since the uplink has another contract for them, or has had none.
  - **The events of a port that an uplink gives up, and provides again,** such as through a rollback, went nowhere in between. So an uplink hands over in `followed` which ports' events it has passed on, and changes `eventsSince` once there is one more.
  - **A switch of the same epoch with fewer events** than the uplink has had counts as one that started anew, such as one whose machine went back to an earlier state.
  - **A plain HTTP request** to a switch gets 426.
  - **Ports that are no connectors,** and a port of the name `uplink`, fail with `RACK_MANIFEST` as the device file loads.
  - **The reason for a `ca` that can't be read** leaves out its path, since `state()` and the calls' errors can reach other racks.
  - **A host name in the brackets of a URL,** such as `[::1]`, is none for a switch, which refuses it with `RACK_INVALID_CONFIG`.
  - **In the log,** a loss is a warning at both ends, unless the switch has left the connection. The switch logs one refusal of each kind in 10 s, with `since`, how many came after the one before: of a wrong token, of an uplink too many, and of all others together. Of the events that went missing, each end logs the first ones at once, and those of the next 10 s together, with their sum, since a connection that is slower than the events has several gaps a second.
  - **A stream ends once.** A test of an upload across racks found that the sending end of a stream counted it as ended twice when its source gives up its call as it is cancelled, in one rack as well, as [the decision on streams](261118_071155-backplane-streams.md#implementation) has it. The connection between two racks can also end as it takes a message of a stream, which a link can't: each end notes first that the stream has ended, and a stream that comes is among those of the connection before the first credit for it goes out.
  - **The `signal` of a provider in the other rack** aborts as in one rack, before the stream of its answer is cancelled there, and with the same code. The uplink passes on the cancel of the stream alone, which says enough.
- **Reviews.** Two fresh agents, on Claude Opus 5.6, reviewed the implementation on 2027-01-02.
  - One read its words, its tests, and the guide, which it followed to its end in an app of its own. It found nothing that had to change. What it recommended is done: above all, the guide says how to keep a copy in a rack behind two others, tests hold two rules of this decision that none had held, and others no longer fail on a busy machine.
  - The other one read its code, and ran probes of its own. It held one change necessary: once an answer had gone, its provider in the other rack didn't hear that the caller had given up. That led to [the decision on the `signal`](270102_051400-answers-that-stream-as-in-buns-server.md), since one rack alone had a gap there as well. Its other findings are made, too. Calls of more than 64 MiB together that had waited for the switch failed as it came back. The guide's copy asked for the whole stock once for each caller that came before it had it. And a device above an uplink could miss events without a word, which led to [the decision on the events that a switch keeps](270102_043229-events-kept-by-a-switch.md).
  - Its random runs made over 980,000 calls and streams, under cuts, stalls, swaps, crashes, and changing certificates. None ran twice, and each came back with the right code and bytes.
- **Costs,** in three runs on a Linux workstation, over loopback, beside the same in one rack. A small call took 51 to 61 µs, against 10 to 15, and one in 100 took more than 174 to 200 µs, against 29 to 36. With a text of 100 KB both ways, it took 244 to 281 µs, against 11 to 12. With 100 callers at once, 60,000 to 68,000 calls came back in a second, against 470,000. A stream carried 620 to 740 MB/s, against 2,800 to 3,200. In one rack, calls, streams, and the panel's answers are as fast as in 1.2.0.
- **Mutations.** 483 changes of one line to this code, one at a time: a test fails for 477 of them. The other 6 make no difference that shows, such as a timer that runs on, and then finds nothing to do. After the last reviews, 39 more, to the lines that these had changed: a test fails for each.
- **Runs,** all on 2027-01-02:
  - On a Linux workstation, at `40dc043`: of the suite, 4,110 tests passed, and 16 were left out. Of the chassis pass and of the alternating pass, 1,412 passed each, and 3 were left out. The chassis pass had also passed on few and busy cores, after which only documents changed.
  - Run 53319158854 of `check.yml`, at `40dc043`, by hand on a branch, before the landing. All nine jobs passed. Of the suite, 4,110 tests passed and 16 were left out on Linux, with both releases of Bun, 4,106 and 20 on macOS, and 4,066 and 61 on Windows. Of each pass, 1,412 passed and 3 were left out, and 1,397 and 18 on Windows. The longest jobs were those of Windows, with 24 minutes for the suite, and 22 for the chassis pass.
  - Before that, two probe runs on macOS and Windows, in both forms, each with the suites of connected racks three times. In run 53293241111, all four jobs passed. In run 53313691037, with [the decision on the `signal`](270102_051400-answers-that-stream-as-in-buns-server.md) built, three passed, and the fourth, macOS with `sled` devices, got no runner.
- **Tests,** by [Tests](#tests):
  - `test/racks-wire.test.ts` has the messages, their bytes, and the values that cross, and `test/racks-session.test.ts` one end of a connection, without a rack. `test/stream-room.test.ts` and `test/listening.test.ts` have what `src/streams.ts` and `src/std/listening.ts` gained.
  - `test/racks.test.ts` has calls, events, and streams between two racks, and through one in between; `test/racks-bounds.test.ts` the bounds, and the order on a slow connection; `test/racks-swaps.test.ts` swaps, restarts, crashes, and stops under load; `test/racks-loss.test.ts` connections that break, stall, or take little; `test/racks-tls.test.ts` the certificates; `test/racks-port.test.ts` another program at the switch's port; `test/racks-hostile.test.ts` strangers, and addresses without a switch; `test/racks-http.test.ts` `http/v2` across racks; and `test/racks-guide.test.ts` the racks of the guide, with its files and its commands. `scripts/test-chassis.ts` has those that start racks.
  - `test/stale-state.test.ts` has `stale`, and `test/ai-boundaries.test.ts` who imports what.
  - `test/fixtures/racks/` has their racks; `peer.ts`, which speaks the protocol by the words of this decision, and shares only the codec with `src/racks/`; `proxy.ts`, which breaks, stalls, and slows connections; and `program.ts`, which speaks plain TCP. `test/fixtures/certs/` has the certificates.
  - On Windows, the tests run a command under a console host, which read a `.env` in the command's directory, and passed its variables on. It runs with `--no-env-file` now.
