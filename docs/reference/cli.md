# The rack command

## Commands

| Command | Does |
|---|---|
| `rack start [manifest]` | Starts the rack in `manifest`, `rack.ts` in the current directory by default. |
| `rack dev [manifest]` | Starts the rack, then reloads the devices whose files change. |
| `rack plan [manifest]` | Prints the plan without starting the rack. For a scanned rack, `--write` writes the plan file, and `--check` checks it. |
| `rack compile [manifest]` | Packages the rack in `manifest` into one executable, as [A rack in one executable](../guides/running.md#a-rack-in-one-executable) describes, and prints each device it packaged with its firmware hash, and the executable's path and size. A device that fails to build fails it, with exit code 1, and no executable is written. |
| `rack ctl <operation>` | Operates the rack that runs from the current directory, as [Managing a running rack](../guides/managing.md) describes. |
| `rack dashboard` | Serves a page in the browser that shows the rack that runs from the current directory, and operates it, as [Flags of rack dashboard](#flags-of-rack-dashboard) describes. It prints the page's URL, which holds a token: whoever has the URL can operate the rack. |

## Exit codes

| Code | When |
|---|---|
| 0 | The rack shut down in order, or `rack dashboard` closed on a signal. |
| 1 | The rack failed to start, or a second stop came during the shutdown and ended it at once. `rack dashboard` couldn't start, such as on a `--port` that is taken, or a `--token-file` that it can't read. An executable got `--racku-chassis-host` as its first argument without the channel, or the token, of its rack's chassis bridge, such as by hand, as [The command line of an executable](#the-command-line-of-an-executable) describes. |
| 2 | The command line is wrong, such as an unknown command or flag, a `--port` that isn't a port number, or a `--log-limit` below 1 000. |

## Flags of rack start and rack dev

`rack start` watches the hot-plug directories of a scanned rack, and applies the changes of its hot-plug devices alone, as [Hot-plug directories under rack start](../guides/running.md#hot-plug-directories-under-rack-start) describes; `rack dev` watches the whole base directory, passing over `node_modules` and dot directories but for the hot-plug directories that lie there. Neither sees a change outside the base directory, where a link may lead: it applies at the next reload.

| Flag | Meaning |
|---|---|
| `--no-plan` | Run a scanned rack without its plan file: the dependency graph and the priorities alone decide the order. See [The plan file](../guides/racks.md#the-plan-file). |
| `--no-watchdog` | Turn off every watchdog, as the `start()` option `watchdog: 0` does, such as while a debugger holds devices at breakpoints. It wins over the `watchdog` of the manifest's [options](../guides/racks.md#options-that-tune-the-rack). |
| `--control-port <port>` | Open the management endpoint on loopback TCP at this port, with a token, in place of the Unix socket. See [Who can connect](../guides/managing.md#who-can-connect). |
| `--log text`, `--log json` | `text`, the default, prints one line per entry, `[device] level message data`, with warnings and errors on stderr. It writes details that JSON can't hold, such as circular ones, as their `String()` in quotes, as it writes any string, and `(data cut)` in place of a device's details that the rack cut. `json` prints each entry as one line of JSON on stdout, warnings and errors included: `{ time, level, device?, message, data?, cut? }`, with `cut: true`, and no `data`, for a device's details that the rack cut. A `bigint` in `data`, boxed or not, is written as a string ending in `n`, and details that JSON can't hold, such as circular ones, as their `String()`. A device's details are cut when they take more than 4 096 characters as JSON, and are what JSON writes of the values themselves, written in the device's own thread: a `Buffer` by its own `toJSON`, as `{ "type": "Buffer", "data": [...] }`, and an `Error` by its own fields, without its message, as [The log](reports.md#the-log) describes. An error in the `data` of the rack's own entries, such as `<device>: deactivate failed`, is in its reported form, so its code and message stay whatever its data holds. Both write at most 16 384 characters of an entry's message, also of the entries that `rack start` and `rack dev` log without the rack: a longer one is its first 16 383 characters and `…`, as [The log](reports.md#the-log) describes. The text log escapes the message's control characters, so its line can be longer. |
| `--log-limit <entries>` | The most entries of one level that an instance of a device logs in each window of 10 seconds, as the `start()` option `logLimit`: an integer of at least 1 000, which is the default. It wins over the manifest's `logLimit`. See [The log](reports.md#the-log). |
| `--stop-on-stdin-close` | Read standard input, drop what arrives, and shut down in order when it closes, as on `SIGTERM`. Signals and `rack ctl stop` work as before: whichever comes first starts the shutdown, and a second one ends it at once. |

## Flags of rack plan

| Flag | Meaning |
|---|---|
| `--write` | Write the plan file of a scanned rack. |
| `--check` | Exit with code 1 while the plan file is missing or no longer fits the devices, such as in CI. |

The two exclude each other, and a rack placed by hand takes neither.

## Flags of rack compile

| Flag | Meaning |
|---|---|
| `--outfile <file>` | The executable's path. By default, the rack's name next to the manifest, with `.exe` for Windows. |
| `--target <target>` | One of Bun's targets, such as `bun-linux-arm64` or `bun-windows-x64`, for an executable of another system; Bun downloads that system's runtime once. By default, the executable is for the system that compiles it. |

## Operations of rack ctl

`rack ctl` runs one operation of the rack handle on the rack whose base directory is the current directory, prints its result as JSON, and exits with code 0, or prints the error and exits with code 1. It waits 60 s for the answer to a read, and 10 minutes for an operation that changes the rack, as [Limits](limits.md#rack-ctl) gives.

- It prints the members of the result, and those of each array and object down to the eighth level, one to a line, indented by two spaces for each level, as `JSON.stringify(value, null, 2)` does. An array or an object at the ninth level or deeper prints compactly, on the line of its member. The rack's reports nest eight levels at most, so only the data of an error or of a log entry can print so, and what `rack ctl` prints stays under 18 times as long as the rack's answer, however deep that data nests.
- The errors in a report or a result that it prints are in their reported form, with their `cut`, as [Errors in reports](reports.md#errors-in-reports) describes.
- A failed operation whose error carries `cut: true` prints its code and message, as any failed operation does, and a second line on standard error, which says that the rack cut the error; it exits with code 1.
- A result that the rack couldn't write, which only a defect of racku causes, prints `null`, and on standard error that the rack ran the operation but couldn't write its result, and that the rack's log says why; it exits with code 0, since the operation ran.
- An answer other than HTTP 200 prints `the rack answered <status>`, and after it the error's code and message when the answer holds the JSON of an error, as the HTTP 500 of an endpoint that failed to answer does; it exits with code 1.

| Operation | Runs |
|---|---|
| `rack ctl status` | `status()` |
| `rack ctl metrics` | `metrics()` |
| `rack ctl reload` | `reload()` |
| `rack ctl swap <device> [source]` | `swap(device, source?)` |
| `rack ctl restart <device> [--no-cascade]` | `restart(device)`, or `restart(device, { cascade: false })` |
| `rack ctl rollback <device> [--to <firmware>]` | `rollback(device)`, or `rollback(device, { to })` |
| `rack ctl history [device]` | `history(device?)` |
| `rack ctl events [--after <seq>]` | `events(after?)`: the records of the rack's recent events, oldest first |
| `rack ctl stop` | `stop()`, which shuts the rack down in order |

## Flags of rack ctl

| Flag | Meaning |
|---|---|
| `--dir <path>` | Operate the rack whose base directory is `path`, in place of the current directory. |
| `--url <url>`, `--token-file <file>` | Reach a rack's TCP endpoint at `url` from anywhere on the machine, with the token on the first line of `file`, or else `RACK_CONTROL_TOKEN`. No flag takes the token itself, since every user on the machine can read a command line. |
| `--no-cascade` | With `restart`: leave the device's consumers running. |
| `--to <firmware>` | With `rollback`: go back to this firmware, which the history keeps. |
| `--after <seq>` | With `events`: only the records whose `seq` is greater than `seq`, a whole number of 0 or more. Another value is a wrong command line, with exit code 2. |

## Flags of rack dashboard

```sh
rack dashboard [--dir <path>] [--port <port>]
rack dashboard --url <url> [--token-file <file>] [--port <port>]
```

`rack dashboard` runs as a process of its own, and listens on `127.0.0.1` only. It prints one line with the page's URL, whose fragment holds a token that is new at each start:

```text
dashboard of /srv/shop-api at http://127.0.0.1:43117/#token=<token>
```

- It reaches the rack through its management endpoint, as `rack ctl` does, and finds the endpoint again for each request. So it starts while no rack runs, and follows a rack that stops and starts again for the same base directory.
- Through the page, whoever has the URL can read the rack, and reload, swap, restart, roll back, and stop it, as `rack ctl` does. A swap there rebuilds the device's own file: a swap to another file stays with `rack ctl` and code, and plugging and unplugging with code and the management endpoint.
- It also prints a line when the rack stops answering, and when it answers again, and one line per operation it forwards, with `ok`, or the error's code and message. It prints the token nowhere else.
- It closes on `SIGINT` and `SIGTERM`, and on Windows `SIGBREAK`, with exit code 0.

| Flag | Meaning |
|---|---|
| `--dir <path>` | Serve the dashboard of the rack whose base directory is `path`, in place of the current directory. |
| `--port <port>` | Listen on this port, in place of a free one. A port that is taken ends `rack dashboard` with exit code 1, naming the port. |
| `--url <url>`, `--token-file <file>` | Reach a rack's TCP endpoint at `url`, with the token on the first line of `file`, or else `RACK_CONTROL_TOKEN`, as `rack ctl` does. `--dir` with `--url`, and `--token-file` without it, are wrong command lines, with exit code 2. |

## The command line of an executable

An executable that `rack compile` made starts the rack it packaged, as `rack start` starts a manifest, with the same flags, signals, and exit codes, and two flags of its own, `--base-dir` and `--watch`. So `--no-watchdog` and `--log-limit` win over the [options](../guides/racks.md#options-that-tune-the-rack) of the manifest that it packaged. With `ctl`, it operates the rack that it runs for the same base directory, with the operations of `rack ctl` and its flags, `--base-dir` in place of `--dir`. With `dashboard`, it serves the dashboard of that rack, as `rack dashboard` does, with its flags, `--base-dir` in place of `--dir`; the executable holds the page. It reads neither a `.env` file nor a `bunfig.toml` in the directory where it starts, as `bun` would: its environment comes from the program that starts it.

The executable also starts itself as the child process of each instance of a `chassis` device. With `--racku-chassis-host` as its first argument, exactly, it runs the chassis host packaged inside it, before it reads the rest of its command line, which it ignores, or loads its manifest. Started so by hand, without the channel of its rack's chassis bridge, or without the token of that channel, which [Environment variables](#environment-variables) names, it prints one line on standard error and exits with code 1, before it loads anything. Anywhere else on its command line, such as after `ctl` or as a flag's value, or as `--racku-chassis-host=<value>`, the argument is a wrong command line, with exit code 2, and the usage that it prints doesn't list it.

```sh
./app --base-dir /var/lib/app --log json   # start the rack
./app --base-dir /var/lib/app --watch      # start it, and apply outside files as they change
./app ctl status --base-dir /var/lib/app   # operate it
./app dashboard --base-dir /var/lib/app    # serve its dashboard
```

| Flag | Meaning |
|---|---|
| `--base-dir <dir>` | The base directory, which stands for the manifest's directory: by default, the directory that holds the executable. |
| `--watch` | Also apply outside files as they change: watch the base directory, and reload the rack after a change to a device file or a JSON file, as `ctl reload` does. Without it, outside files apply when the rack starts, and at `ctl reload` and `ctl swap`. |

## Environment variables

| Variable | Meaning |
|---|---|
| `RACK_CONTROL_TOKEN` | The token of the TCP management endpoint, for `rack start` and `rack dev`, in place of a random one. It needs 32 characters or more: a shorter one, an empty one included, fails the start with `RACK_MANIFEST`. `rack ctl --url` and `rack dashboard --url` send it when `--token-file` gives no token; without `--url`, they send the token of the rack's control file instead, and only while the process that the file names runs. |
| `XDG_RUNTIME_DIR` | On Linux and macOS, the management endpoint's socket and control file live in `$XDG_RUNTIME_DIR/racku/`. An empty or relative value counts as unset, as for the two below. |
| `XDG_STATE_HOME` | Without `XDG_RUNTIME_DIR`, they live in `$XDG_STATE_HOME/racku/control/`, and without either in `~/.local/state/racku/control/`. |
| `LOCALAPPDATA` | On Windows, the control file lives in `%LOCALAPPDATA%\racku\control\`. |
| `RACKU_CHASSIS_TOKEN` | Set by the rack in the environment of each `chassis` device's process: the token that the process sends back first on its channel to the rack. An executable started with `--racku-chassis-host` without it, or without that channel, exits with code 1. The processes that a `chassis` device starts with `Bun.spawn` without `env` get it too; it makes none of them a chassis host, so an executable that a device starts so runs as the executable. |
