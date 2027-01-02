# The documentation of racku

This directory holds the documentation of racku, for builders of apps on it, people and agents alike. The [README](../README.md) introduces racku.

## Start here

- [Getting started](getting-started.md): an app of your own, outside this repository, from adding racku to changing a device while the rack runs.

## Understand racku

- [Concepts](concepts.md): how a rack works, from slots, devices, and connectors to the backplane, firmware, swaps, and faults.
- [Design](design.md): why racku is built this way, what each choice costs, and the limits that remain.

## Guides

Each guide covers one part of racku. Together they build one small app, a greeter, file by file: its connector in Connectors, its device in Devices, its manifest in Racks, its web device in The HTTP panel, the program that runs it in Running a rack, and its test in Testing a device. Read those six in that order; the others stand on their own.

- [Connectors](guides/connectors.md): contracts between devices, with RPC methods, events, schemas, and versions.
- [Devices](guides/devices.md): device files, hooks, the context, background work, errors, the environment, the Worker that a device shares with racku, and needs from configuration.
- [Racks](guides/racks.md): manifests, scanned racks, shared instances and own copies, the plan file, and the options that tune a rack.
- [Hot-plug devices](guides/hotplug.md): directories of devices that come and go with their files, every needs that reach them, extension points, and commands that hosts discover.
- [The HTTP panel](guides/http.md): routes, requests and a file store, WebSocket and a chat room, certificates, and the `http/v2` connector.
- [Running a rack](guides/running.md): the `rack` command, running a rack from another program, `rack dev`, running a rack from code, a rack in one executable, the processes of `chassis` devices, and Windows.
- [Testing a device](guides/testing.md): the bench, its stubs, swaps, devices behind a panel, and crashes and hangs.
- [Binary data and streams](guides/data.md): moving and sharing buffers, streaming bytes in calls, and what crosses the process of a `chassis` device.
- [Listeners](guides/listeners.md): HTTP and WebSocket servers that devices open, which the rack hands over across swaps, and the bodies and files they answer with.
- [Updates](guides/updates.md): swaps, reloads, changed plans, fallback, rollback, and history.
- [Faults and overload](guides/faults.md): crashes, hangs and watchdogs, stuck threads, devices in child processes for faults in native code, and bounded backlogs.
- [Managing a running rack](guides/managing.md): `rack ctl`, the dashboard, and the management endpoint.
- [Connected racks](guides/connected-racks.md): a switch and an uplink, through which a rack uses devices of another one, their token, TLS, what crosses, failures, a copy kept from events, and updates of either rack.
- [Storage devices](guides/storage.md): `memkv` and `sqlite`.
- [AI formats](guides/ai.md): `racku/ai`, the forms of chat, generation, and decision APIs and their converters, the container, vendors and the AI device, the connectors, a gateway, and agents that call tools in turns.

## Reference

- [API](reference/api.md): every export of `racku`, `racku/std`, `racku/bench`, `racku/ai`, and `racku/racks`.
- [AI formats](reference/ai.md): what maps to what in `racku/ai`, API by API, the endpoints that requests go to, vendors' settings, the request functions, the AI device and its clients, the agent loop, and the container.
- [The rack command](reference/cli.md): its commands, exit codes, flags, operations, and environment variables.
- [Error codes](reference/errors.md): `RackError`, and the codes of the rack, of the standard devices, and of `racku/ai`.
- [Reports](reference/reports.md): what `status()`, `metrics()`, `history()`, and the log report.
- [Limits](reference/limits.md): every bound, timeout, and default, and what happens beyond it.
