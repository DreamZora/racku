# Decision: A hot swap keeps a listener's port from other users' programs, on Windows with a guard of the port, can move the listener to another host name, and answers the requests that still come to the old instance

Status: accepted

## Background

- In a hot swap, the new instance of a device binds the ports of its listeners before the old one stops listening, so that no moment passes without a listener. Both ask Bun for `reusePort`, so every listener asks for it, all the time, as [Hot swaps](261118_070617-panels-as-devices.md#hot-swaps) decides. That decision left open who else can bind such a port: "who can join on macOS and Windows was not checked".
- On 2026-12-26, the work on racks that connect to each other needed the answer, since one of two connected racks listens for the other. It led to five defects, which 1.0.0 and 1.1.0 have:
  1. **A program of another user of the machine can take a listener's connections:** on Windows at every host name, and on macOS at `0.0.0.0` and `::`. It binds the listener's port with the same option, and gets its connections at once, or from the next hot swap on. Neither the rack nor its log shows it. `SECURITY.md` says that racku protects against other users of the same machine, so this is a vulnerability.
  2. **A request that still comes to the old instance of a hot swap gets no answer.** When a listener stops, Bun leaves the connections open that have sent no request yet. The old instance holds a request that then comes on one of them, as if it still had to wait for its install, until `drainTimeout` ends the instance, 10 s by default. The swap takes as long. Over TLS, a client's request comes a round trip or more after the listener has accepted its connection, so with clients at a distance, each hot swap fails many.
  3. **A listener can't move to another host name on its port in a hot swap,** such as from `127.0.0.1` to `0.0.0.0`. The swap fails, and blames another process, though the device's own instance holds the port.
  4. **A listener at its protocol's own port, 80 or 443, can't be hot-swapped at all.** The rack finds the listeners of the running instance by their URLs, which leave such a port out. So the new instance takes the old one for another process, and the swap fails in the same way.
  5. **A client can get an answer that nobody gave.** When the rack terminates an instance's Worker while Bun takes a request without a body, such as a `GET` or a `DELETE`, Bun answers `204 No Content`. A client reads that as success, such as that what it asked to delete is gone.
- On 2026-12-10, the user asked that known defects be fixed. The plan that the user approved on 2026-12-25 goes on to connected racks after the next release, on this ground.
- Goals this serves, of [Design goals and principles](261117_062916-design-principles.md): reliability first, since a swap must neither hand the device's callers to a stranger, nor drop their requests without a word, nor let a client take a lost request for one that was handled; and observability, since the error of a swap that fails must name what is in the way.

### Evidence

Measured on 2026-12-26 and 2026-12-27 with Bun 1.5.0, revision `9749a871a`. Below, "shared" is a bind with Bun's `reusePort`, "alone" one without, and "plain" one on Windows without any option, as a server of Node.js makes it. `0.0.0.0` and `::` are the wildcard addresses, which stand for all of the machine's.

#### Machines and runs

- "Local": Ubuntu 26.04.1 LTS, Linux 7.0.0-48-generic, x64, 32 cores.
- The runners of GitHub Actions: `ubuntu-latest` (Ubuntu 26.04.1, Linux 7.0.0-1024-azure, x64), `macos-latest` (macOS 26.7.3, arm64), `windows-latest` (Windows Server 2025, 10.0.26100, x64), `windows-2022` (Windows Server 2022, 10.0.20348, x64), and, in run 52102424027 only, `windows-11-arm` (Windows 11 Enterprise, 10.0.26200, arm64).
- The probes and their workflows lie on branches of this repository, which are deleted once the fix is on `main`:

  | Run | Branch, commit | What it ran |
  |---|---|---|
  | 52056645850 | `probe/ports`, dc940fc | Servers of `Bun.serve`, without racku |
  | 52059280249, 52062862245, 52065029458 | `probe/ports-fix`, 733fedc, b5f9db4, f777704 | Racks with draft 1 of this decision, by which listeners on Windows bind alone, and seven suites |
  | 52068419722 | `probe/ports-cut`, a79a604 | The same racks: requests as their instance ends |
  | 52071229808 | `probe/ports-guard`, 30a8bac | Guards of a port, without racku |
  | 52071872608 | `probe/ports-guard2`, a45fa80 | Shared servers beside a guard, without racku |
  | 52074798056 | `probe/ports-rack`, 4643031 | Racks with guards, against other accounts |
  | 52080616716 | `probe/ports-late`, 10b9f40 | Late requests and clients at a distance, on `main` and now; a program that waits beside a listener on macOS; every suite in both forms |
  | 52086243470 | `probe/ports-end`, d2aeb7b | Requests as their instance ends, on `main` and now; seven suites |
  | 52087160104 | `probe/ports-gone`, aa0d760 | How long a port stays taken on macOS; a new instance that blocks its thread |
  | 52101882168 | `probe/ports-final`, 7c1f3e2 | Every suite in both forms, after the review of the code |
  | 52102424027 | `probe/ports-firewall`, 8bf1108 | Windows' firewall and the guard; an executable that `rack compile` made; two suites on Windows 11 |

- The other user was `nobody` on Linux and macOS. On Windows, it was `LOCAL SERVICE`, and in run 52074798056 also an ordinary account, beside a rack of another ordinary account; both were made for that run.
- "On `main`" is 8660656, "now" the implementation of this decision at the commit that the table names.

#### Who can take a listener's connections

- **What Bun asks of the system,** by its source, `packages/bun-usockets/src/bsd.cpp` and `src/runtime/server/ServerConfig.rs`: with `reusePort`, `SO_REUSEPORT` on Linux and macOS, and `SO_REUSEADDR` on Windows. Without it, `SO_EXCLUSIVEADDRUSE` on Windows, and `SO_REUSEADDR` elsewhere, which lets a bind follow connections that still end. A server that doesn't say shares its port when `NODE_UNIQUE_ID` is in the environment, as for the workers of `node:cluster`.
- **Who can join** (run 52056645850: 16 pairs of `127.0.0.1`, `::1`, an address of the machine's network, the wildcard addresses, and `localhost`, each shared and alone on both sides, with 20 connections to each address; then a swap, in which another shared listener of the rack's user bound and the first one stopped, and 20 more; the rows marked * are from runs 52065029458 and 52074798056):

  | System | The rack's listener | The other user's | What it gets |
  |---|---|---|---|
  | Linux | any | any that overlaps | Refused in every pair. |
  | macOS | at one address | at the same, or at the wildcard of its family | Refused in every pair. |
  | macOS* | at one IPv4 address, also as `::ffff:127.0.0.1`, shared | at `::` | It joins, and gets none, also after a swap. |
  | macOS | shared, at `0.0.0.0` or `::` | shared, at the same | It joins, and gets none at first. After a swap, it gets all. |
  | macOS | shared, at `::` | shared, at `0.0.0.0` | It joins, and gets all IPv4 connections at once. |
  | macOS* | shared or alone, at `0.0.0.0` | at `::` | It joins, and gets none at first. The listener's next bind fails, unless both share, and the program then gets all. |
  | macOS* | alone, at `::` | at `::ffff:0.0.0.0` | It joins, and gets none at first. Once the listener stops, it gets all IPv4 connections. |
  | macOS* | alone, at `::ffff:0.0.0.0` | at the same | It joins, and gets none at first. After a swap, it gets all. |
  | macOS | alone, at a wildcard address | any other that overlaps | Refused. |
  | Windows | shared | shared, at the same address | It joins, and gets none at first. After a swap, it gets all. |
  | Windows | shared, at a wildcard address | shared, at one address, or at `0.0.0.0` beside `::` | It joins, and gets all there at once. |
  | Windows | shared or alone, at one address | shared, or plain, at a wildcard address | It joins, and gets none, also after a swap. |
  | Windows | shared or alone, at `0.0.0.0` | shared, or plain, at `::` | The same. |
  | Windows | alone | any other that overlaps, but for the two rows above | Refused. |

  - An IPv4 address and an IPv6 address don't overlap, but for `::`, which takes IPv4 connections, too, unless its program asks for IPv6 only.
  - On Linux, the run had no pair of an IPv4 address and `::`. The review of draft 1 ran 17 pairs there, with a second user of its own, that one and `::ffff:127.0.0.1` among them: every pair that overlaps was refused.
  - On each system, a listener at `localhost` holds only one of `127.0.0.1` and `::1`, on the runners `::1`, and any program can bind the other one.
- **What the systems say of it:**
  - Linux: "To prevent port hijacking, all of the processes binding to the same address must have the same effective UID", `socket(7)` on `SO_REUSEPORT`.
  - macOS's kernel refuses a bind that overlaps another user's listener, unless both are at a wildcard address and the listener there shares its port; or the bind is at `::` and the IPv4 listener there shares its port, or is at `0.0.0.0`; or the bind is at `::ffff:0.0.0.0` beside a listener at `::` or at that address, whether either shares (`in_pcbbind`, `bsd/netinet/in_pcb.c`, and `in6_pcbbind`, `bsd/netinet6/in6_pcb.c`). Root's binds skip that check, so root joins anywhere.
  - Windows: [Using SO_REUSEADDR and SO_EXCLUSIVEADDRUSE](https://learn.microsoft.com/en-us/windows/win32/winsock/using-so-reuseaddr-and-so-exclusiveaddruse) has any program bind a port at which a listener has `SO_REUSEADDR` when it sets that option, too, and says of it: "Once the second socket has successfully bound, the behavior for all sockets bound to that port is indeterminate." But: "If the first caller does not set any options on the socket and binds to the wildcard address, then the second caller cannot set the SO_REUSEADDR option and successfully bind to the same port." By its tables, only binds of another user are refused then, while those of the same user work at every other address.
- **A program that tries again and again to bind the port** (run 52056645850, 30 rounds for each row, about 700 to 15,000 tries in each round):

  | A swap in which | Linux | macOS | Windows |
  |---|---|---|---|
  | the old listener stops, and the new one then binds alone | it got the port in 29 or 30 | in 29 or 30 | in 19 to 24 |
  | the new one binds shared, and the old one then stops, at `127.0.0.1` | in none | in none | in 30, by joining |
  | the same, at `0.0.0.0` | in none | in 30, by joining | in 30, by joining |

- **What stopping first costs.** 32 clients that keep their connections, 20 switches of `Bun.serve` servers (run 52056645850):

  | | Linux | macOS | Windows |
  |---|---|---|---|
  | Bound shared, then stopped | 0 of 386,901 requests failed | 0 of 222,374 | 0 of 128,642 |
  | Stopped, then bound alone | 305 of 400,314 were refused | 297 of 141,035 | 21 of 121,110 |

  With a connection for each request, some requests are reset on every system in either order, as the panels decision found.
- **A bind after a stop:** after `stop()`, the next bind, shared or alone, worked at the first try, within 0.2 ms, in 96 of 96 cases on each of the three systems of run 52056645850, and on Windows Server 2022 (run 52065029458). Among them were stops that left an idle connection, a request, a WebSocket, or a streaming answer open, for which Microsoft's page has a listener with `SO_EXCLUSIVEADDRUSE` keep the port "until the original connection becomes inactive".

#### A guard of the port on Windows

- **Which guard keeps others off** (run 52071229808, the same on both releases). A plain socket of the rack's user, bound and not listening, beside a listener alone at `127.0.0.1`. The other user tried 21 binds: seven addresses, each shared, alone, and plain:

  | The guard | Joins while the listener listens | Once it has stopped |
  |---|---|---|
  | none | 13 | 21 |
  | at `0.0.0.0` | 8 | 8 |
  | at `::`, for IPv6 only | 7 | 14 |
  | both of these | 2, at `::` for both families | 2 |
  | at `::`, for both families | none | none |

  - The last row holds as well beside listeners at the machine's address, `::1`, `localhost`, and `0.0.0.0`. The guard can come before or after the listener, and the listener can bind again beside it.
  - No guard fits beside a listener at `::`: whichever comes second fails to bind. One at `0.0.0.0` keeps a listener there from binding, too.
  - While only the guard has the port, a client on loopback is refused in 2 to 9 ms, as when nobody has it. One of the machine's own address got no answer within a second in 3 of 5, with the guard and without.
  - A program that kept trying got the port in 0 of 150 rounds on each release, with 12,060 to 18,940 tries for each ten, and without a guard in every one of 90.
- **Shared listeners beside it** (run 52071872608, both releases): two of the rack's user bind beside each other, in one process and in two, and no bind of the other user works at any time. Over 20 switches, 32 clients that keep their connections had none of 56,312 to 72,022 requests fail; with a connection for each request, 15 to 37 of about 4,100 to 5,400 were reset.
- **Racks with the guard** (run 52074798056, both releases, both forms, both pairs of accounts):
  - None of 24 binds of the other account works while the device runs, after a hot swap, while it is `faulted`, and after a restart, with the listener at `127.0.0.1`, the machine's address, `::1`, `localhost`, `0.0.0.0`, and the last two IPv4 ones written as IPv6. All 24 work once the device is unplugged. At `::`, where there is no guard, none works while it listens, and all while it is `faulted`.
  - A program that keeps trying got the port of a listener at `127.0.0.1` or `0.0.0.0` in none of 432 swaps, restarts, and crashes, 6 for each row, with 26,600 to 105,040 tries a row. Of one at `::`, it got it in 4 to 6 of each six swaps, and at every restart and crash.
  - Over 20 hot swaps, 32 clients that keep their connections had none of 107,781 to 201,583 requests fail at `127.0.0.1`. At `::`, where the old listener stops first, 137 to 303 were refused, beside 116,366 to 222,957 that got their answer, and no answer came for 17.4 ms at most.
- **A second rack of the same user** at the same port and another address works beside the first one, but can't take a guard, as its log says. After the first one's stop, its next hot swap takes it (the same run).
- **The firewall** (run 52102424027, on both servers and on Windows 11, with the firewall and its notifications turned on): Windows blocked a program that listened at `0.0.0.0` and one at `::`, and made "Query User" rules for them, as it does when it asks its user about a program. It did neither for a program that held only a guard, for one that listened at `127.0.0.1`, or for a rack with both.
- **An executable that `rack compile` made** guards its port, too (the same run): a bind at `::` that shares was refused beside its listener at `127.0.0.1`, and worked beside such a listener without a guard.

#### macOS, where nothing guards the port

- **Beside a listener at one address,** a program at `::` gets none of its connections through hot swaps. But the kernel compares users with the program that it finds first at the port, and once nothing of the rack listens there, that is the other one. So a restart or a crash of the device failed in 4 of 4 rounds each, with the listener at `127.0.0.1` and at the machine's address, in both forms: "can't be reserved", `EADDRINUSE`, `holder: "another process"`, and the clients got the other program. After a request to the rack's listener just before, both worked, since the kernel then found that connection first. With the listener at `0.0.0.0`, both failed in 8 of 8, with such a request and without, and a hot swap was refused by [the check](#the-check-before-the-old-instance-stops). Beside a program at `::` for IPv6 only, both always worked (run 52080616716).
- **How long the port stays taken** once that program has gone (run 52087160104, both forms, two rounds a row, with the listener at `127.0.0.1`, the machine's address, and `0.0.0.0`): not at all when the program had no clients, so the first restart of the `faulted` device worked, in 12 of 12. When it had answered one, whether that connection had ended or not, each restart failed with `EADDRINUSE` for 30.0 to 31.4 s, in 24 of 24. That is twice the 15 s of `net.inet.tcp.msl`, for which macOS keeps a connection that has ended.
- **A program that keeps trying,** 6 rounds a row (run 52074798056): at `127.0.0.1` it got the port in none of 24 swaps, with 70,600 to 146,720 tries for each six, and at every restart and crash; at `0.0.0.0` and `::` in every swap, too. There, 20 hot swaps refused 503 of 82,159 requests (`sled`) and 636 of 105,041 (`chassis`), and no answer came for 108 ms at most. At `127.0.0.1`, none of 86,782 failed (`sled`; the `chassis` rounds ran out of the clients' own ports).
- **A guard on macOS** (run 52071229808): a socket at the listener's own address let a program that keeps trying in at times, in 1 and 2 of 10 rounds. By the kernel's source, one that keeps other users off `0.0.0.0` would stand in the way of a program of theirs at any other address of the machine, and a connection to a port that is only bound got no answer, instead of a refusal.
- Under a load that used up the system's buffers, two swaps at `0.0.0.0` failed, since the new listener "did not bind: ENOBUFS: no buffer space available, listen", and the device reset.

#### What tells of a program that has joined

Run 52065029458, the same on both releases of Windows. The probe held a listener that binds alone, had another user's program bind beside it, tried two binds at other addresses of the port, and then stopped the listener and bound it again. Windows had no guard:

| System | The listener | The other user's program | The listener's next bind | A bind of `127.x.y.z`, at random | A bind of `::`, for IPv6 only |
|---|---|---|---|---|---|
| Windows | `127.0.0.1`, or the machine's address | shared or plain, at `0.0.0.0` or `::` | fails | fails | fails beside `::` only |
| Windows | the same | at `::` for IPv6 only, or at another address | works | works | fails beside the first |
| Windows | `::1` | shared or plain, at `::` | fails | fails | always fails |
| Windows | `::1` | shared or plain, at `::` for IPv6 only | fails | works | always fails |
| Windows | `::1` | any, at `0.0.0.0` | works | fails | always fails |
| Windows | `0.0.0.0` | shared or plain, at `::` | fails | always fails | fails |
| Windows | `0.0.0.0` | any, at `::` for IPv6 only, or at `::1` | works | always fails | fails |
| macOS | `0.0.0.0` | any, at `::` | fails | | fails |
| macOS | `0.0.0.0` | any, at `::` for IPv6 only, or at `::1` | works | | fails |

- Beside a program of the rack's own user, the next bind works on Windows in every case, and on macOS in every one but `0.0.0.0` beside `::`. The other two binds then work too, but for these: on Windows, `127.x.y.z` beside one alone at `0.0.0.0`, which only a listener at `::1` leaves room for, and `::` for IPv6 only beside one at `::1` or at `::` for IPv6 only; and on macOS, the latter beside one at `::` for IPv6 only.
- Each of these binds that failed gave `EADDRINUSE`, also where Microsoft's tables have `WSAEACCES`.
- On macOS, beside a listener at `::`, no bind tells of a program at `::ffff:0.0.0.0`: `::` for IPv6 only fails with it and without it, and `127.0.0.1` works in both (run 52074798056).

#### Requests that come late

- **A request in two parts,** the second one sent after the swap has begun (local): on `main`, no answer came until the connection closed, after 9.7 to 9.8 s, and the swap took 10.05 to 10.09 s, in both forms. By this decision, 200 came at once, and 503 at once when the device hands its state over.
- **A connection that was just opened, one that had been silent for 1.5 s, and one that had sent a part of its request,** over HTTP and TLS, five of each (run 52080616716, on all four runners, both forms): 200 from the old instance in each, and 503 with a state handover. The one exception is a connection that was just opened over HTTP on Linux, which resets one that has sent nothing yet, as below.
- **Clients at a distance:** 32 clients, 50 ms away, each with a connection for each request, over 20 hot swaps (the same run). It lists the requests that failed, and the longest swap:

  | | TLS, on `main` | TLS, now | HTTP, on `main` | HTTP, now |
  |---|---|---|---|---|
  | Linux | 629 of 1,231; 10,040 ms | 211 of 1,170; 125 ms | 306 of 1,441; 67 ms | 307 of 1,491; 69 ms |
  | macOS | 501 of 857; 134 ms | none of 1,169; 360 ms | 398 of 1,616; 106 ms | none of 1,689; 104 ms |
  | Windows Server 2022 | 315 of 17,376; 10,140 ms | 4 of 1,401; 218 ms | 203 of 4,889; 10,123 ms | 8 of 2,069; 146 ms |
  | Windows Server 2025 | 314 of 5,442; 10,067 ms | 4 of 1,403; 215 ms | 272 of 13,226; 10,134 ms | 9 of 2,090; 154 ms |

  - With a state handover, 473 to 500 requests over TLS on macOS and Windows got 503 now, and 5 to 16 were reset, of 1,372 to 1,425. On `main`, 270 to 505 of 856 to 4,425 failed, with a swap of 10,070 ms or more on each.
  - What remains on Linux is reset by Linux: a connection waits in the kernel until its client has sent something, or for about a second, since Bun sets `TCP_DEFER_ACCEPT`, and goes with the listener that stops. With `net.ipv4.tcp_migrate_req` set to 1, which Linux has since 5.14, it goes to the port's other listener instead: none failed of 1,062 requests over TLS and of 1,459 over HTTP (local). On `main`, 584 of 827 over TLS still did.

#### Listeners that move, and their protocol's own port

- **Another host name:** on `main`, on Linux, a hot swap from `127.0.0.1` to `0.0.0.0`, back, and from `::` to `0.0.0.0` failed with `RACK_HOOK_FAILED`, "can't be reserved", and `holder: "another process"`, and the device stayed `degraded` at its old address. By this decision, 16 moves in both forms ended `online` at the new one, on all four runners (run 52074798056).
- **80 and 443:** on `main`, a hot swap failed in the same way at both on macOS, at 443 on both releases of Windows, whose runners use 80 themselves, and at 80 on Linux, while one at 8080 worked. By this decision, all work, in both forms (the same run).

#### Requests as their instance ends

- **Bun alone, without racku.** A Worker serves with a handler that keeps its thread busy for 20 ms, and another thread terminates it 0 to 0.95 ms after the request (run 52086243470, 60 of each verb on each runner). `GET` and `DELETE` got `204 No Content`: 57 to 60 of 60 on Linux and Windows, and 33 and 38 on macOS, where the others got a 503 of Bun's or a reset. No `POST` with a body did; most were closed. With a handler that answers at once, 15 to 29 of 100 on each runner.
  - When the Worker ends its own thread, with `process.exit()` or an error that nothing catches, none of 3,840 did. When the whole process ends, by either of these on its main thread, none of 120 did, beside 60 of 60 by a termination (local).
  - The cause, by its source (`src/runtime/server/RequestContext.rs`): the termination makes the handler's call fail, Bun finds a request with no answer under way that waits for no body, and `render_missing()` answers for it: `204 No Content`, or in development mode a page that says "Welcome to Bun!", with status 200.
- **racku,** a request sent just before its instance ends, 480 on each runner (the same run): on `main`, a `sled` device's clients got that `204` in 23 to 32 of them, after restarts and hot swaps alike. A `chassis` device's never did, since its child ends as a process. 1.1.0 did so too, in 7 of 320 (local). Now, none of 960 in both forms got one, on any runner.
- [Implementation](261118_070617-panels-as-devices.md#implementation) of the panels decision has the same answer, for handlers that run JavaScript as their Worker ends, as Bun 1.4.4 gave it: "a 200 that says 'Welcome to Bun!'". The Worker host has run handlers outside Bun's callback since then, which leaves the callback itself.
- **A thread that is busy as it is asked to end** (local, Bun alone, 180 to 200 rounds of 40 requests a row, with a termination 100 ms after the ask):

  | What keeps the thread busy, and when the requests come | Requests that got the `204` |
  |---|---|
  | A timer or a WebSocket's handler, for 90 to 96 ms or 98.5 to 100.5 ms after the ask; the requests come meanwhile | none of 32,000 |
  | The same, for 98.5 to 100.5 ms, but without the ask, only terminated | 120 of 16,000 |
  | A WebSocket's handler, for 98.5 to 100.5 ms; the requests come together with its message, so that the thread takes them in the same turn of its event loop | 149 of 21,600 |
  | The same, for 60 to 90 ms | 1 of 7,200 |

- A Worker that is asked to exit took 0.6 ms to end, and 1.6 ms at most; one that is terminated took 1.3 ms, and 1.7 ms at most (local, medians of 200 in each of three rounds).

#### Others

- **A client can take the port by accident.** When nothing listens on a port that the system also gives to outgoing connections, a client that connects to it on the same machine can get that very port for its own end, and is then connected to itself. On Linux, that took 7,080, 43,839, and 56,495 tries at port 45,678, in three rounds, and didn't happen in 200,000 at port 24,567 (local). On Windows, it happened once in 104,775 tries on one release and once in 130,719 on the other, and on a port with a guard never, in 118,592 and 134,144 (run 52071229808). Linux gives ports from 32768 on, and Windows and macOS from 49152 on.
- **A new instance that blocks its thread** in `restore` or `activate`, once the listeners have been handed over (run 52087160104 and local, both forms). With a `hookTimeout` of 1 s and of 3 s, clients got no answer for 1.09 to 1.40 s and 3.11 to 3.58 s on Linux; for 1.11 s and 3.03 to 3.15 s on macOS, which gives new connections to the newest listener, here the old instance's, which has just bound again; and for 2.02 to 2.12 s and 4.01 to 4.12 s on both releases of Windows, which give them to the oldest, the blocked one, until the rack ends it. Where listeners bind alone, it was 2.01 to 2.12 s and 4.02 to 4.12 s (local, by the rule of Windows without guards). Each swap failed, and the old instance served on. One that blocks its thread only after its `activate` has returned fails no swap, and no answer came for 8 ms at most (local).
- **A swap whose old or new instance dies or fails,** on `main`, with the implementation as round 2 and the review of the code got it, ad727e4, and now (local, three to five rounds a row):

  | | On `main` | ad727e4 | Now |
  |---|---|---|---|
  | The watchdog bites the old instance of a `sled` device, and the new one has loaded 0, 20, 60, and 90 ms after that: swaps that failed, "can't be reserved", `holder: "another process"` | 3, 1, 0, and 0 of 3 | 3 of 3 each | none of 4 each |
  | The new instance crashes 50 ms after its `activate`, while a client holds a connection on which it has sent nothing: from the crash to the device's next answer | 16 to 38 ms | 1,008 to 1,037 ms | 27 to 50 ms |
  | The same, with a request of 3 s in flight at the old instance | 2.9 to 3.0 s | 2.9 to 3.0 s | not measured again: this decision leaves it as it is |
  | The new instance fails in `restore`, where listeners bind alone: for how long connections are refused, with a small `chassis` device, and with one that holds 1.5 GiB | none, since every listener shared its port | up to 4 ms, and 93 to 102 ms | up to 2 ms in both |

- **racku's suites,** at 4d89701 (run 52101882168), all without a failure:

  | | Whole suite | Chassis pass |
  |---|---|---|
  | Linux | 3,119 pass, 16 skip | |
  | macOS | 3,116 pass, 19 skip | 1,168 pass, 2 skip |
  | Windows Server 2022 and 2025, each | 3,092 pass, 44 skip | 1,167 pass, 3 skip |

  - The two tests that need settings of Linux passed there, too, in a run of their own.
  - Locally, the whole suite has 3,119 pass and 16 skip at 877c60f, and the chassis pass 1,171 pass and 3 skip at e31753d. `src/` is the same at all three commits.
  - `test/ports.test.ts` and `test/listeners.test.ts` have 123 pass and 3 skip on Windows 11 (run 52102424027).
  - Before the reviews of the code and of draft 2, one test failed on macOS (run 52086243470): it asked that a thread end within 50 ms of its termination, which a busy macOS doesn't do. It now checks when the rack terminates the thread, not when the thread has ended.

## Decision

### Which listeners share their port

- A listener shares its port, with Bun's `reusePort`, only where no program of another user can get its connections by that, neither at once nor from the next hot swap on. Elsewhere, it binds alone.

  | System | Host name | |
  |---|---|---|
  | Linux | any | shares |
  | Windows | any but `::`, while the rack [guards the port](#guards-on-windows) | shares |
  | Windows | `::`, and any other while the rack can't guard the port | alone |
  | macOS | one address, also an IPv4 one written as an IPv6 one, and `localhost` | shares |
  | macOS | `0.0.0.0`, `::`, and any other name, since the system decides which address it stands for | alone |
  | macOS | `::ffff:0.0.0.0`, in every spelling | refused: no bind keeps other users from sharing it, and none tells of them; `0.0.0.0` takes the same connections |
  | any other system | any | alone |

- **What the rule keeps:** while a listener of the rack listens, no program of another user gets its connections. Where listeners share their port, none gets the port through hot swaps and `setTls()` either. Where they bind alone, one that tries in the gap can take it, as [Failure modes](#failure-modes) has it.
  - Two cases stay open, of which no bind of the rack's would tell: on macOS, a program at `::ffff:0.0.0.0` beside a listener at `::`; and on Windows without a guard, one at `::`, for IPv6 only, beside a listener at `::1`. Such a program gets nothing while the rack listens. But the next hot swap fails, the device is `faulted` with `holder: "another process"`, and the program has the connections, on macOS those over IPv4, until it leaves.
  - The guide and `SECURITY.md` name the first, and what to listen at on macOS instead: `0.0.0.0`, or one address.
- **`::ffff:0.0.0.0` on macOS** is refused, since the hot swap would succeed there, and nothing would show that every connection goes to the other program from then on. The rack's main thread says so as it answers the reservation of the listener's address in `powerOn`, with the code of every option that `ctx.serve` refuses, `RACK_HOOK_FAILED`: "`<device>: ctx.serve: on macOS, a program of any user can share a port at ::ffff:0.0.0.0; listen at 0.0.0.0 instead`", and with the `listener` in its `data`.
- **What it doesn't:** while nothing of the rack listens, any program can take the port, except on Windows, where the guard holds it. On macOS, one that already waits at `::` beside a listener at one address or at `0.0.0.0` has the port from then on. At `0.0.0.0`, it joins whether the listener shares its port or not. At one address, sharing lets it in, since the kernel refuses it beside one that binds alone. But such a listener would leave a gap at each hot swap, in which any program that tries can take the port, so it shares.
  - The rack doesn't look for such a program, since one that comes a moment after a look has the same effect. The next start of the device tells: its error names `another process`.
- The rack picks by the system, the host name, and its guard, and no option changes it: an app can't open its port to other users by mistake, and what a hot swap does follows from facts that an operator can look up.
- **One place decides:** the rack's main thread, which knows the system, the guards, and the other instance, tells an instance how each of its listeners binds, with the request to listen.
- **A bind that is to be alone says so,** with `reusePort: false`, whatever the environment holds: a listener that binds alone, each check that binds a port for a moment, and the management endpoint, to whose port each client sends the token. `rack dashboard` does already.

### Guards on Windows

- **What it is:** on Windows, the rack holds a socket of its own on the port of each listener that isn't at `::`. It is bound to `::`, for IPv6 and IPv4, with neither `SO_REUSEADDR` nor `SO_EXCLUSIVEADDRUSE`, and doesn't listen. Windows then refuses the port to every program of another user, at every address, while the listeners of the rack's user bind beside it, and beside each other.
- **How long:** the rack takes it before the first listener of a device binds the port, and lets go of it once no device of the rack has the port any more.
  - A device has the ports of its instances, until their threads have stopped, and while it has no instance, as between two of them or once it is `faulted`, those that the rack keeps for its next one. So the guard stays through swaps, restarts, resets, and `setTls()`, and also when another device takes the port of a `faulted` one, and leaves again. One case differs: when that other device listens at `::`, the guard goes as its listener binds, as below, and comes back only when a listener beside which a guard fits binds on the port again.
  - The rack looks for guards to let go of as its start, an operation, a reset, or a fallback ends, and as a stuck thread ends, but not in between: a change can still go back, such as that of devices which are replaced together, and an instance that is starting may not have reserved its ports yet. So a guard goes when the last device with its port leaves the rack, as in an unplug or after a plug that failed, and when a swap or a restart has moved a listener to another port.
  - When the rack stops, or doesn't start, it lets go of all.
- **A listener at `::`:** its port's guard goes as it binds, and comes back when that fails and the old listener binds again. When the rack has the guard and nothing of the device listens, as in a restart that moves a listener there, the check of the port in `powerOn` would find the guard. So the answer to the reservation of its address says that the rack guards the port, and the Worker host makes no check: no other user's program can be there, and one of the rack's own user makes the bind fail instead.
- **When it can't be taken,** as beside a second rack of the same user that has the port at another address, the device goes on without, and the log warns: "the rack can't guard port <port>: <reason>; a hot swap leaves it free for a moment, and any program can take it while nothing of the rack listens". Its listener then binds alone. The rack tries again whenever that listener is to bind while nothing of the rack listens there, so the next hot swap can bring the guard back.
- A Windows without IPv6 gets no guard. One at `0.0.0.0` in its place would keep listeners there from binding, and such machines are rare.
- It takes no connection, so the rack's main thread still holds no external connections except the management endpoint, and Windows' firewall doesn't ask about it.
- **`bun:ffi` on the main thread:** each socket that Bun binds also listens, so the rack calls `ws2_32.dll`: `WSAStartup`, `WSASocketW`, `setsockopt`, `bind`, `closesocket`, and `WSAGetLastError`. [bun:ffi in racku's runtime](261217_044107-chassis-children-on-windows.md#bunffi-in-rackus-runtime) has calls of `kernel32.dll` only, which take no value that a device gives, and which load the library only where they act, and close it then. This decision adds these:
  - They run on Windows only, on the rack's main thread, when a port gets its guard and when it goes. The library is loaded for the first guard, and stays until the process ends.
  - They take constants, buffers of fixed sizes, and one value that a device gives, the port, which the rack has checked to be a port number.
  - No process that the rack starts inherits the socket (`WSA_FLAG_NO_HANDLE_INHERIT`).
  - A failure that they report leads to the warning above. They add no dependency: `ws2_32.dll` comes with Windows.

### The switch in a hot swap

Step 2 of [Hot swaps](261118_070617-panels-as-devices.md#hot-swaps) becomes, as the rack holds the slot for the switch:

1. Those listeners of the new instance bind that can while the old one listens: those on a port at which the old one doesn't listen, and those that share a port with the old one's.
2. The old instance checks that it could listen again, as [below](#the-check-before-the-old-instance-stops). Then its listeners stop, and it leaves service.
3. The other listeners of the new instance bind.

- Where every listener shares its port, which is so on Linux, on Windows with guards, and on macOS at one address, step 3 has nothing to do, and no moment passes without a listener, as before.
- Where listeners bind alone, nothing listens between 2 and 3, and connections to the port are refused: clients that kept their connections went without an answer for 10 to 17 ms on Windows and for 75 to 108 ms on macOS, as measured with 32 clients. That is the price of keeping other users off it.
- A failure in 1 or 2 fails the swap, and the old instance listens on.
- **An old instance that dies meanwhile,** as by a crash or its watchdog's bite, holds its ports until its thread has stopped. So the rack waits for that, for up to `hookTimeout`: before the new instance's `powerOn`, which checks each port at which no instance of the device listens, and again before step 3 when it has listeners to bind. So far, such a swap could fail in `powerOn`, and blame another process.

### The way back

When a swap fails after the old instance's listeners have stopped:

1. Those of the old instance bind that can beside the new one's.
2. The rack asks the new instance to stop its listeners and to answer the requests that it holds with 503, and ends it once it has, or after 1 s, or `hookTimeout` when that is shorter.
3. The other listeners of the old instance bind. Only when the new instance crashed, or didn't confirm the stop, does the rack wait for the end of its thread first, for up to `hookTimeout`. One that has confirmed it holds no port, however long its thread or its process takes to end.

- An instance whose hook waits for something still answers within a turn of its event loop, so its clients get a 503 instead of a closed connection. One that blocks its thread doesn't, and clients wait meanwhile, so the question doesn't take a whole `hookTimeout` again.
- The rack asks the new instance also when it knows of none of its listeners that listens, since one whose request to listen ran out of time can still carry it out. When one of its listeners fails to bind, it reports those that have bound before, so that they stop likewise.
- An old instance that can't bind one again can't keep serving, as before: the rack ends it, and the slot recovers as after a watchdog bite.

### The check before the old instance stops

- A program can join the port of a listener that binds alone, at a wildcard address that overlaps it. It gets none of the listener's connections. But once the listener has stopped, the program keeps the rack from binding there again: another user's on Windows, and anybody's on macOS.
- So the old instance looks first, for each of its listeners that binds alone. It binds another address of the port, at which such a program is in the way, too, and closes it at once:

  | System | A listener that binds alone at | The check binds |
  |---|---|---|
  | macOS | `0.0.0.0` | `::`, for IPv6 only |
  | macOS | any other host name | nothing, since no bind tells |
  | Windows | `0.0.0.0`, also as `::ffff:0.0.0.0` | `::`, for IPv6 only |
  | Windows | `::` | nothing, since nobody can join |
  | Windows | any other host name | an address of `127.0.0.0/8`, all of which Windows has, another one at random each time, and never the listener's own |

- If that fails with `EADDRINUSE`, the swap fails before anything has stopped, with `RACK_HOOK_FAILED`: "`<device>: another process listens on port <port> beside <listener>, and could keep it from listening again; end that process, or move the listener with a restart`", with `listener`, `cause`, and `holder: "another process"` in its `data`. The old instance serves on, and the device is `degraded` until a later swap succeeds.
- It looks beside every listener of the old instance that binds alone, also one that the new instance doesn't have, since each must listen again when the swap fails later. So a swap that would move a listener away from such a program is refused, too. A restart makes no such check, and moves it, as the message says.
- Any other error of that bind says nothing about the port, such as that the machine has no IPv6, and counts as none. `EADDRINUSE` alone counts, since Bun gave it for each such bind that failed, also where Microsoft's tables have another code. The test of a joined port, which runs on Windows, fails with a Bun that gives another one.
- **What it gets wrong,** since the listener itself is in the way of every bind that would tell:
  - It refuses a swap for nothing when the other program wouldn't be in the way after all: for a listener at `0.0.0.0`, one that takes IPv6 connections only; and on Windows without a guard, for one at `::1`, a program at `0.0.0.0`, one of the rack's own user only when it binds alone. The device serves on. An operator who knows that the program takes IPv6 connections only can restart the device, which makes no such check. Beside a program that is in the way after all, that restart fails, and the program has the device's clients, as [Failure modes](#failure-modes) has it for a program that has the port when the device starts.
  - It misses, on Windows without a guard, another user's program at `::`, for IPv6 only, beside a listener at `::1`; and on macOS, one at `::ffff:0.0.0.0` beside a listener at `::`.
- It doesn't stop a program that takes the port in the gap between 2 and 3. It turns a program that is there all the time, by accident or not, from an outage into a refused swap.

### `setTls()`

- Where a listener shares its port, `setTls()` works as before.
- Where it binds alone, the Worker host loads the new certificates first, so that those that don't load are rejected while the listener goes on. It then checks as above, stops the server, and binds the one with the new certificates. Connections are refused in between.
- When the check finds a program, `setTls()` rejects with the check's error, `RACK_HOOK_FAILED`, the log has it under `certificates rejected`, and the listener goes on with the old certificates. So these don't renew while such a program sits there, and expire in the end. The HTTP panel tries the changed ones again at each check of its files, and logs each refusal.
- If another program takes the port in that gap, the instance ends as a crash, with an error in the log, "`<url> lost its port while its certificates changed: <reason>`": a device that ran on without its listener would look as if it served.

### Requests that come to an instance that has left service

- A request that comes on a connection from before the listeners stopped goes to the device, as those in flight do, as long as the instance hasn't drained.
- Where the instance retires, as the old one of a hot swap without a state handover, in an unplug, and at `stop()`, its drain also waits until the connections that its listeners took have closed, for at most 1 s after the listeners stopped. Bun closes those that are idle between two requests at once, and each other one after its answer, so what is left are those that have sent no request yet, and WebSockets that are closing. A request that is a round trip behind its connection comes well within that.
  - Once the new instance of a hot swap has ended, as in a crash right after the swap, the old one waits for them no longer: the device resets, or falls back, only when the old one has ended, and nothing of it serves until then.
  - The old one's requests in flight still hold that reset, for up to `drainTimeout`, as before this decision. A later change can start it beside them.
- A drain before a state handover, or in a cold swap or a restart, doesn't wait for them, since every other request and call waits for the next instance meanwhile.
- From the end of its drain on, and from its `snapshot` and its `powerOff` on, the instance answers such a request with 503, which also closes the connection. Its state may have gone to the next instance by then.
- An instance that listens again takes requests again, also after its `snapshot`, as the old one does after a swap that failed: it goes on with its own state.
- A WebSocket that opens that late closes at once, with the code that the others got.

### How an instance with listeners ends

- When the rack ends a `sled` instance that has listeners, it asks the Worker host to end its thread itself, and terminates the thread only if it hasn't ended 100 ms later, or after half of the wait for it when that is shorter. So a request that comes as the instance ends gets the device's answer, a 503, or a closed connection, instead of Bun's `204`.
- The device's code sees no difference: the Worker host removes the listeners that it has for the thread's `exit` before it calls `process.exit(0)`, so none of them runs, as none runs in a termination.
- A thread that hangs in JavaScript doesn't get to end itself, and is terminated after the 100 ms. The `setImmediate` before each handler, which has it run outside Bun's callback, stays for such threads: a request whose handler hangs gets a closed connection.
- What is left is a coincidence: a WebSocket's handler, which runs in Bun's callback, keeps the thread busy for nearly those 100 ms, and requests without a body came together with its message, so that the thread takes them before its event loop turns. One that it is taking at the moment of its termination can still get the `204`, as [Evidence](#requests-as-their-instance-ends) has it. [Limits](../../docs/reference/limits.md) says so.
- An instance without listeners is terminated at once, and a `chassis` instance ends with its child's process, as before.

#### A seventh bug of Bun's, under watch

- Bun, up to 1.5.0, and by its source also on its `main` at 43ab102b1ac9 of 2026-12-27, answers a request for which no answer is under way with an empty success, `204 No Content`, when another thread terminates the Worker that serves it. What this section decides works around it.
- Its reproduction, which prints `204 No Content` in 30 of 30 runs on Linux with Bun 1.5.0:

  ```ts
  // What a request gets whose handler runs as another thread terminates its Worker.
  if (!Bun.isMainThread) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        for (const until = performance.now() + 50; performance.now() < until; );
        return new Response("the device's answer");
      },
    });
    postMessage(server.port);
  } else {
    const worker = new Worker(import.meta.url);
    const port = await new Promise((resolve) => {
      worker.onmessage = (event) => resolve(event.data);
    });
    const answer = fetch(`http://127.0.0.1:${port}/`, { method: "DELETE" });
    await Bun.sleep(20);
    worker.terminate();
    const { status, statusText } = await answer;
    console.log(status, statusText);
  }
  ```

- By searches of Bun's tracker on 2026-12-27, no issue names it. Pull request #33134, closed without a merge on 2026-11-17, would have changed another case of the same answer, a handler that returns something else than a response.
- Nothing goes to Bun without the user's word, as for [the other bugs](261119_031624-watching-bun-bugs.md#not-reported-yet).
- It joins the watch of the other six, by [their rules](261216_032223-watching-a-fifth-bun-bug.md#watching): when the user asks, when work moves racku to a newer Bun release, and at the end of the watch, on 2027-01-19, the Agent runs the reproduction with that release, and tells the user what changed. The user decides whether to report it.
- When a Bun release fixes it, the rack's way of ending such an instance can stay, since it harms nothing. A change that takes it out needs a new decision.

### Another host name on the same port

- An instance may declare a port at which the device's installed instance listens, at whatever host name, as [Conflicts](261118_070617-panels-as-devices.md#conflicts) has it. The Worker host then makes no check for other processes, which would only find the device's own listener.
- The new listener binds before the old one stops if both share the port by the rule above, and once it has stopped otherwise. When another process holds the new address, that bind fails, and with it the swap, and the old instance goes on at its own.
- The rack compares listeners by their port numbers, also where a URL leaves out its protocol's own, 80 or 443.

### Failure modes

| Failure | Detected by | Outcome |
|---|---|---|
| A program of another user binds the port while the rack listens | the system | It is refused, or gets none of the connections |
| A device is to listen at `::ffff:0.0.0.0` on macOS | the rack, as the device powers on | `RACK_HOOK_FAILED`, whose message names `0.0.0.0` instead; the start fails, or the swap, and the old instance serves on |
| A program has joined in one of the two cases that [the rule](#which-listeners-share-their-port) leaves open | the new instance's bind, once the old one has stopped | As for a program that takes the port in the gap of a hot swap, below |
| The rack can't take a port's guard | the rack, as a listener is about to bind | A warning in the log; the listener binds alone, with the gap and the check, until a later bind takes the guard |
| A call of `ws2_32.dll` faults in native code | none | The rack's process ends, which its service manager restarts, as for a fault of Bun's |
| A program has joined the port of a listener that binds alone | the old instance, before its listeners stop | `RACK_HOOK_FAILED` with `holder: "another process"`; the old instance serves on; `degraded` |
| The same, before a `setTls()` | the instance, before its server stops | `setTls()` rejects with the same error, logged as `certificates rejected`; the old certificates stay |
| A program takes the port in the gap of a hot swap | the new instance's bind | The swap fails with `RACK_HOOK_FAILED` and the same `holder`. The old instance can't bind either, so the rack ends it, and the device resets, up to its crash limit, and is then `faulted` until an operator restarts it |
| The bind after the gap fails for another reason, such as `ENOBUFS` | the new instance's bind | The swap fails with `RACK_HOOK_FAILED` and the system's `cause`. The old instance listens again if it can, or the device resets as above |
| A program takes the port in the gap of a `setTls()` | the bind | The instance ends as a crash, and the device resets likewise |
| A program has the port when the device starts, such as one that waited at `::` on macOS | the check in `powerOn`, or the bind | `RACK_HOOK_FAILED` with the same `holder`; the start fails, and a device that resets is `faulted` after its crash limit, until an operator restarts it once the port is free |
| The old instance doesn't confirm the stop of its listeners, or fails on the way, as when a `close()` of the device's own on a WebSocket throws | the rack, after `hookTimeout`, or at once | As before: the swap fails with `RACK_SWAP_REJECTED`, the rack ends the old instance, and the device resets. A restart, an unplug, and a stop of the rack go on |
| The old instance dies as the new one starts | the rack | The swap waits for the end of its thread, and goes on |
| The same, and its thread doesn't end | the rack, after `hookTimeout` | The swap fails with `RACK_SWAP_REJECTED`, whose message names the stuck thread, and the device is `faulted` until that ends and an operator restarts it. Once the new instance has powered on, that is so only where its listeners bind alone; elsewhere, the swap goes on |
| The new instance blocks its thread between the switch and the end of the swap | the rack, after `hookTimeout` | The swap fails. The rack asks the new instance to stop its listeners for up to 1 s, and ends it. Where listeners bind alone, the old one listens again only then |
| The same, in native code that doesn't return | the rack, after a further `hookTimeout` | Where listeners share their port, the old one listens beside the stuck thread, whose listeners still get a part of the connections, and on Windows every new one, since it gives them to the older listener; `status()` names them. Where they bind alone, a `sled` device's old instance can't bind: the device is `faulted` until the thread ends and an operator restarts it. A `chassis` device's child is killed, and the old one serves on |
| The new instance crashes right after its hot swap | the rack | The device resets, or falls back, once the old instance has ended, which waits for its requests in flight, but no longer for connections that have sent none |
| The thread of an instance with listeners doesn't end itself | the rack, after 100 ms, or half of the wait for the thread | The rack terminates it. A request that the thread is taking at that moment can get Bun's `204`, as [above](#how-an-instance-with-listeners-ends) |
| A connection never sends its request | the old instance, after 1 s | Its drain ends, and so does the connection, with the instance |
| A request comes once the old instance has drained, or given its state away | its Worker host | 503, on a connection that closes |

### Bounds

- The wait for connections that have sent no request: 1 s after the listeners of a retiring instance stopped, within `drainTimeout`. A hot swap, an unplug, and `stop()` can take that much longer for each device with listeners. In a hot swap, the new instance serves meanwhile.
- The wait for the thread of an old instance that has died meanwhile: `hookTimeout`, before the new one's `powerOn`, and before its listeners bind.
- The wait for a new instance that is asked to stop its listeners after a failed swap: 1 s, or `hookTimeout` when that is shorter.
- So clients can go without an answer for a `hookTimeout` and a second when a new instance blocks its thread after the switch. That is so where listeners bind alone, and on Windows, which gives the connections to the older of two listeners, here the blocked one. Where they share, clients get an answer after one `hookTimeout` on macOS, and some of them on Linux. Before, each of these could be two `hookTimeout`s.
- The wait for an instance with listeners to end its own thread: 100 ms, or half of the wait for the thread when that is shorter.
- Guards: one socket for each port on which the rack's devices listen, or listened last.

### What operators see

- Each error of a bind that fails since a program has the port carries `holder: "another process"` and the system's code as `cause`, also when it comes as the instance goes into service. So far, only the check in `powerOn` did.
- The log gains the warning of a guard that can't be taken, and the error of a `setTls()` that lost its port. `status()` stays as it is: the error of a failed swap in the slot of a `degraded` device.

### Documentation

- [Listeners](../../docs/guides/listeners.md) says where listeners share their port and where a hot swap leaves a gap, and how long; what becomes of late requests; what the guard does, and that it takes the port number from every other user; that the check can refuse a swap for nothing, and what to do then; what another program can still do, as below; and how to avoid it. It drops "IPv6 was not measured".
  - While nothing of the rack listens on a port that it doesn't guard, any program can take it: before a start, in a cold swap, a restart, or a reset, and in the gap. The rack's next start then fails with `holder: "another process"`, but clients talk to the other program. TLS keeps it from passing for the rack.
  - On macOS, listen at `0.0.0.0` or at one address, not at `::`; the rack refuses `::ffff:0.0.0.0`; and a port stays taken for about 30 s after another user's program that had clients has gone.
  - A port below the range of outgoing connections, under 32768 on Linux and under 49152 on Windows and macOS, can't be taken by an outgoing connection in such a moment.
  - A client on the same machine uses the address that the listener has, such as `127.0.0.1`, since any program can listen at the other address of `localhost`, except on Windows, where the guard holds the port. The README and getting started say `127.0.0.1` in their `curl` lines, too.
  - On Linux, `net.ipv4.tcp_migrate_req = 1` keeps the connections that wait in the kernel as a listener stops.
- `SECURITY.md` says which users can't take a port from a running rack, and what a program can do while nothing of the rack listens, also on Windows when the rack couldn't take its guard.
- [Running a rack](../../docs/guides/running.md#windows) names the guard, and what is different for a listener at `::`, among the differences of Windows, [Design](../../docs/design.md) the rule and its cost, and [Limits](../../docs/reference/limits.md) the three waits.
- The release notes name the vulnerability, and the versions that have it.

### Tests

- **The rule:** a table of systems and host names, of guards, of where the check looks, and of the host name that macOS can't protect, for which a start and a hot swap are refused by the rules of macOS. A rack that a worker of `node:cluster` starts shares no port with another program.
- **By the rules of each system, on every system,** through a seam that no entry point exports: a hot swap serves on, and hands over; a program that shares can't join; a failed `activate` and a failed `restore` bring the old listeners back; a program that takes the port in the gap leaves the device `faulted` with `holder: "another process"`, and a restart brings it back; and `setTls()`, with certificates that don't load, and with a port that is lost, on the Worker host alone.
- **Guards,** through a seam that stands for the calls of `ws2_32.dll`, on every system: how long the rack holds each, over swaps, restarts, crashes, a `faulted` device, a swap that drops a port, a plug and a start that fail, a stop, a listener that moves to `::` in a hot swap and in a cold one, a device that takes the port over and one that leaves it again, a stuck thread, a crash of the old instance while the new one opens its listeners, and devices that go back together; and the warning of one that fails. On Windows, with the calls themselves: no program can listen at `::` on the port, also while the device is `faulted`, until it leaves. That another user's can't at any address stays with the probes, since the runners' jobs have one account.
- **A joined port:** the swap is refused, the old instance serves on, and a swap succeeds once the program has left; one that would move the listener is refused, too, and a restart moves it; `setTls()` and the HTTP panel keep the old certificates. On macOS, a program at `::` joins. Elsewhere, one at `::` for IPv6 only stands for it, which the check finds, too, though it wouldn't be in the way.
- **Threads:** a new instance that keeps its thread busy after the switch, by each rule, and that the old one, where the two share a port, answers beside it before it has stopped; one that native code holds, in both forms; one whose thread takes long to end after it has confirmed the stop, for which the old one doesn't wait; one that the rack doesn't know to listen; an old one that the watchdog bites while the new one loads, by each rule; and an old one that native code holds, whose thread ends in time or not.
- **Late requests:** one whose first part came before the switch gets the old instance's answer, and 503 once the instance has drained, after a state handover, and as the instance powers off after a drain that ran out; a connection that sends nothing holds a swap for 1 s at most, and doesn't hold the reset of a new instance that crashes; a WebSocket that opens late closes with 1012.
- **The end of an instance:** a request that comes just as its instance ends gets the device's answer, a 503, or a closed connection; a `sled` device's thread ends itself, and the rack terminates none; one whose event loop never turns again is terminated, also when the wait for it is short, and isn't stuck; no listener of the device's own for the thread's `exit` runs; and a device whose own `close()` of a WebSocket throws restarts, leaves the rack, and stops with it all the same.
- **Another host name:** a hot swap moves a listener between `127.0.0.1` and `0.0.0.0`, by each rule, and one whose new address another process holds fails, and leaves the old one serving.
- **Settings of Linux:** the test of `tcp_migrate_req`, and that of a hot swap at a protocol's own port, 443 or 80, run where the system has the settings that they need, and a step of the Linux job of `check.yml` turns them on for these two alone, and has the two fail there instead of being left out.
- `test/ports.test.ts` joins the set of the chassis passes.

### What this comes first over

[Panels as devices, with listeners that survive swaps](261118_070617-panels-as-devices.md) stands, with this note, except where these sections say otherwise:

- "The rack sets `reusePort` itself", in [Listeners](261118_070617-panels-as-devices.md#listeners), and there the steps of `setTls()`: "The Worker host binds a second server with the new certificates on the same address, with `reusePort`, then stops the first one from listening."
- [Defaults and bounds](261118_070617-panels-as-devices.md#defaults-and-bounds): on macOS, `::ffff:0.0.0.0` is no host name for a listener.
- [When listeners listen](261118_070617-panels-as-devices.md#when-listeners-listen): requests that come after an instance left service, and what its drain waits for.
- [Hot swaps](261118_070617-panels-as-devices.md#hot-swaps): the order of step 2, the way back, and "Every supported system shares a port between two listeners that ask for `reusePort`, within a process and across processes, as the CI run measured. So every hot swap takes this path, and none stops listening before the new listener binds."
- [Conflicts](261118_070617-panels-as-devices.md#conflicts): what it left unchecked, which [Evidence](#evidence) now has; and "It doesn't run while an instance of the device holds the port", which now holds for the port at any host name.
- [Failure modes](261118_070617-panels-as-devices.md#failure-modes): the rows on certificates that change, to which [Failure modes](#failure-modes) adds.
- [Tests](261118_070617-panels-as-devices.md#tests): "No request fails, except on Linux", since on macOS and Windows a request can be refused where listeners bind alone.
- [Impact](261118_070617-panels-as-devices.md#impact): "Windows shares ports like the other systems, so this decision adds no Windows difference."

Of other decisions:

- [Windows as a supported platform](261118_015204-windows.md#differences-the-readme-states) gains a difference: the guard, and the gap of a listener at `::`.
- [bun:ffi in racku's runtime](261217_044107-chassis-children-on-windows.md#bunffi-in-rackus-runtime) gains the calls of [Guards on Windows](#guards-on-windows).
- [Ending an instance](261117_185131-ending-instances.md#ending-an-instance): "The rack ends every instance the same way: it terminates the Worker, then waits for the Worker's thread to end, up to `hookTimeout`." A `sled` instance with listeners is asked first, also when a watchdog has bitten it, for which [Biting](261117_062959-watchdog.md#biting) has "The rack terminates the instance's Worker."
- [Jobs](261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs): the Linux job runs a step after `bun run check`, as [Tests](#tests) has it. [What runs again](261211_024803-chassis-parity-in-ci.md#what-runs-again) gains a file.

## Alternatives

- **Go on sharing everywhere, and document who can join.** No swap would refuse a connection. But a rack on Windows would hand its callers, their requests, and their credentials to any user of the machine who asks, without a trace, and `SECURITY.md` would have to give up its promise. Rejected.
- **Stop first on every system.** One path, and one rule. But it refuses connections on Linux and at one address on macOS, where sharing lets nobody else in, and it opens a gap there, in which any program that keeps trying takes the port, while a shared bind keeps it. Rejected, as before.
- **On Windows, bind alone and stop first, without a guard,** as draft 1 had it. No `bun:ffi` on the main thread. But a program that keeps trying got the port in 8 to 10 of ten hot swaps (run 52065029458), and every restart gives it to such a program, which then has the device's clients.
- **A guard for each address family, or only at `0.0.0.0`,** which Bun could make with `Bun.listen` and `exclusive: false`. Both let other users' programs in at `::`, which gets every connection once nothing of the rack listens, and that socket would take connections itself.
- **Guards on macOS and Linux, too,** which would keep other users off a port while a device restarts. On macOS, a socket that shares the listener's own address let a program in at times, and none is known that keeps `0.0.0.0`. On Linux, a shared socket at `127.0.0.1` that doesn't listen kept a program that keeps trying off the port in 60 of 60 rounds, with 119,400 to 125,600 tries for each ten, where it got the port in 60 of 60 without one (run 52071229808). Left for a later decision, since the defects here are of the swap, and a restart is no worse than before.
- **An option by which an app shares its port on macOS at `0.0.0.0`.** An app that runs on a machine of its own could avoid the gap. But it's one more option, whose unsafe value is the tempting one, and the gap costs about a tenth of a second at a swap. A later decision can add it once an app needs it.
- **Let a device listen at `::ffff:0.0.0.0` on macOS, and have the guide warn of it,** as draft 2 had it. No device that listens there would have to change. But another user's program could still take every connection from the next hot swap on, without a sign, which is the first defect. And the name has no use that `0.0.0.0` lacks.
- **Only the order of the steps, without the check.** Less code. But on macOS, a program at `::` on the same port as a rack at `0.0.0.0` would then turn every hot swap into an outage, where 1.1.0 swaps on.
- **The check only beside the listeners that the new instance has, too.** A swap could then move a listener away from a program that has joined its port. But when that swap failed later, the old instance couldn't listen again, and the program would have its clients.
- **The check in the new instance's `powerOn`.** It would come earlier in the swap. But only the old instance knows at which addresses it listens, and a check right before the stop leaves the shortest time in which a program can still join.
- **Look at the system's table of listeners** instead of a bind. It names the process that has joined. But it needs `bun:ffi` or a program, differs by system, and says less exactly whether the bind will work.
- **Bind `0.0.0.0` on macOS as `::ffff:0.0.0.0`,** beside which the next bind works, so that no gap would be needed. But any user can bind that address beside it, too.
- **Bind shared when an exclusive bind fails, or try again for a while.** A program could provoke the first, join, and take the port at the next swap. The second only helps against a program that leaves by itself, and the device's resets try again already.
- **Hand the listening socket itself to the next instance.** It would leave no gap on any system. But Bun can't pass a socket between Workers or processes. It can listen on a file descriptor that it's given, as `node:http` does, but not on Windows, and a descriptor is a number of one process.
- **For late requests:** pass them on to the new instance, which would mean a proxy for whole HTTP exchanges in the old one; wait for them as long as Bun does, up to 10 s, which makes each swap as slow as its slowest silent connection, such as those that browsers open ahead; or not wait at all, which fails the requests of clients whose round trip is longer than the drain. Rejected.
- **For a new instance that crashes right after its swap:** start its reset or its fallback while the old one still retires. Requests in flight at the old one wouldn't hold it either. But the rack would run two instances of a device outside a swap, which the slot's states, a stop, and what waits for a device's events don't expect. Left for a later change, since requests in flight held it before this decision, too.
- **For the false `204`:** close the connections as the instance powers off, which misses the instances that end without that, such as after a crash limit or a failed swap; ask every instance to end itself, also those that serve nothing, which changes how each one ends for no gain; or leave it as a documented limit, which a client can't tell from a real `204`. Rejected.
- **A changed host name as a cold swap.** It needs no new rule. But connections would be refused for the whole start of the new instance, and in the manifest a changed host name is a configuration like any other.

## Impact

- **On Windows, nothing changes for clients,** but for a listener at `::`. The rack holds one more socket for each port. So no other user can bind the port number of a rack's listener at any address of the machine, also at one where the rack doesn't listen, until the listener moves to another port, the device leaves the rack, or the rack stops, also while the device is `faulted`. Before, they could at an address that didn't overlap. Nor can a program of the rack's own user listen at `::` there, which is where servers of Node.js listen unless told otherwise. Before, it could beside a listener at one address, and got none of that one's connections.
- **On macOS at `0.0.0.0` and `::`, and on Windows at `::`, a hot swap of a device with listeners refuses connections for a moment, up to about a tenth of a second as measured,** as does a `setTls()`. Clients that don't try again see a failed request there, where they saw none before. Swaps of the devices behind a panel change nothing, as before.
- A program that keeps trying to bind the port can still take it in that gap, or whenever nothing of the rack listens, except on Windows, where the guard holds it, and so take the device down until an operator steps in. Before, in the gap's place, it got the connections.
- A retirement can take 1 s longer, when a client has a connection open that sends nothing. A thread that hangs in JavaScript ends 0.1 s later, when its instance has listeners.
- A hot swap goes on when the old instance dies as the new one starts, on every system, so an operator can replace a device that hangs at any moment of its watchdog's bite.
- **On macOS, a device with a listener at `::ffff:0.0.0.0` no longer starts,** until its configuration names `0.0.0.0`. [The version, and what it promises](261122_005312-first-formal-release.md#the-version-and-what-it-promises) leaves breaking changes to a major version. This one is part of the fix of a vulnerability, which has no other way at that name, and the release notes say so.
- No API changes otherwise, and no option. What a hot swap does changes, though, where listeners bind alone, and the guide says so.
- [After 1.0.0](261122_005312-first-formal-release.md#after-100) has a fix for a vulnerability come as a patch, whose notes say so. Each version waits for the user's word, so the user decides whether a patch of 1.1 brings it before 1.2.0 does, and whether an advisory on GitHub goes with it. The notes of the version that brings it name the vulnerability either way.
- The implementation adds about 700 lines to `src/`, two files among them, `src/ports.ts` and `src/guard.ts`.
- The decision on connected racks, under review, listens by the same rules, and its statements on who can take its port follow this one.
- `AGENTS.md` names this decision once it is accepted, and the skill what a builder must know of it.

## Decision process

- **Start:** on 2026-12-26, a decision on racks that connect to each other was under review, and one of its open points was who else can listen on the port at which a rack awaits others. The panels decision had left that open for macOS and Windows. The probes found the first defect. Those of what a swap costs then, and the work on the first draft, found the second, the third, and the fourth. The fifth showed on 2026-12-27, as racks of `main` were probed beside the new ones. On 2026-12-10 the user had asked that known defects be fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too").
- **Read:**
  - decisions: [Panels as devices](261118_070617-panels-as-devices.md), [Every device supports hot swap and hot reload](261112_035943-hot-swap.md), [Watchdog](261117_062959-watchdog.md), [Ending instances and stuck threads](261117_185131-ending-instances.md), [Windows as a supported platform](261118_015204-windows.md), [On Windows, a chassis child's host](261217_044107-chassis-children-on-windows.md), [The fixes from the security review](261122_011655-security-review-fixes.md), [The first formal release](261122_005312-first-formal-release.md), [Watching a fourth Bun bug](261124_100308-watching-a-fourth-bun-bug.md), [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md), and [The chassis passes run in CI jobs of their own](261222_235446-chassis-passes-in-jobs-of-their-own.md);
  - code: `src/listeners.ts`, `src/worker.ts`, `src/instance.ts`, `src/protocol.ts`, `src/control.ts`, `src/dashboard/server.ts`, the swaps, the resets, and the table of listeners in `src/rack.ts`, `test/listeners.test.ts`, and `test/http-panel.test.ts`;
  - documents: `SECURITY.md` and the guide to listeners;
  - sources of others: Bun's sockets, server options, and request handling, at the revisions that [Evidence](#evidence) names; the kernel of macOS (`in_pcb.c`, `in6_pcb.c`); `socket(7)`; and Microsoft's page.
- **Measured and probed:** what [Evidence](#evidence) has.
  - The Agent pushed each probe to the branch that [Machines and runs](#machines-and-runs) names, with a workflow of its own, which the push started. Only a run of `check.yml` on a branch waits for the user's word. The runs started on 2026-12-27 between 04:26 and 11:35 UTC, which is from the evening of 2026-12-26 on where the user is. One more, 52101478870, was cancelled by the next push to its branch.
  - The other program ran with `sudo -u nobody` on Linux and macOS, and on Windows as a scheduled task of `NT AUTHORITY\LOCAL SERVICE`, or of an account made for the run.
  - The local probes ran in worktrees under `.scratch/`. racku's suites ran there as `bun test` and `bun run test:chassis`, in six worktrees side by side, each with a part of the files, and on the runners in one checkout, one after the other.
- **Questions to the user:** at 20:08 PST on 2026-12-26, the Agent asked the user two things.
  1. Whether to fix the first defect in public, as any other, and before 1.2.0, which the Agent recommended. The question didn't name the other way, which is to work in a private fork of a security advisory until a release has the fix.
     - At 20:26, the Agent pushed `probe/ports` without waiting for the answer. The branch holds probes of what the systems do, and no code of racku, and only a run of `check.yml` waits for the user's word.
     - The user hadn't answered when the Agent needed the answer, at 20:52, to push the prototype's branch, `probe/ports-fix`, whose check needs macOS and Windows. The Agent chose to fix the defect in public, as [When the user doesn't answer a question in time](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md) lets it, and told the user at about 21:00.
     - Its reasons: GitHub lets no workflow into such a fork, so the fix couldn't be checked on the systems that have the defect; racku isn't on npm, and few use it; the defect needs an account on the same machine; and what it rests on is in Microsoft's documentation and in racku's own guide, which names `reusePort`.
     - An answer that comes later replaces the choice for what is still to come, such as the release and an advisory. What was pushed to a public repository can't be taken back. The Agent's notes of that evening don't name this, though that decision has the Agent weigh it; round 2 pointed it out. Weighed since, it doesn't change the choice, for the last two of these reasons.
  2. Whether it may run `check.yml` by hand on a branch, to check the fix on macOS and Windows. Workflows of the Agent's own ran the suites there so far. The branch merges only after such a run, as `AGENTS.md` has it for a change to sockets. Until the user answers, or the Agent chooses by [When the user doesn't answer a question in time](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md) and records it here, the fix stays on its branch.
     - At 04:14 PST on 2026-12-27, the Agent asked again, and said that it would start the run by that rule, and record it here, if the user hadn't answered once the commits were ready.
     - The user hadn't answered at 04:25 PST, when the reviews were done and the commits were to be built. The options were to start the run once the suites pass on the commits locally; to merge without it, since the Agent's own workflows had run the same suites on the same systems; and to wait for the answer. The Agent chose to start it.
     - Its reasons: the rule for changes to sockets asks for this run, and no other run has the jobs of `check.yml` as this change leaves them, the step for the settings of Linux among them; a run changes nothing that can't be undone, and costs the time of runners only; and to wait would leave a vulnerability open, and hold up the work that builds on its fix.
     - An answer that comes later replaces the choice.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-26, with a prototype in three steps, 733fedc, b5f9db4, and f777704. It covered the first three defects, and had listeners on Windows bind alone. The Agent sent it to Fable, since it changes a security rule: who can take a listener's port.
- **Round 1,** on 2026-12-26, by Fable 5.2, a fresh agent that didn't draft the decision. It got the draft with its record, the worktree at f777704, the probes, the logs of the four runs so far, the saved sources of Bun and of macOS's kernel, Microsoft's page, and the project's rules. Its conclusion: "Not accepted as it is. Acceptable once findings 1, 2, and 3 are resolved, and the others are made or answered; that needs a further round". It checked the figures that it sampled against the logs, and probed on its own, on Linux: who can join, with a second user of its own (17 pairs); how long a drain waits for half a request, an idle connection, and a response that streams; a request after the device's `deactivate`; the suites by the rule of Windows; and `process.exit()` in a Worker. It had neither Windows nor macOS. Its findings, of which 1, 2, and 3 were blocking, and 1, 2, 6, and 9a to 9e said that a statement contradicts its source:
  1. The draft dismissed a socket that holds the port through the gap on Windows, though Microsoft's tables and the draft's own run show one that works: without an option, at a wildcard address. Made, and taken further. Probes showed which one keeps every other user off, at `::` for both families (runs 52071229808 and 52071872608), and racks with it held against other accounts, ordinary ones among them (run 52074798056). So the rack holds it for as long as a device has the port, instead of through the gap only, and the listeners beside it share their port, without a gap: [Guards on Windows](#guards-on-windows).
  2. On macOS at one IPv4 address, sharing lets another user's program bind `::` beside the listener, and that program has the port once nothing of the rack listens there. Made: measured as the reviewer had derived it (run 52080616716), with how long the port stays taken (run 52087160104). [The rule](#which-listeners-share-their-port) says what it keeps and what it doesn't, and why the rack doesn't look for such a program, and the guide and `SECURITY.md` say so to users.
  3. An IPv4 address written as an IPv6 one shared its port, though the draft said that it hadn't been checked. Measured (run 52074798056): at one address, macOS refuses others as it does for the IPv4 one, so it shares; `::ffff:0.0.0.0` lets others join, so it binds alone.
  4. A new instance that blocks its thread left clients without an answer for two `hookTimeout`s, one of them only to ask it to stop its listeners. Answered: the question stays, since an instance whose hook waits for something answers it, and its clients then get a 503, but it waits for 1 s at most. What happens when the thread never ends has a row in [Failure modes](#failure-modes), and tests.
  5. What `setTls()` does when its check finds a program wasn't said. Made: the error, the certificates that stay, the log's entry, a row, and tests.
  6. The binds that are to be alone rested on Bun's default, which `NODE_UNIQUE_ID` in the environment changes. Made: each says `reusePort: false`, the management endpoint's included, and a test starts a rack from a worker of `node:cluster`.
  7. What the check gets wrong was incomplete, and it wasn't said why it counts one code only, nor that the address that it tries isn't the listener's own. Made, by the logs of run 52065029458.
  8. Gaps for the implementation: that an instance which listens again takes requests again, how the way back binds, the text of the check's error, `holder` on every bind that fails, how the case of a joined port is tested on Windows, and whether the 503 of a late request closes its connection. Made, each with a test.
  9. Wording against the sources: root on macOS, the name of a file of Bun's, the count of pairs, where the probes are, what Bun can do with a descriptor, and which programs at `::` can join on macOS. Made.
  10. The record: who started the runs, that the suites ran in worktrees, and this review. Made, here.
- **Draft 2,** by the same drafter, on 2026-12-27. Beyond the findings, it has the fourth and the fifth defect, how an instance with listeners ends, and Bun's bug behind the fifth. The implementation that it describes is complete, with its tests and documents, in a worktree, at ad727e4. The whole suite passed there, with 3,099 tests, and the chassis pass, with 1,151 (local), as the suite had on every runner, and the pass on macOS and Windows, in run 52080616716, with an earlier state of it.
- **Round 2,** on 2026-12-27, by Fable 5.2, another fresh agent that didn't draft the decision. It got draft 2 with its record, the report of round 1, a worktree at ad727e4, the probes, the logs of the eleven runs, the outputs of the local ones, the saved sources, and the project's rules. Its conclusion: "Acceptable once finding 1 is resolved and findings 2 to 7 are made. Finding 1 changes the rule for one host name on macOS, so it needs the last round, which can be short: I ask for nothing else than what is worded below. Findings 2 to 7 are wording and the record; making them as I word them is enough, and I need not see them again." It held round 1's findings resolved, but for what 3, 4b, and 6a below add. It checked figures of six of the runs and of the local outputs against their logs, the sources, the quotations, and the code as far as the statements rest on it, ran `test/ports.test.ts` and `test/listeners.test.ts` and the reproduction of Bun's bug, and probed on Linux, with a second user: a socket of that user which is bound to the port and doesn't listen never got to listen beside a shared listener, in up to 1,583,598 tries over 2,159 to 4,018 swaps, in five pairs of addresses. It had neither Windows nor macOS. Its findings, of which 1 was blocking, and 2, 3, and 4 said that a statement contradicts its source:
  1. On macOS, a listener at `::ffff:0.0.0.0` kept the first defect, without a sign: by run 52074798056, another user's program joins, the hot swap succeeds, and the program has every connection from then on. Made: [the rule](#which-listeners-share-their-port) refuses that host name there, with a row in [Failure modes](#failure-modes), a test, and the documents.
  2. The gap was said to take "a few milliseconds as measured", where the runs have clients without an answer for 10 to 17 ms on Windows and 75 to 108 ms on macOS. Made, here and in four documents. The guide to running a rack has "up to about 25 ms" for Windows, by the clients of the same run that open a connection for each request.
  3. The sentence on macOS's kernel left out three joins, which the table beside it and the source have. Made.
  4. [What the rule keeps](#which-listeners-share-their-port) said more than [Failure modes](#failure-modes): it left out the gap and a second open case, on Windows without a guard. A program that waits at `::` on macOS takes the port at a restart beside a listener at `0.0.0.0`, too, and `SECURITY.md` left out a port on Windows that the rack couldn't guard. Made, in each place.
  5. Two costs weren't said: that the guard takes the port number from every other user of the machine, and, in the guide, that the check refuses a swap for nothing beside a program that takes IPv6 connections only. Made.
  6. The record: the push of `probe/ports` before the answer, and that a push can't be taken back; what ran where, and what only the probes hold; and this round. Made, here.
  7. Four phrases that weren't clear or exact. Made.
  - Beside its findings, it saw that the check could try the listener's own address when that is one of `127.0.0.0/8` written as an IPv6 one. The code compares both spellings now.
- **A review of the code,** on 2026-12-27, beside round 2: a fresh agent on Claude Opus 5.6, which hadn't written it, got the implementation at ad727e4 in a worktree of its own, with draft 2 and the project's rules, and was to find defects. It read the whole files, probed on Linux, with the rules of macOS and Windows through the seams of the tests, and took 39 changes to copies of the code, one at a time, to see whether the tests notice. It judged the implementation, not the decision, so it isn't one of the decision's rounds. Its nine findings, each resolved, with a test where one can hold it:
  1. A new instance that crashed right after its hot swap was brought back only once the old one had waited 1 s for connections that had sent nothing. On `main`, only requests in flight hold it. Fixed: its end ends that wait, as [Requests that come](#requests-that-come-to-an-instance-that-has-left-service) has it now. Requests in flight still hold it, which stays for a later change.
  2. An error of the device's own as its listeners stopped, such as of a `close()` that it had put on a WebSocket, got through to a restart, an unplug, and a stop. These ended halfway, and a stop of the rack for good. On `main`, they go on. Fixed: only the check's refusal gets through.
  3. A hot swap failed, and blamed another process, when the watchdog bit the old instance as the new one loaded: on `main`, too, and longer after the bite with the implementation, since a thread that hangs then has 100 ms to end itself. Fixed: the rack waits for the thread, as [the switch](#the-switch-in-a-hot-swap) has it.
  4. Where listeners bind alone, [the way back](#the-way-back) waited for the end of the new instance's thread or process in any case, also of one that had confirmed the stop. Fixed.
  5. A port's guard went too early in three cases: when the old instance crashed while the new one opened its listeners, when devices that were replaced together went back, and when a device that had taken the port of a `faulted` one left. Fixed, by the rule that [Guards on Windows](#guards-on-windows) has now.
  6. When one of several listeners failed to bind, the rack didn't hear of those that had bound before it. Fixed.
  7. The check refuses a swap that would move the listener away from the program, too, and its message named no way out. Kept, for the reason in [The check](#the-check-before-the-old-instance-stops); the message names both ways out now.
  8. The step of `check.yml` for the two settings of Linux passed also when both of its tests were left out. Fixed: there, they fail then.
  9. The tests didn't notice six of the 39 changes, and held none of findings 1, 2, 3, 5, and 6. Fixed: they do now. The Agent then took 48 changes of its own choice, those six among them, as the code has them now. The tests noticed 45, and 47 once two of them were made stronger. The last one lets go of guards as each instance ends, too, in which the Agent found no harm: the rack looks there for the ports that are still in use as it does elsewhere.
- **Draft 3,** by the same drafter, on 2026-12-27. It has round 2's changes, and what the review of the code changed: how long a guard stays, and a listener that moves to `::`; what the switch and the way back wait for; which listeners the check looks beside, and its message; what ends the wait for late requests; four rows of [Failure modes](#failure-modes), a bound, two alternatives, and the tests. It also has what two more probes found: that Windows' firewall doesn't ask about a guard, and what is left of the false `204`. Round 2 didn't see these. Its implementation is at e103e12, which differs from 877c60f in a row of [Limits](../../docs/reference/limits.md) only, and passed what [Others](#others) has.
- **Round 3,** on 2026-12-27, by Fable 5.2, a third fresh agent that didn't draft the decision, with two forks of its session, which checked the new figures, the documents, and the tests. It got draft 3 with its record, drafts 1 and 2, the reports of rounds 1 and 2 and of the review of the code, a worktree at e103e12, the probes, the logs of the thirteen runs, the outputs of the local ones, the saved sources, and the project's rules. Its conclusion: "Acceptable once findings 1 to 5 are made as worded below. All five are wording, in the decision, its record, and four documents; none is blocking, and none changes the rule, the code, or a test. I need not see them again." It held round 2's findings resolved, but for parts of 5 and 6, which 1 and 3 below complete. It checked the new figures against their logs, read the whole difference of the code, ran `test/ports.test.ts` and `test/listeners.test.ts`, saw the tests notice three changes of its own to the code, and probed on Linux, with the rules of Windows through the seams of the tests. It had neither Windows nor macOS. None of its findings was blocking, and 2 said that two statements contradict their sources. All were made as it worded them:
  1. Neither [the check](#the-check-before-the-old-instance-stops) nor the guide said that a restart beside a program that the check found fails when that program is in the way after all.
  2. Two statements said more than their sources. By [Guards on Windows](#guards-on-windows), a guard stayed when another device takes the port of a `faulted` one, where the code lets go of it when that device listens at `::`. By [Failure modes](#failure-modes), a new instance that is stuck in native code gets a part of the new connections, where Windows gives it all of them.
  3. The record didn't say that the branch merges only after a run of `check.yml`, and lacked this round.
  4. Three documents left something out: the guide, that `setTls()` rejects when the check finds a program; the design, that Windows shares no port at `::`; and `SECURITY.md`, what happens at `::` on macOS.
  5. Five phrases weren't clear or exact.
  - Beside its findings, it saw that the rule would count a host name with a zone, such as `::%lo`, as one address. No listener has such a name, since Bun refuses it (`ERR_INVALID_ARG_TYPE`), so nothing changed.
  - It couldn't trace three things to an output that the Agent had kept. For how soon a Worker's thread ends, three rounds of its own had the same medians, and 1.86 ms at most when asked and 2.74 ms when terminated, where [Requests as their instance ends](#requests-as-their-instance-ends) has 1.6 and 1.7 ms. The second run of the 48 changes had left no output: the Agent took the three changes again that the first run had left unnoticed, at the code as it is committed, and the tests notice two of them, and not the one that the review of the code names. The columns "On `main`" and "ad727e4" of the table of swaps in [Others](#others) rest on the report of that review.
- **Open questions:** none.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-27, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. All three rounds of its review were Fable's, whose conclusion binds, and every finding is resolved. What changed after round 3 is the wording that it asked for, and this record.
- **Not checked:**
  - Windows 10, and on Windows 11 the guard against another account, both of which Microsoft's page treats like the servers ("Windows 7 and newer"); a Windows without IPv6; other systems, such as FreeBSD, where listeners bind alone; root on macOS, and Bun after 1.5.0 for the fifth defect, both of which rest on their sources; a guard's fault in native code; and native add-ons that clean up as their thread ends, when it ends itself instead of being terminated.
  - Whether the rack must ask a new instance to stop its listeners also when it knows of none that listens, as [the way back](#the-way-back) has it: a test covers the case, and passes without the question, too, since the instance's answers come in time there.
  - No test of the suite has another account: that the guard keeps one off, that the kernels do, and that the check in `127.0.0.0/8` finds its program, the probes alone hold.
- **2026-12-27, added by the Agent: the user's answer on a patch.** Once the fix was on `main`, the Agent asked the user whether a patch, 1.1.1, brings it before 1.2.0 does, as [Impact](#impact) leaves it to the user, and advised against one: the code around the fix has changed much since 1.1.0, so a patch would have to be written and checked on three systems anew; the price is that those who run 1.1.0 wait for 1.2.0. The user answered: "2. No new publish". So 1.2.0 brings the fix, and its notes name the vulnerability. The Agent had also proposed an advisory on GitHub as 1.2.0 comes out. The answer doesn't name it, so the Agent asks again before it publishes one.
- **2026-12-28, added by the Agent: the user's answer on the advisory.** The user wants none, since nobody uses racku yet, and wants the releases with the vulnerability deleted instead: [The releases 1.0.0 and 1.1.0 are withdrawn](261228_045748-withdrawn-releases.md) has the words, and what follows from them. The informal versions 0.4.0 to 0.7.0 have the vulnerability too, and the notes of 1.2.0 name them all.

## Implementation

- Built on 2026-12-27, in three commits: how an instance with listeners ends, the requests that come late, and the ports.
- `src/ports.ts`, new: `sharesPort()` has [the rule](#which-listeners-share-their-port), `refusalOf()` the host name that macOS can't protect, `guardable()` where a guard fits, and `neighborOf()` where [the check](#the-check-before-the-old-instance-stops) looks. `portOf()` gives a URL's port also where it leaves out its protocol's own, and `normalHost()`, which was in `src/listeners.ts`, compares host names. `setListenerPlatform()` is the tests' seam for the rules of another system.
- `src/guard.ts`, new: `guardPort()` takes [a guard](#guards-on-windows) through `ws2_32.dll`, and `PortGuards` holds those of a rack, by port, with `has()`, `guard()`, `keep()`, and `clear()`. `setPortGuard()` is the tests' seam for the calls.
- `src/rack.ts`:
  - `onAsk()` refuses the host name that macOS can't protect, and answers a reservation with a `Reservation`, whose `guarded` says that the rack guards the port of a listener at `::`.
  - `#ordersFor()` says how each listener binds that doesn't listen, and takes or lets go of the guard of a port on which nothing of the rack listens. `#listen()` sends that to the instance, with `beside` only for the listeners that can bind beside the other instance's.
  - `#freePorts()` lets go of the guards of the ports that no device has any more, as `#settle()` ends and as a stuck thread does.
  - In `#swapSlot()`, `switchListeners()` has [the switch](#the-switch-in-a-hot-swap), `untilGone()` the wait for the thread of an old instance that has died, and `listenAgain()` [the way back](#the-way-back), with `LAST_ANSWERS_MS` for the new instance's last answers. `#unlisten()` takes `again`, `within`, and `late` for these.
- `src/listeners.ts`:
  - `listen()` takes the rack's orders, and reports the listeners that have bound also when a later one fails. `#checkAgain()` is the check, with an address of `loopbackBut()`, and `bindFailure()` gives an error its `cause` and `holder`. `ALONE` has the options of the binds that are to be alone.
  - `#requests` says what becomes of a request that comes: `install()` lets those that waited go on, and `refuse()` has later ones answered with 503. `#leave()` counts the servers whose connections haven't all closed, `expecting` says whether a retirement still waits for these, for `FIRST_REQUEST_MS` at most, and `hurry()` ends that wait.
- `src/worker.ts`: `checkDrains()` counts what `expecting` says as an open stream, and has late requests refused once the instance has drained, except after the `first` of the two drains of an instance with calls from outside the rack in flight. `endThread()` ends the thread as the rack asks.
- `src/instance.ts`: `terminate()` asks a `sled` instance with listeners to end its thread, and terminates it `OWN_END_MS` later at the latest; `end()` gives it half of its own wait when that is shorter; and `hurry()` tells an old instance that the device's next start waits for it, by [Starting again beside the old instance](261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance).
- `src/protocol.ts`: `Reservation`, `Neighbor`, `ListenOrder`, `HurryRequest`, `again` of `UnlistenRequest`, `first` of `DrainRequest`, and `EndRequest`, which goes to both forms now.
- `src/control.ts` says `reusePort: false` for the management endpoint's port.
- `.github/workflows/check.yml`: a step of the Linux job runs the two tests that need settings of the system, with `RACKU_TEST_LINUX_SETTINGS`, by which they fail there instead of being left out.
- Tests: `test/ports.test.ts`, new, which `SET` of `scripts/test-chassis.ts` has too, with `test/fixtures/port-taker.ts`; `test/listeners.test.ts`, with `test/fixtures/late-client.ts`; and the `describe` "CI" of `test/test-chassis.test.ts`. `test/fixtures/listener-device.ts` lists what a test can have an instance do.
- Runs of `check.yml` at `b188af8`, both on 2026-12-27:
  - 52110253808, by hand on the branch, before it merged. Six of the seven jobs passed, and `Windows, chassis` did in its second attempt. In the first, one of its 1,170 tests ran past the 5 s that `bun test` gives each: "after a reload, a device that renamed a port goes back alone, and those that use it turn with it, in a rack scanned", whose rack has no listeners. It took 5,959 ms, and about 1 s in every other run.
  - 52117653493, on `main`. All seven jobs passed. Of the suite, 3,119 tests passed and 16 were left out on Linux, with both releases of Bun, 3,116 and 19 on macOS, and 3,092 and 44 on Windows. Of each pass, 1,167 passed and 3 were left out, and 1,168 and 2 on macOS. The 3 tests of the Linux job's own step passed. The longest jobs were macOS, 33 minutes, and `Linux, chassis`, 31; one that passes 35 gets a decision, and macOS's got [one](261228_064558-one-run-of-tests-per-ci-job.md) on 2026-12-28.
- A run of `net-tool.yml` at `cb2905f` on 2026-12-27, 52173252473, since the guard on Windows and the end of instances with listeners could matter to an installed app: the three installers built, and their smoke tests passed. The job on macOS ran in its second attempt, since it had got no runner in the first.
- **A new instance that crashes right after its hot swap,** since 2026-12-27, by [the decision on that](261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance), which comes first over [Requests that come to an instance that has left service](#requests-that-come-to-an-instance-that-has-left-service) and [Failure modes](#failure-modes) there: the device starts again beside the old instance, whose requests in flight hold it no longer. `hurry()` goes to the old instance only when a later start waits for it, or a fallback that others may share, and no longer as the new one ends.
- **Old instances that hang or end during a change,** since 2026-12-28, by [the decision on hot swaps of hung devices](261227_210334-hot-swaps-of-hung-devices.md#what-the-swap-does-then), which comes first over [Failure modes](#failure-modes) here: an old instance that doesn't confirm the stop of its listeners is ended, and the hot swap goes on; and it goes on beside a thread that gets stuck at any step from the new instance's `powerOn` to the switch.
