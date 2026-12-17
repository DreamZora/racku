# Decision: The processes that a chassis device starts end with its instance, and its child runs without Bun's no-orphans mode

Status: accepted

## Background

- [The chassis form](261210_082430-chassis-form.md), which the user accepted on 2026-12-10, runs each instance of a device in a child process of its own. Three of its points concern the processes around that child:
  - [Ending and crashes](261210_082430-chassis-form.md#ending-and-crashes): "Ending an instance ends its process, not the processes that its device started, as with `sled`. A device ends those itself, in `deactivate` or through `ctx.signal`."
  - [The rack's life](261210_082430-chassis-form.md#the-racks-life): the child runs in Bun's no-orphans mode, which ends it with the rack on Linux and macOS; on Windows, the rack's job object ends it; and the host also exits when its channel closes.
  - [The channel](261210_082430-chassis-form.md#the-channel): the bridge puts a token in the child's environment, the host removes the token from the environment of its device's Worker, and the token's variable tells an executable to run as a host.
- Its [Impact](261210_082430-chassis-form.md#impact) had probes run in CI on Linux, macOS, and Windows before the work, and says that a probe that contradicts it stops the work until a decision settles it. The probes contradict the first point on all three systems. They show that the third doesn't keep the token's variable from the processes that a device starts. And on GitHub's Ubuntu runners, a crash in native code reached the bridge 14 to 22 s late, where the decision's Evidence measured about 90 ms. So the work stopped. This decision settles all three, and records what the rest of the probes measured.
- A device starts processes of its own for work outside JavaScript: a tool that it runs once, such as a converter, or a helper that it keeps running, such as a database server. When its instance ends without `deactivate`, after a crash, a bite, or a kill, the device can't end them. A process left behind keeps its ports and its files, and the device's next instance can meet it.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them:
  - reliability: a fault stays in its device, and the processes of an instance that ended don't outlive it, unless they left it;
  - maintainability: one rule on the three systems;
  - observability: an operator can tell what ends with an instance, and what was left.

### Evidence

Measured with Bun 1.4.4 on 2026-12-10, by `probes/chassis/` on the branch `chassis-probe`, in the CI runs 48637083562, 48647129181, and 48661781507 on GitHub's runners `ubuntu-latest` (x64), `macos-latest` (arm64), and `windows-latest` (x64), unless a point names a Linux workstation. GitHub found no macOS runner for the second run, and the third repeated its probes there. The probes checked whether a process had ended every 2 ms on Linux and every 20 ms on macOS and Windows, so a time below names the first check that found it ended.

- **What reaches the processes that a device starts.** The device starts them from its Worker in the child.
  - `Bun.spawn` without `env` passes the process's C environment: the one that the process started with, and what Bun sets at its start. Deleting a variable from the host's `process.env` doesn't change it, and neither does a Worker's `process.env` that lacks the variable. On all three systems it carried the token's variable, and on Linux and macOS, Bun's no-orphans variable whenever the child ran in that mode.
  - `Bun.spawn` with `env: { ...process.env }`, and `spawn` of `node:child_process` without `env`, pass the Worker's `process.env`, from which the host can delete a variable.
  - On Linux and macOS, `bun --no-orphans` sets the variable at its start, in `process.env` and in the C environment, so it reaches the same processes as the variable that the bridge gives.
- **What ends with a child in no-orphans mode.** When the bridge killed the child:
  - On Linux and macOS, every Bun process that the device started, in each of the three ways, ended with it, within 2 to 10 ms of the kill. With the variable deleted from the host's `process.env`, those that `Bun.spawn` started without `env` still ended. Without no-orphans mode, all of them outlived the child. The probes started only Bun processes this way; a program other than Bun doesn't read Bun's variable, so it would outlive the child.
  - On Windows, every process that the device started without `detached` ended with the child, within 5 to 9 ms, with no-orphans mode and without it. A job object of the child's, such as the one in which Bun keeps the children that it doesn't detach, would end them so; the probes didn't look at job objects.
- **Process groups, on Linux and macOS.**
  - A child that the bridge started with `detached: true` led a process group and a session of its own. Its start was within a few milliseconds of one not detached: 18.2 against 18.5 ms on Linux and 21.4 against 18.1 ms on macOS to the token's message, and 46.9 against 45.6 ms and 47.7 against 41.3 ms until its Worker was ready. These are medians of three, too few to show a difference.
  - `process.kill(-pid, "SIGKILL")` from the bridge's Worker ended the child within 1.6 to 3.5 ms. Every process that the device started without `detached`, a Bun process in each of the three ways or `sleep`, was found ended within 4 ms on Linux and at the first check on macOS, 21 ms after the kill. The bridge then reaped the child. The processes that the device started with `detached: true`, through `Bun.spawn` or `node:child_process`, outlived it.
  - When the rack's process was killed, a host that kills its own process group when its channel closes was found ended, with every process that its device started without `detached`, within 4 to 9 ms on Linux and 24 to 25 ms on macOS. The device's Worker was idle in one case and blocked in native code in the other. The detached ones outlived it.
  - A SIGINT to the rack's process group, as Ctrl-C in a terminal sends, didn't reach the detached child, with a handler or without one.
  - On the Linux workstation, after the leader was reaped, a SIGKILL to the group still reached its other processes, and a signal 0 to it failed with `ESRCH` once the group was empty. A process that set `PR_SET_CHILD_SUBREAPER` and killed a group of its child's received the group's other processes, and they stayed zombies for 1.5 s and more: Bun reaps only the processes that it started.
- **Windows, with the child as [How an instance runs](261210_082430-chassis-form.md#how-an-instance-runs) has it, but without the no-orphans variable.**
  - `child.kill()` ended the child in 6.4 ms, and every process that the device started without `detached`, Bun or `ping`, was found ended at the first check, 20 ms after the kill. The detached ones outlived it.
  - A kill of the rack's process ended the child and those processes, found at the first check, 21 ms after the kill, with the device's Worker idle or blocked in native code. The detached ones outlived it.
  - A child that the bridge started detached outlived the rack, out of the reach of the rack's job object.
  - Ctrl+C and Ctrl+Break on the rack's console reached the child, with `windowsHide` and without it. The child inherits the rack's standard output and standard error, and stayed on its console; the probes didn't try other standard streams. Its handlers ignored both events and it ran on, and the rack's handlers held, as [The rack's life](261210_082430-chassis-form.md#the-racks-life) has it.
- **The host's own exit, without no-orphans mode.** A host that exits when its channel closes was found ended 3 to 9 ms after the rack's process was killed, on all three systems, with the device's Worker blocked in native code: on a FIFO without a writer on Linux and macOS, and on a named pipe without data on Windows. `process.exit(0)` and a kill of its own process did alike.
- **The rack's end of the channel.** On the Linux workstation, processes that the rack started after a child, from the bridge's Worker and from the main thread, didn't hold the rack's end of that child's channel.
- **The token.**
  - An executable that its device started with `Bun.spawn` without `env` ran as a host, because the token's variable reached it, and exited with code 1, on all three systems.
  - On Linux and macOS, code in the child can read the token from the environment that the child started with. On all three systems, device code can get it through a process that it starts without `env`.
  - On Linux and macOS, none of the Bun processes that the device started without `detached`, in the three ways, held the channel's descriptor.
- **The rest of the probes.**
  - What held, on all three systems: IPC and its failures from a Worker, the handshake, the kill of a child blocked in native code and the wait for its exit, a self-started executable that ran a device packaged inside it, and a crash in native code that ended only its child.
  - A call of 1 KiB through the bridge and the host took 81 to 169 µs on Linux, 89 to 102 µs on macOS, and 129 to 157 µs on Windows, against 11 to 32, 20 to 22, and 28 to 45 µs between two Workers: 3.3 to 7.2 times as long, medians of 2 000 in each run.
  - From a new bridge Worker until the child's Worker was ready: 27 to 45 ms on Linux, 44 ms on macOS, and 39 to 55 ms on Windows, medians of five. From the kill of a child blocked in native code to its exit: 1.1 to 2.1, 1.0 to 1.6, and 4.3 to 5.9 ms.
  - After a crash in native code, the bridge saw the exit 14 to 22 s later on GitHub's Ubuntu runners, in six crashes, likely while the system's core-dump handler read the dump; this wasn't checked. macOS took under 0.05 s, and Windows under 0.02 s, against the chassis decision's 90 ms on a workstation.
  - A corrupt frame ended only its child on Linux and macOS, and the rack's exit code stayed 0. On Windows, a write to descriptor 3 from the device's Worker blocked, and no frame reached the bridge within 5 s, so the corrupt frame wasn't probed there.
  - The handover of a port with `stop()` across two processes refused no connection on Linux and Windows, with 1 to 4 connections reset in each run. On macOS, the second process took every connection as soon as it bound, so the probe saw no handover.
  - On macOS, a child in no-orphans mode whose main thread spun outlived the rack, as Bun's documentation says: the mode watches the parent from the event loop. The chassis decision's host runs no device code on that thread.

## Decision

### What ends with an instance

- Ending a `chassis` instance ends every process in its child's process group on Linux and macOS, and in its child's job object on Windows: the child, the processes that its device starts, and theirs. A process leaves when the device starts it detached, with `detached: true` through `Bun.spawn` or `node:child_process`, when it moves itself to a group or a session of its own, as a daemon does, or when it breaks away from the job object. Such a process outlives the instance, as every process that a `sled` device starts does, and the device ends it itself, in `deactivate` or through `ctx.signal`.
- Every way that an instance ends does so, as [Ending instances](261117_185131-ending-instances.md#ending-an-instance) lists them: swaps, restarts, group replacements, rollbacks, fallbacks, unplugs, failed starts, resets, watchdog bites, and `stop()`, and the end of an inspection of firmware. So does the child's own exit, after a crash or a failed handshake.
- On Linux and macOS:
  - The bridge starts the child detached, so that the child leads a process group and a session of its own.
  - When the bridge ends the child, or sees it exit without having ended it, it kills the child's process group with SIGKILL, once and at that moment, never later, so that a process id that the system has given to another process since can't be reached.
  - It then waits until no process of the group runs, within `hookTimeout` of the kill. A process that has ended and that nothing has reaped doesn't count. A group with a process that still runs then makes the instance stuck, as a child that hasn't exited does by [Ending and crashes](261210_082430-chassis-form.md#ending-and-crashes): `status()` lists it, and the device doesn't start again until the group's last process has ended.
- On Windows:
  - The bridge starts the child as [How an instance runs](261210_082430-chassis-form.md#how-an-instance-runs) has it, not detached, so that it stays in the rack's job object.
  - Ending the child ends the processes in its job object, a moment later. The rack can't see them and doesn't wait for them; the probes found them ended within 20 ms. The documentation of limits says so.
- This replaces, in [Ending and crashes](261210_082430-chassis-form.md#ending-and-crashes), the kill of the child alone by the bridge, in its first and fifth points, and its last point.

### When a bridge ends without ending its child

- The bridge reports its child's process id as soon as it starts the child. When the bridge's Worker ends before it reported the child's exit, outside its own paths for failures, the rack's main thread ends the child itself: it kills the child's process group with SIGKILL on Linux and macOS, and ends the child on Windows. It logs that, and the instance is stuck until no process of the group runs, as above. Nothing has reaped the child, so its process id still names it.
- The channel closes when the bridge's Worker ends too, so a host that can run ends its group then, as when the rack's process ends.

### The rack's life

- The child runs without Bun's no-orphans mode. The bridge starts it with an environment of its own, made from the instance's, without Bun's no-orphans variable, without `--no-orphans` in `BUN_OPTIONS`, and without `BUN_BE_BUN`, which would make an executable run as Bun.
- No child outlives the rack:
  - The host ends when its channel closes, which happens as soon as the rack's process ends, however it ends.
  - On Linux and macOS, the host then kills its own process group with SIGKILL: `process.kill(-process.pid)`, which reaches only a group that the host leads. A host that doesn't lead its group exits with code 1 when it starts, before loading anything.
  - On Windows, the host ends its own process, and the job objects end the rest. The rack's job object also ends the child when the rack's process ends.
  - No other process holds the rack's end of a channel, so the channel closes with the rack's process. The tests below hold this on the three systems.
- Limits, which the documentation of limits states:
  - On Linux and macOS, a host that can't run when its channel closes, such as one whose process is stopped, or held by a core-dump handler, outlives the rack until it runs again, or until something ends it. Its main thread runs racku's code only, so its device can't keep it busy.
  - On Linux, a rack that runs as process 1, such as a container's first process without an init, or as a subreaper, receives the processes of the groups that it kills, and Bun doesn't reap them. Each stays a zombie, holding a process id, until the rack ends; the wait above doesn't count them. A rack that runs as process 1 logs a warning when it starts a `chassis` device, and the documentation tells such a rack to run under an init, such as `docker run --init`.
- The child leads a session without a controlling terminal, on Linux and macOS:
  - Ctrl-C and Ctrl-Z in a terminal reach the rack and not the child. A stopped rack's children run on, and what they send waits in their channels, within the bounds of the chassis decision.
  - `/dev/tty` isn't available to a `chassis` device. A terminal device, such as a serial port, that a `chassis` device opens without `O_NOCTTY` becomes the child's controlling terminal, whose hangup and interrupt then signal the group: the host ignores them, and the device's processes may not. The documentation tells `chassis` devices to open terminal devices with `O_NOCTTY`.
  - A service manager that signals every process of a service, such as systemd, still reaches the children.
- The host still ignores SIGINT, SIGTERM, SIGHUP, and SIGBREAK: a service manager can send them to every process of a service, and Ctrl+C and Ctrl+Break reach the child on Windows, where it shares the rack's console.
- This replaces the first point of [The rack's life](261210_082430-chassis-form.md#the-racks-life), where it names Bun's no-orphans mode. Its other points stay.

### Crashes whose exit comes late

- A crash in native code is noticed when the child exits. A system's core-dump handler can hold the exit back while it reads the dump. Meanwhile the host's counters stop, so the device's event-loop watchdog bites if its timeout passes first. The rack then ends the instance as for a hang: the bridge kills the group, and a child that hasn't exited within `hookTimeout` of the kill is stuck.
- The crash's detail then says that the watchdog bit, and the log records the child's exit with its status when the exit comes. With watchdogs off, the slot waits for the exit.
- The documentation of limits states the delay. The tests of crashes in native code accept a bite in place of the crash's signal on a system that delays the exit.

### How an executable runs as a host

- The entry that `rack compile` generates checks, before it reads its command line or loads its manifest, whether its first argument is exactly `--racku-chassis-host`. If so, it runs the host, and nothing else:
  - The host takes nothing else from its command line. What it needs from the rack, such as the base directory, comes over the channel after the token.
  - Without the token's variable or without a channel, it prints one line on standard error and exits with code 1, before loading any device.
- Anywhere else on the command line, the argument is a usage error, which exits with code 2, and the usage text doesn't list it.
- Under `bun`, the child runs the host's module, and needs no argument.
- The token's variable no longer makes an executable run as a host, since it reaches the processes that a device starts. The token stays as [The channel](261210_082430-chassis-form.md#the-channel) has it: the child's first message carries it. Device code can get it, and it is of no use to it: the channel has no address, and only the child holds it.
- This replaces what makes an executable run as a host in [The channel](261210_082430-chassis-form.md#the-channel) and in [Executables and the bench](261210_082430-chassis-form.md#executables-and-the-bench).

### Observation

- The log entry of a `chassis` child's exit says that the instance's process group was ended, or on Windows its job object. A main thread that ended the child of a bridge that ended logs that, as a warning.
- On Linux and macOS, the `pid` of a `chassis` instance in `status()` is also the id of its process group, so `pgrep -g <pid>` lists what ends with it. The reference says so.
- An instance whose group still has a running process `hookTimeout` after the kill shows as stuck in `status()`, as one whose child hasn't exited does.

### Failure modes

| Failure | Detection | Outcome | Bound |
|---|---|---|---|
| A process of the device still runs when its instance ends | the end of the instance | the group's kill, or the end of the job object, ends it | `hookTimeout` on Linux and macOS, then stuck; on Windows, not waited for |
| A process of the device left the group or the job object | none | it outlives the instance | the device ends it |
| The child exits by itself | the bridge sees the exit | the group's kill ends the rest | as above |
| The rack's process ends | the channel closes | the host kills its group, or on Windows ends itself; the job objects end the rest | milliseconds |
| The host can't run when the channel closes | none | the child outlives the rack | until it runs again or is ended; documented |
| The bridge's Worker ends without ending its child | the Worker's end without a report of the exit | the main thread kills the group, or ends the child | `hookTimeout`, then stuck |
| A core-dump handler holds back a crash's exit | the event-loop watchdog | a bite, then the group's kill | the watchdog's timeout and `hookTimeout` |
| The rack is process 1 or a subreaper | its process id, for process 1 | zombies stay until the rack ends; a warning | one process id for each process that was killed |
| A terminal device opened without `O_NOCTTY` | none | its hangup or interrupt signals the group | documented |

### Tests

These add to the chassis decision's [Tests](261210_082430-chassis-form.md#tests), on Linux, macOS, and Windows unless they name systems:

- `stop()`, a failed start, a reset after a crash, a watchdog's bite, the retirement after a hot swap, a cold restart, a fallback, an unplug, and an inspection of a file whose top-level code starts a process each end the processes in the instance's group or job object: Bun's, another program's, and one started through a shell. They leave the ones started detached, and on Linux and macOS, one that called `setsid`.
- On Linux and macOS, a cold restart whose old instance's process holds a port starts the new instance only once that process has ended. A group whose process doesn't end within `hookTimeout` makes the instance stuck.
- A rack that is killed, one that a second signal ends, and one whose start fails leave no child and no process of a `chassis` group, with the device's Worker idle and with it blocked in native code. The rack also runs a `sled` device with a long-lived process of its own, which still runs afterwards, and a second `chassis` device.
- On Linux and macOS, SIGINT, SIGTERM, and SIGHUP sent to a child leave its instance serving, and Ctrl-C to the rack's process group stops the rack in order, with every `chassis` device's `deactivate`. On Windows, Ctrl+C on the rack's console does the same.
- On Linux and macOS, a host that is stopped when the rack is killed is still there, and ends when it continues.
- A bridge whose Worker ends abruptly while its host is stopped: the main thread ends the child's group, and the device starts again only once it has ended.
- On Linux and macOS, a host started without `detached` exits with code 1, and one whose channel then closes ends alone, while its starter's group runs on.
- An executable that a `chassis` device of an executable starts with `Bun.spawn` without `env` runs as the executable. The argument `--racku-chassis-host` given by hand exits with code 1, and anywhere but first, with a usage error.
- A rack whose environment has Bun's no-orphans variable, or `--no-orphans` in `BUN_OPTIONS`, starts its children without the mode: a Bun process that a device starts detached outlives its instance.
- On Linux, a rack that is a subreaper: the processes of an ended instance stay zombies, and the device starts again.

## Alternatives

- **Keep no-orphans mode, and say what ends.** No code would change. But what ends would depend on the system and on the program: Bun's processes on Linux and macOS, every process not detached on Windows. An operator couldn't tell, and a crash would leave some of a device's processes running.
- **Leave every process that a device starts running, as with `sled`.** Without no-orphans mode, they outlive the child on Linux and macOS. On Windows, only a detached child would leave them running, and a detached child is out of the reach of the rack's job object, so a killed rack would leave its children running.
- **Remove the variable from the host's `process.env`, or give the child `--no-orphans` instead.** `Bun.spawn` without `env` passes the C environment, which keeps the variable, and `--no-orphans` sets it at the child's start.
- **Wait for the child's exit only.** The next instance could meet a process of the group that hasn't ended yet, still holding its port or its files.
- **Start the child in a group of its own without a session.** It would keep the controlling terminal. But `Bun.spawn` offers `detached`, which makes a session, and no way to make a group alone.
- **Set the parent-death signal through `bun:ffi`.** It would work on Linux only, and the kernel's kill would end the child alone, leaving the rest of its group running.
- **Reap the processes that the rack receives as process 1.** Bun reaps only the processes that it started, and a reaper of racku's own through `bun:ffi` would race Bun's.
- **Refuse `chassis` devices in a rack that runs as process 1.** The zombies hold process ids only, one for each process that a kill ended, until the rack ends, and a rack in a container runs under an init when it follows the documentation's advice. A warning tells the operator, without taking the form away.
- **Detach the child on Windows too.** It would put the child out of the reach of the rack's job object, which ends it with the rack.
- **Track the device's processes in the host, and end them.** The device starts them with Bun's APIs in its own Worker, which the host doesn't see.
- **Keep the token's variable as the sign of a host, and also require a channel.** A device that starts its executable with an IPC channel of its own would get a host.

## Impact

- **The chassis decision stays accepted**, and this decision comes first where they differ:
  - [How an instance runs](261210_082430-chassis-form.md#how-an-instance-runs): no no-orphans mode; on Linux and macOS, a detached child in a session of its own, without `/dev/tty`, so that device code sees the same APIs in both forms except for terminals;
  - [Ending and crashes](261210_082430-chassis-form.md#ending-and-crashes): its first, fifth, and last points, as [What ends with an instance](#what-ends-with-an-instance) says;
  - [The rack's life](261210_082430-chassis-form.md#the-racks-life): its first point, and Ctrl-C, which on Linux and macOS reaches the rack and not the child;
  - [The channel](261210_082430-chassis-form.md#the-channel): the host still removes the token from its Worker's environment, which doesn't keep it from device code, and the token's variable no longer makes an executable run as a host;
  - [Executables and the bench](261210_082430-chassis-form.md#executables-and-the-bench): the argument that makes an executable run as a host;
  - [Tests](261210_082430-chassis-form.md#tests): the tests of [Tests](#tests) add to it, and its Ctrl-C test checks the ordered stop, not a signal that reaches the child;
  - [Evidence](261210_082430-chassis-form.md#evidence): what it says of no-orphans mode, of crashes, and of the other probes, which [Evidence](#evidence) completes;
  - [Alternatives](261210_082430-chassis-form.md#alternatives): it rejects detached process groups because a detached child leaves the job object on Windows; this decision detaches the child on Linux and macOS only.
- **References:** code and tests of the group's kill and wait, the host's own end, the environment without no-orphans mode, late crashes, and the host's argument cite this decision. Once it is accepted, the chassis decision's Implementation names it and the sections that it changes.
- **For users:** the processes that a `chassis` device starts end with its instance unless they leave its group or job object, while those of a `sled` device don't. No public API changes. The documentation says so where it describes the forms and faults, and the documentation of limits states the limits above.
- **Costs:** none measured beyond the spread of three starts, a few milliseconds on macOS.
- **The probes** stay on the branch `chassis-probe` and aren't merged. Their results are here. The branch and its worktree are deleted once this decision is settled.
- **The work** on the chassis form, which the chassis decision's rule stopped, goes on once this decision is accepted.

## Decision process

- **2026-12-10, the start.** The user accepted [the chassis form](261210_082430-chassis-form.md), whose [Impact](261210_082430-chassis-form.md#impact) had probes run in CI on Linux, macOS, and Windows before the work, and stopped the work when one contradicted it.
- **The probes**, the same day, from the branch `chassis-probe`, on GitHub's runners, with the results that [Evidence](#evidence) records:
  - `1b132cd`, run 48637083562: the facts that the chassis decision relies on. It found that the processes that a device starts end with the child, that the token's variable reaches them, and the late crashes on the Ubuntu runners. The work stopped there.
  - `de3c4bc`, run 48647129181: what carries no-orphans mode to those processes, in which configurations, and whether a host blocked in native code exits when its channel closes. GitHub found no macOS runner for it.
  - `f235171`, run 48661781507: the design that this decision takes, process groups and the host's own end, Windows' console events, and the macOS probes again.
  - A Linux workstation probed what no runner did: the rack's end of the channel in processes started later, the signals of a group whose leader was reaped, and a subreaper's zombies.
- **The reviews.** Two reviewers that didn't draft the decision read the `proposed` draft, in parallel.
  - A fact check, on Opus, given the draft, the chassis decision, the result lines of the three runs, and the probes' code, which it read to see what each result measures. Of its 14 findings, one was high. Each one changed the Evidence:
    - "device code can't write to the channel on Windows", where the write blocked: reworded, and the corrupt frame recorded as not probed there;
    - times on macOS and Windows that were the first check after a 20 ms wait: the Evidence states the intervals, and what a time names;
    - a handover on macOS that didn't happen, a claim that the other probes held the chassis decision's Evidence where several differed, and a detached start called as fast as one not detached: each stated as measured;
    - mechanisms stated as measured that were inferred: the console through inherited output, job objects, the core-dump handler, and programs other than Bun; figures from one run of the three; the deletion of a variable in a Worker, the read of the token on Windows, and the check of descriptors: each narrowed to what was measured, or marked as inferred.
  - A design review, by the review model that the user designates, Fable, given the draft, the chassis decision, the decisions on ending instances, swaps, fallbacks, the watchdog, running under another program, decision records, and design principles, and the code of `src/instance.ts`, `src/rack.ts`, `src/executable.ts`, and `src/compile.ts`. Of its 14 findings, three were high, and the decision now settles each one:
    - high: an instance counted as ended when its child exited, while the processes of its group still ran, so that the next instance could meet them: the wait until the group is empty, within `hookTimeout`, and then stuck;
    - high: zombies when the rack is process 1 or a subreaper: the limit, the warning, the advice to run under an init, and a wait that doesn't count them;
    - high: a bridge whose Worker ends without ending its child, which would leave the child beside a new instance: [When a bridge ends without ending its child](#when-a-bridge-ends-without-ending-its-child);
    - medium: when the group is killed if the child exits on its own, which is once, at that moment; a host that doesn't lead its group, which exits at its start; the session without a controlling terminal, whose consequences [The rack's life](#the-racks-life) states; a rule named by how a process was started, which is now membership in the group or the job object; late crashes settled for the tests only, which [Crashes whose exit comes late](#crashes-whose-exit-comes-late) settles; tests that no longer reached the failure paths, which [Tests](#tests) adds; and the host's argument, which [How an executable runs as a host](#how-an-executable-runs-as-a-host) settles;
    - low: no-orphans mode through `BUN_OPTIONS`, so the child gets an environment of its own; no observation, so [Observation](#observation); other processes that could hold the rack's end of the channel, which the workstation probed and the tests hold; and an incomplete list of what this decision replaces, which [Impact](#impact) completes.
  - The Agent then checked the rewritten Evidence against the runs' results once more, corrected five ranges, and reworded the group's kill.
- **Accepted by the user, 2026-12-10**, with the recommended answers to its two open questions: "接受决策, 你的建议答案也同意" ("I accept the decision, and I agree with your recommended answers"). The answers:
  1. A host that can't run when the rack dies isn't covered further: its main thread runs racku's code only, and the only cover, the parent-death signal through `bun:ffi`, works on Linux only and would end the child without its group, as [Alternatives](#alternatives) has it.
  2. A rack that runs as process 1 logs a warning, and doesn't refuse `chassis` devices, as [Alternatives](#alternatives) has it.
- **Not checked**, with what it would change:
  - why the Ubuntu runners see a crash's exit late: a longer hold only makes a bite likelier, which [Crashes whose exit comes late](#crashes-whose-exit-comes-late) covers;
  - whether device code can write to the channel on Windows: if it can, the chassis decision's test of a corrupt frame applies there too;
  - that job objects end a Windows child's processes: another mechanism with the same outcome changes nothing here;
  - whether a port's handover across processes works on macOS, where the probe saw none: that concerns the chassis decision's listeners, not this decision.
- **2026-12-17, added by the Agent: a statement of what wasn't checked that runs on Windows show wrong.** Of Windows, the entry above, "Not checked", says "that job objects end a Windows child's processes: another mechanism with the same outcome changes nothing here". The job objects that a child had, Bun's own, don't have the outcome of [What ends with an instance](#what-ends-with-an-instance): the job that Bun puts each process that it starts without `detached` in lets the processes that those start leave it, with `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`, such as the program that a shell starts, and Bun starts a process `detached` outside it, as [the decision on chassis children on Windows](261217_044107-chassis-children-on-windows.md#evidence) found in libuv's source and in its probes. In run 49995357311 of `check.yml`, on `chassis-form` at `b3a7083`, the Windows job (154108600262) found, in each of the ten tests of what ends with an instance, the program that a shell started still running 10 s after the instance's end, and four tests of the rack's end timed out while such a program held the rack's output. That decision, [On Windows, a chassis child's host keeps every process that its device starts in a job object of its own, and the bridge reads the child's whole exit code, both through bun:ffi](261217_044107-chassis-children-on-windows.md), accepted by the Agent on 2026-12-17, settles it: the host makes a job object of its own, which ends every process that its device starts but one that breaks away from it, or that something outside it starts, and it comes first over the passages of this decision that its [Where it comes first](261217_044107-chassis-children-on-windows.md#where-it-comes-first) names, on Windows. [Implementation](#implementation) records what was built. The entry shows a recorded statement to be wrong, and is reported to the user.

## Implementation

- [Details of the chassis form that its decisions leave open](261211_025602-chassis-details.md), accepted by the Agent on 2026-12-11, comes first where they differ, as its [Impact](261211_025602-chassis-details.md#impact) lists:
  - [When a bridge ends without ending its child](#when-a-bridge-ends-without-ending-its-child): on Windows, the main thread neither ends the child nor waits for it, and "Nothing has reaped the child, so its process id still names it" holds on Linux and macOS only. It adds what the main thread waits for there once the bridge reported the child's exit, and the checks of the main thread's own end.
  - [The rack's life](#the-racks-life): the child starts without `BUN_OPTIONS` and the variables whose names start with `BUN_INSPECT`, where this decision removes `--no-orphans` from `BUN_OPTIONS`.
  - [Failure modes](#failure-modes): the row of a bridge's Worker that ends without ending its child holds on Linux and macOS, and on Windows that decision's row replaces it.
  - [Tests](#tests): the test of a bridge whose Worker ends while its host is stopped runs on Linux and macOS, and on Windows that decision's test replaces it.
- The blocks of P1, on 2026-12-12, as [the chassis decision's Implementation](261210_082430-chassis-form.md#implementation) lists them: `src/chassis/group.ts`, with `leadsOwnGroup()`, `ownGroup()`, `killGroup()`, `groupRuns()`, and `waitGroup()`, which passes over the processes that have ended and that nothing has reaped; `src/chassis/child.ts`, `childEnvironment()`, without Bun's no-orphans variable, `BUN_BE_BUN`, `BUN_OPTIONS`, and the variables whose names start with `BUN_INSPECT`; and `HOST_ARGUMENT` and `TOKEN_VAR` of `src/chassis/wire.ts`. Tests: `test/chassis-group.test.ts` and `test/chassis-child.test.ts`.
- The runtime of placed racks, P2, on 2026-12-15, on the local branch `impl/chassis-p2`:
  - [What ends with an instance](#what-ends-with-an-instance): `src/chassis/bridge.ts` starts the child detached on Linux and macOS, and not on Windows. It kills the child's process group with `killGroup()`, or on Windows the child with `kill()`, once, when the rack ends the instance, for a cause of its own, or when it sees the child's exit, whichever comes first. It then reports the exit, with `group: "killed"`, or `"job"` on Windows, waits with `waitGroup()` until no process of the group runs, and reports that its work is done. `Instance.end()` in `src/instance.ts` waits for that report, within the `hookTimeout` that `#end()` in `src/rack.ts` gives every end, after which the instance is stuck, with its child's `pid` in `status()`, until the report comes.
  - [When a bridge ends without ending its child](#when-a-bridge-ends-without-ending-its-child): `#actForBridge()` in `src/instance.ts`, as [the details decision's Implementation](261211_025602-chassis-details.md#implementation) describes it.
  - [The rack's life](#the-racks-life): the bridge starts the child with `childEnvironment()`. `runChassisHost()` in `src/chassis/host.ts` exits with code 1, after one line on standard error, when the process doesn't lead a process group of its own, on Linux and macOS; it ignores SIGINT, SIGTERM, SIGHUP, and on Windows SIGBREAK; and when its channel closes, it kills its group with `process.kill(-process.pid, "SIGKILL")`, or on Windows ends its own process. `#noteForm()` in `src/rack.ts` logs the warning of a rack that runs as process 1, once, by `processId()` of `src/chassis/entries.ts`.
  - [Crashes whose exit comes late](#crashes-whose-exit-comes-late): a held child sends no counters, so the event-loop watchdog of `src/instance.ts` bites as for a hang, and the crash's detail names the bite.
  - [Observation](#observation): `Instance` logs the child's start, and its exit with `its process group was killed`, or on Windows `its job object ends the rest`, and the main thread's warnings for a bridge that ends too soon; `status()` gives the installed instance's `pid`, and a stuck entry's.
  - Documentation: `docs/reference/limits.md#chassis-devices` states the limits of [The rack's life](#the-racks-life), what ends with an instance and on Windows unwaited, the zombies of a rack that runs as process 1 or a subreaper, and the delay of a crash's exit; `docs/reference/reports.md#status` and `#the-log` the `pid`, which names the group, and the log's entries.
  - Tests: `test/chassis-processes.test.ts` holds each test of [Tests](#tests) but two. Its device, `test/fixtures/chassis/spawner.ts`, starts processes in the ways of `test/fixtures/processes.ts`, which ports the probes' `lib.ts` of commit `f235171`: `Bun.spawn` with and without `env`, `node:child_process`, a program other than Bun, through a shell, detached, and on Linux and macOS a process that calls `setsid` through `bun:ffi`, each running `test/fixtures/idle.ts` but the program other than Bun. Every process that a test starts lives a minute at most, and the test ends those that still run, once it read their command lines.
    - Each way that an instance ends ends the processes that stay in its group or its job object, and leaves the others: the rack's `stop()`, a failed start, a reset after a crash, a bite, the retirement after a hot swap, a cold restart, a fallback, an unplug, and the end of an inspection of a file whose top level starts processes.
    - On Linux and macOS, a cold restart whose old instance's process holds a port starts the new instance, which takes the port, only once that process has ended, at once when the kill of the group ends it and later when it outlives the kill, and a group whose process outlives `hookTimeout` leaves the instance stuck. A process outlives the kill through the test bridge's `RACKU_TEST_KILL_CHILD_ALONE`, whose kill of the group ends the child alone.
    - Under `rack start`: a rack that is killed, one that a second signal ends, and one whose start fails, each with a `chassis` device idle and with it blocked in native code, beside a second `chassis` device and a `sled` device whose process runs on; Ctrl-C to the rack's process group, which `Cli`'s detached start and `signalGroup()` in `test/fixtures/app.ts` send, or on Windows Ctrl+C and Ctrl+Break on its console; a host that is stopped when the rack is killed; and on Linux a rack that is a subreaper, through the preload `test/fixtures/chassis/subreaper.ts`.
    - Beside them: SIGINT, SIGTERM, and SIGHUP sent to a child; a host started without `detached`, by `test/fixtures/chassis/starter.ts`; and Bun's no-orphans variable and `--no-orphans` in `BUN_OPTIONS`, in the rack's environment.
    - `test/chassis.test.ts` holds the test of a bridge whose Worker ends while its host is stopped, and the child's process group, which holds what its device starts. The test of an executable waits for executables, as below.
  - Facts that the tests found, on the Linux workstation on 2026-12-15:
    - With the bridge's wait for the group removed, five cold restarts of a device whose process holds a port passed in each of three runs, since a kill of the group ends that process with the child, so the test of the wait has a process outlive the kill. [Seams for tests](261211_025602-chassis-details.md#seams-for-tests) of the details decision doesn't list that fault, as the details decision's Implementation records, and [the decision on the faults of the tests' bridges and hosts](261216_002012-chassis-test-faults.md), accepted on 2026-12-16, adds it.
    - The end of a rack's output, once every process that inherited it has closed it, can come before `/proc` shows that process as ended, under load: the tests wait for that, 5 s at most.
- What waits:
  - [How an executable runs as a host](#how-an-executable-runs-as-a-host), and its test in [Tests](#tests), with executables, P5;
  - the documentation beyond the reference: what ends with an instance, where it describes the forms and faults, as [Impact](#impact) has it, and the advice of [The rack's life](#the-racks-life) to open terminal devices with `O_NOCTTY`, P7;
  - a manual run of `check.yml` on Linux, macOS, and Windows, which the user starts: these tests ran on Linux only.
- The review of P2, on 2026-12-15, on the local branch `impl/chassis-p2`:
  - [What ends with an instance](#what-ends-with-an-instance): `test/chassis-processes.test.ts` holds the child's own exit among the ways that an instance ends, as [Failure modes](#failure-modes) has it in the row "The child exits by itself": `die` of `test/fixtures/chassis/spawner.ts` ends the device's process with SIGKILL, through `killProcess()` of `test/fixtures/chassis/guard.ts`, which no core dump delays, with watchdogs off, so that the bridge learns of the crash from the exit, and its kill of the group ends the rest. Without that kill, the test failed: the reset waited for the group until its timeout.
  - `waitGroup()` of `src/chassis/group.ts` looks at a group after pauses that double from 2 ms to 100 ms, and from 1 s of waiting on grow to a tenth of the time waited, 2 s at most, by `nextPause()`, so that a group that outlives its instance's end, as a process in uninterruptible sleep can for hours, costs a look every 2 s. One look at 1 202 processes took 16.8 ms of processor time on the workstation, a sixth of a core at ten looks a second.
  - The test of Ctrl-C to the rack's process group starts its rack, which it detaches, with `--stop-on-stdin-close` on Linux and macOS, so that the rack stops when the test runner ends, however it ends.
- P3's first stage, on 2026-12-16, on the local branch `impl/chassis-p3`: `test/chassis-group.test.ts` holds that `waitGroup()` takes its pauses from `nextPause()`, by the time that it has waited, which the review of P2 found that no test held. With the wait's pauses back to doubling up to 100 ms, the test failed on the workstation.
- P3's third stage, on 2026-12-16, on the local branch `impl/chassis-p3`, as the chassis decision's [Implementation](261210_082430-chassis-form.md#implementation) lists it: `test/bench.test.ts` holds that the end of a bench's scope, through `await using`, which stops its rack, ends the child of a `chassis` device on the bench, and the child that read its file, by [What ends with an instance](#what-ends-with-an-instance); and, on Linux and macOS, that in a rack that a `bun test` process starts, where a frame that the bridge can't take ends the bridge's Worker, the main thread kills the child's group, by [When a bridge ends without ending its child](#when-a-bridge-ends-without-ending-its-child), and the child stays a zombie until the test's process ends, as `docs/reference/limits.md#chassis-devices` says.
- A fix, on 2026-12-17, on the local branch `fix/chassis-windows`, of [What ends with an instance](#what-ends-with-an-instance) as P2 built it above, where `src/chassis/bridge.ts` killed a Windows child with `kill()`: `killOnce()` kills it with `kill("SIGKILL")`. Either call ends the child with `TerminateProcess`, but Bun reports the signal that it was given, and `kill()` gives `SIGTERM`, so the log's entry of a child that the rack ended named `SIGTERM` on Windows, where `docs/reference/reports.md#the-log` names `SIGKILL`. [The details decision's Implementation](261211_025602-chassis-details.md#implementation) records the fix, with the test that covers it.
