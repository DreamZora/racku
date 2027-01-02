# Listeners

## Opening a listener

A device can serve HTTP and WebSocket itself, on a listener that the rack hands over when the device swaps. It opens the listener with `ctx.serve()` in `powerOn`:

```ts
async powerOn(ctx) {
  const web = await ctx.serve({
    port: 8080, // 0 picks a free port, which the device keeps while the rack runs
    fetch(request, listener) {
      // Any web page can send requests to 127.0.0.1, and browsers apply no CORS to WebSockets.
      if (request.headers.get("origin") !== "https://app.example") {
        return new Response("forbidden", { status: 403 });
      }
      return listener.upgrade(request) ? undefined : new Response("hello");
    },
    websocket: { message: (ws, data) => ws.send(data) },
  });
  ctx.log.info("serving", { url: web.url.href });
  return {};
},
```

The options are the ones of `Bun.serve` that a device needs: `fetch`, `routes`, `error`, `websocket`, `tls`, `hostname`, `port`, `maxRequestBodySize`, and `idleTimeout`, plus `allowedHosts`. The handlers receive the listener where `Bun.serve` passes its server; its `upgrade()`, `timeout()`, and `requestIP()` work as Bun's do.

| Option | Default | Beyond it |
|---|---|---|
| `hostname` | `127.0.0.1` | |
| `maxRequestBodySize` | 1 MiB | Bun answers 413. |
| `idleTimeout` | 10 s, from 1 to 255 | The connection closes. Bun applies it in steps of 4 s, and it also cuts a request whose whole exchange takes longer: traffic doesn't extend it. `listener.timeout(request, seconds)` extends it for one request. |
| `websocket.maxPayloadLength` | 1 MiB | The WebSocket closes with 1009. |
| `websocket.maxBuffered` | 1 MiB unsent | A WebSocket that has more unsent when the device sends to it closes with 1013. |
| `allowedHosts` | none | On a loopback `hostname`, a request whose `Host` header names any other host than the hostname, `localhost`, or these names gets 403, WebSocket upgrades included. |

- **Routes.** A request reaches a route only when its path, as Bun normalizes it in `request.url`, still matches the route's pattern, with the same `params`. Bun matches a route on the raw path, so `/files/%2e%2e/secret` would reach `/files/*` with the URL `/secret`. Such a request goes to `fetch`, or gets 404 without it, as a path that no route matches does. `params` arrive percent-decoded: check one before you put it in a path.
- **Hosts.** Whether a listener is on loopback comes from its `hostname` as its URL normalizes it, so `127.1`, `localhost`, and `0:0:0:0:0:0:0:1` count, and its URL names it in that form, such as `127.0.0.1`. A `Host` header of another form than `name`, `name:port`, `[ipv6]`, or `[ipv6]:port` gets 403.
- **Origins.** The `Host` check stops a web page that points its own domain at `127.0.0.1`, but not one that sends requests to the address itself. So a device checks the `Origin` of WebSocket upgrades, and of requests that change state, as the example does.

## Swaps and faults

- **When it listens:** `serve()` reserves the address, and the listener binds once the instance goes into service. Requests that arrive before the instance is installed wait for it, at most `queueLimit` per listener; beyond that they get 503. `ctx.serve()` works in `powerOn` only, and a `powerOn` in which a `serve()` rejected fails, even when the device caught it. An instance has at most 16 listeners.
- **Hot swaps:** the new instance listens before the old one stops, so requests keep being answered, wherever the two can share the port [without letting in the programs of other users](#other-programs-and-the-port). At `0.0.0.0` and `::` on macOS, and at `::` on Windows, the old one stops first, and until the new one listens, connections are refused, for a moment, up to about a tenth of a second as measured, so clients there try again. Requests in flight on the old instance finish, and its WebSockets close with 1012, "service restart"; clients must reconnect. With a state handover, the requests that arrive during it wait for the new instance and see the restored state, and a response that still streams on the old instance doesn't hold the handover. A swap that fails leaves the old instance listening, and the requests that the new one held get 503. The instances of a `chassis` device hand over in the same way, from one process to the other.
- **Late requests:** a request can still come to the old instance, on a connection that it took before it stopped listening, as from a client far away, whose request comes a round trip behind its TLS handshake. The old instance answers it, and before it retires, it waits for such requests for up to 1 s. Once it has given its state away, or has retired, it answers them with 503, and one that comes just as the instance ends gets no answer: its connection closes.
- **Limits of a handover:** on Linux and Windows, a connection that the system queued for the old listener just as it stops can be reset. Linux queues each connection until its client has sent something, or for about a second, so there, clients far away see more of these resets. It gives such a connection to the new listener instead when `net.ipv4.tcp_migrate_req` is 1, as `sysctl -w net.ipv4.tcp_migrate_req=1` sets it. A request sent on an idle keep-alive connection as the old listener closes it can fail, unless its client retries it, as HTTP clients commonly do for idempotent methods.
- **Cold swaps and restarts:** nothing serves the port from the stop of the old instance to the end of the new one's `activate`, and connections are refused meanwhile. Only as the new instance powers on does it listen for a moment, to check the port: a connection that comes just then is reset, or comes through about a second later, once the client's system has tried again. The new instance listens on the same port.
- **Unplugs and `stop()`** close the WebSockets with 1001, "going away".
- **Crashes and watchdog bites** end the instance's connections, and its requests in flight fail. The reset listens on the same port. When a hot swap is under way, the new instance does, once it has passed its `selfTest`, and requests wait from then on until it has activated. One that is already activating as the old one ends listens once it has. Until the new one listens, connections are refused.
- **Port 0** keeps its port through swaps, restarts, resets, and fallbacks, until the device is unplugged or the rack stops. Each listener on port 0 gets a port of its own, and the next instance's listeners take the ports over by hostname, in the order of their `serve()` calls, also of calls made at once.
- **Stuck threads:** a thread stuck in native code keeps the listeners it hadn't stopped. The system still accepts connections to them, and nothing answers. On Windows, that can be every new connection, also once the old instance listens again. `status()` lists them with the stuck thread. Where a hot swap stops the old listener first, a new instance that gets stuck before the swap is done also keeps the port from the old one, so the device is `faulted` until that thread ends and a swap or a restart brings it back. A [`chassis` device](faults.md#faults-in-native-code) that hangs in native code leaves none: the rack kills its process, and the next instance listens on the same port.

## Conflicts

Two listeners on one port fail with `RACK_HOOK_FAILED`, whatever their hostnames, whether two devices open them or one: a device can't listen on both `127.0.0.1` and `::1` on one port. So does a port that another process holds, a second rack included. `data` names the `listener`, `<hostname>:<port>`, and its `holder`: the device, or `another process`, with the system's code in `cause`. When the rack refuses the address, its message and `listener` hold at most 16 384 characters of the host name, the last `…` where the rack cut a longer one. Only the old and the new instance of a device share a port, during a hot swap, which can also move a listener to another hostname on its port, such as from `127.0.0.1` to `0.0.0.0`. On macOS and Windows, the check doesn't see every program of the rack's own user that holds the port at another address, such as one at `0.0.0.0` while the listener asks for `127.0.0.1`, and the listener then gets the connections to its address.

## Other programs and the port

In a hot swap, the two instances of a device listen on one port for a moment. A system that lets two programs do so can also let in one of another user, which then gets requests that were meant for the rack. So two listeners of racku share a port only where the system, or the rack itself, keeps other users out:

| System | `hostname` | In a hot swap |
|---|---|---|
| Linux | any | The new instance listens first, and then the old one stops. |
| Windows | any but `::` | The same, since the rack guards the port. |
| macOS | one address, such as `127.0.0.1`, or `localhost` | The same. |
| macOS | `0.0.0.0`, `::`, or another name | The old one stops first, and nothing listens for a moment, up to about a tenth of a second as measured. |
| Windows | `::` | The same. |
| macOS | `::ffff:0.0.0.0` | None: the rack refuses such a listener, since nothing would tell of a program that shares its port. `0.0.0.0` takes the same connections. |

- **The guard on Windows:** the rack holds a socket on the port of each listener. It takes no connections, and keeps the programs of other users off the port, also while the device restarts, resets, or is `faulted`, until its listener moves to another port, the device leaves the rack, or the rack stops. Until then, no other user of the machine can use that port number, also at an address at which the rack doesn't listen, and no program of yours can listen at `::` on it. A listener at `::` leaves no room for the guard. When the rack can't take it, such as while another rack of yours guards the port for a listener at another address, the log warns that `the rack can't guard port <port>`, and hot swaps stop the old listener first.
- **While the rack listens,** no program of another user gets its connections, but for a listener at `::` on macOS. There, such a program can listen at `::ffff:0.0.0.0` on the same port. The next hot swap then fails, the device is `faulted`, and the program gets the IPv4 connections until it leaves. So on macOS, listen at `0.0.0.0` or at one address.
- **While nothing of the rack listens** on a port that it doesn't guard, any program can take it: before a start, in a cold swap, a restart, or a reset, and in that moment of a hot swap. On macOS, one that already listens at `::` on the port, which the system allows beside a listener at one address or at `0.0.0.0`, gets the connections from then on. The device then can't start, with the holder `another process`, and is `faulted` after its crash limit, until the port is free and a `restart()` or a swap brings it back. Meanwhile, its clients talk to that program. With TLS, it can't pass for the rack. Once it has gone, macOS frees the port at once, or about 30 s later when the program had clients.
- **Before the old listener stops first,** its instance looks for a program that has joined the port at another address, such as at `::` beside `0.0.0.0` on macOS. Such a program gets none of the listener's connections, but would keep it from listening again. When there is one, the swap fails with `RACK_HOOK_FAILED` and the holder `another process`, and the old instance serves on, also when the swap would have moved the listener. End that program, or move one of the two to another port; a `restart()` moves the listener, since it doesn't look. The look can't tell a program that takes IPv6 connections only, which wouldn't be in the way, from one that would. A `restart()` that leaves the listener at its port works beside the first. Beside the second, the device then can't start, and that program gets its clients.
- **Choose a port below the range of outgoing connections,** which starts at 32768 on Linux, and at 49152 on Windows and macOS. A port in that range can be taken by accident while nothing listens on it, by a connection that a program opens.
- **Clients on the same machine** name the address at which the listener listens, such as `127.0.0.1`. `localhost` can stand for `::1` as well, where any program can listen on the same port, except on Windows while the rack guards it.

## Certificates

`tls` takes `{ cert, key }`, such as `Bun.file()`s of PEM files, or a list of them with `serverName`, from which a client gets a certificate by its server name, and an unknown name the first. Certificates that don't load fail `powerOn`. `listener.setTls(tls)` replaces them while the rack runs: new connections get the new ones, and connections opened under the old ones keep working. Certificates that don't load are rejected with `RACK_INVALID_CONFIG`, and the old ones stay. Where a hot swap [stops the old listener first](#other-programs-and-the-port), so does `setTls()`, once the new certificates have loaded, and connections are refused for a moment. When another program has joined the port and would keep the listener from listening again, `setTls()` rejects with `RACK_HOOK_FAILED`, and the old certificates stay. Should another program take the port just then, the device crashes, and the log says that it `lost its port while its certificates changed`. A listener keeps at most two servers, so a further `setTls()` closes the WebSockets opened before the previous one with 1012.

Bun's WebSocket topics belong to one server, so `ws.publish()` misses the WebSockets on a listener's other server after a `setTls()`. `listener.publish(topic, data)` reaches every server.

## Other sockets

A device may still open sockets with `Bun.listen`, `Bun.connect`, `Bun.udpSocket`, or `Bun.serve`. They close with its instance, and the rack neither sees them nor hands them over.

## Bodies in memory

When a handler answers after an `await`, Bun, up to 1.5.0, writes the head of a body of 15 KiB or more in many small writes, several times slower than a smaller one. `wholeResponse(request, body, init?)` from `racku` builds the `Response` for a body of bytes or text in the form Bun sends in one write, with its `Content-Length` at every size, its answer to `HEAD` included, and the `Content-Type` Bun would give the body; use it in place of `new Response(body, init)`. A stream goes out chunked either way.

## Files

`fileResponse(file, init?)` from `racku` builds the `Response` of a file, a path or a file of `Bun.file()`, which Bun sends from disk as the client reads it, with its `Content-Length` at every size, its answer to `HEAD` included. A relative path resolves against the working directory of the process, as `Bun.file()` resolves it.

- **Its name stays private.** Its `Content-Disposition` is `inline` unless `init` names one, since Bun would send the file's name on disk.
- **Through the HTTP panel.** `httpHandler` sends the panel the file's path, not its bytes, and the panel sends the file itself, as [Requests](http.md#requests) says, unless the two are in [different racks](connected-racks.md#an-http-panel-in-front-of-another-rack).
- **A file that can't be read.** A file that is gone or can't be read when the response goes out fails it, as any error of the handler does.

## Observation

`status()` lists each listener of the installed instance under `listeners`, in the order of their `serve()` calls: its `url`, its `certificates`, with `subject`, `serverName`, and `notAfter`, its `requests` in flight, and its open `webSockets`. The log reports `listening`, `listener handed over`, and `listener closed`, with `data.url`, and `certificates replaced` and `certificates rejected`.
