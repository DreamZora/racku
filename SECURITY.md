# Security

## Reporting a vulnerability

Report a vulnerability privately, through GitHub's private vulnerability reporting: on the repository's **Security** tab, choose **Report a vulnerability**, or go to <https://github.com/DreamZora/racku/security/advisories/new>. Please don't open a public issue for it.

Say what you found, how to reproduce it, and which version or commit it affects. The answer comes in the same report, and the advisory credits you when the fix is out, unless you'd rather not be named.

## Versions that get fixes

Fixes go into the newest minor version of racku. A fix for a vulnerability comes as a patch of it, and its release notes say so. Earlier minor versions get none.

Every version before 1.2.0 has a known vulnerability, so an app that has one moves to 1.2.0 or later, also when only its `bun.lock` still names one. In 0.4.0 to 1.1.0, a program of another user of the machine can share the port of a rack's listener and get its connections, on Windows, and on macOS for a listener at `0.0.0.0` or `::`. In 0.2.0 to 1.0.0, `rack ctl` sends the token of a management endpoint over TCP to the proxy that `HTTP_PROXY` names. In 0.6.0 and earlier, the fixes of 0.7.0 are missing, such as the one for a request whose path leads out of its route.

## What racku protects against

- **It protects against:** the clients of panels and listeners, other users of the same machine, and web pages in a browser of the rack's user.
- **It trusts:** the code of its devices, and whoever can write the app's files, an executable's base directory, or a hot-plug directory, since those decide what code the rack runs.
- **A device's code shares its Worker with racku's Worker host:** racku keeps the device's faults from the other devices and the rack, since each receiver checks what the device's thread sends, but it is no sandbox, as code that replaces the built-ins of its Worker reaches its host's channels and counters, and code that isn't trusted needs a boundary that the operating system gives.
- **The form `chassis` contains faults, not access:** a device of this form runs in a child process of its own, but as the rack's user, with the rack's files and its environment, secrets included, and it reaches what it would reach in the rack's process, the management endpoint included. The channel between the two processes has no address that another process could connect to. Programs that the device starts can find the channel's token, `RACKU_CHASSIS_TOKEN`, in their environment, where it is of no use to them. [Faults in native code](docs/guides/faults.md#faults-in-native-code) describes the form.
- **The ports of listeners:** while the rack listens on a port, no program of another user gets its connections, but for a listener at `::` on macOS, where a program at `::ffff:0.0.0.0` on the same port makes the next hot swap fail, and then gets the IPv4 connections. On Windows, the rack also keeps such programs off the port while the device restarts or is `faulted`, unless a listener at `::` has the port, or had it last, or the rack couldn't take its guard of the port, of which the log warns. Otherwise, any program can take the port while nothing of the rack listens on it: before a start, in a cold swap, a restart, or a reset, and, on macOS at `0.0.0.0` and `::` and on Windows at `::` or without the guard, for the moment in which a hot swap changes listeners, up to about a tenth of a second as measured. On macOS, one that already listens at `::` on the port, beside a listener at one address or at `0.0.0.0`, has it from then on. The rack then says that another process holds the port, but until that program leaves, clients send it their requests, with the credentials in them. TLS keeps it from passing for the rack. [Other programs and the port](docs/guides/listeners.md#other-programs-and-the-port) says which address and port to choose.
- **By design, whoever holds the management endpoint runs code as the rack's user:** a swap names a file, which the rack builds and runs. The endpoint is a Unix socket that only the rack's user can reach, or loopback TCP with a token of 32 characters or more, as [Managing a running rack](docs/guides/managing.md#who-can-connect) describes.
- **Whoever holds the URL that `rack dashboard` prints can operate the rack through its page:** reload it, swap, restart, and roll back its devices, and stop it, though not swap a device to another file. The URL holds a token that is new at each start, and the dashboard listens on loopback only, as [The dashboard](docs/guides/managing.md#the-dashboard) describes.
