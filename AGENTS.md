# AGENTS.md

racku is a 42U rack-style component framework built on Bun, made of a rack runtime and a set of standard base components. The design requires every device to support hot swap and hot reload while running.

This file defines the project background, architectural constraints, and working method. Commit conventions, tags, and general rules such as "a documented capability must have a test" come from the global `~/.fcode/AGENTS.md`; they are not repeated here.

## Current state

- P0 is complete as scoped by [P0 scope, repository layout, and toolchain on Bun 1.4.4](.agents/decisions/261115_232410-p0-scope-and-toolchain-bun-1-4-4.md): the `racku` and `racku/std` entry points, the rack runtime with the `sled` form, firmware builds, swaps, crash resets, the HTTP panel, the `memkv` and `sqlite` standard devices, the `rack start` and `rack dev` commands, the example app `examples/shop-api`, and `README.md`.
- Details that the earlier decisions left open are fixed by [P0 standard connectors, rack handle shapes, and test fixtures](.agents/decisions/261115_222025-p0-api-details.md).
- Calls and events between devices travel on direct links between Workers, as [Backplane protocol with direct links between devices](.agents/decisions/261116_024226-backplane-links.md) decides; the main thread sets up the links and routes only calls from outside the rack. `rack.metrics()` reads the call and event counters each Worker keeps, as [Call and event metrics](.agents/decisions/261116_035534-call-metrics.md) decides. [Each counter of errors keeps the first 100 error codes apart, and racku's own always, and counts further ones together](.agents/decisions/261224_100858-error-codes-in-counters.md), accepted by the Agent on 2026-12-24, is implemented.
- Calls and results can move `ArrayBuffer`s instead of copying them, and `SharedArrayBuffer`s are shared under rules the README states, as [Transfer and shared buffers for binary data](.agents/decisions/261116_213839-transfer-and-shared-buffers.md) decides.
- The four accepted decisions of P1 are implemented:
  - [Automatic assembly from scanned device files](.agents/decisions/261116_233919-automatic-assembly.md): a manifest can name directories of device files, and the rack plans shared instances, `own` copies, wiring, and slots, and keeps the plan in a plan file.
  - [Hot swaps, cold swaps, and restarts](.agents/decisions/261116_233956-cold-swaps-and-restarts.md): cold swaps, restarts, group replacements for contract changes, and changed plans and edited manifests applied to a running rack.
  - [Fallback, rollback, and update history](.agents/decisions/261117_005743-fallback-rollback-and-history.md): probation with passive fallback, `rollback()`, a bounded `history()`, and deleting firmware that nothing needs.
  - [Management endpoint and the rack ctl command](.agents/decisions/261117_005821-management-endpoint.md): `rack ctl` over a Unix socket on Linux and macOS, and over token-protected loopback TCP on Windows or with `--control-port`.
- The accepted decisions of P2 are implemented:
  - [Design goals and principles](.agents/decisions/261117_062916-design-principles.md): the goals and practices that [Design principles](#design-principles) summarizes.
  - [Watchdog](.agents/decisions/261117_062959-watchdog.md): an event-loop watchdog for every device, and watchdogs that devices feed from their work loops.
  - [Bounded backlogs instead of a breaker and thermal](.agents/decisions/261117_063228-bounded-backlogs.md): one bound on the calls and events waiting between devices, `RACK_OVERLOADED`, and no work on expired calls.
  - [Ending instances and stuck threads](.agents/decisions/261117_185131-ending-instances.md): every stop waits for the device's thread, a thread stuck in native code keeps its device from starting again, and a failed hot swap reactivates or resets the old instance.
  - [Counters for calls from outside the rack](.agents/decisions/261117_185225-outside-call-metrics.md): `metrics().outside` counts the calls through `call()` and the panel by port and member, including the ones the rack answers itself.
- Windows is a supported platform, as [Windows as a supported platform](.agents/decisions/261118_015204-windows.md) decides: what the README describes works and is tested there, apart from the differences its "Windows" section states.
- [Continuous integration with Windows checked](.agents/decisions/261118_015210-ci-with-windows.md), which replaces the earlier CI decisions, runs the checks on Linux and the tests on macOS and Windows, for pushes to `main` and manual runs. A failure on any of the three fails the run. [The chassis passes run in CI jobs of their own on Linux and Windows, and a test whose title names a form states it as its rack starts](.agents/decisions/261222_235446-chassis-passes-in-jobs-of-their-own.md) has it run the suites again with `chassis` devices, in jobs of their own, and [each of its nine jobs runs the suite or one pass, and ends after 45 minutes](.agents/decisions/261228_064558-one-run-of-tests-per-ci-job.md); one whose time passes 35 on `main` gets a decision.
- P3 is complete, and merged into `main` on 2026-11-20. Its nine accepted decisions are implemented:
  - [Byte streams in calls between devices](.agents/decisions/261118_071155-backplane-streams.md): calls carry `ReadableStream`s of bytes, with flow control by credit.
  - [Panels as devices, with listeners that survive swaps](.agents/decisions/261118_070617-panels-as-devices.md): devices open HTTP and WebSocket listeners with `ctx.serve`, which the rack hands over across swaps, and the rack's main thread holds no panel.
  - [The standard HTTP panel device, with WebSocket and TLS](.agents/decisions/261118_071513-http-panel-device.md): `httpPanel()` in `racku/std`, the `http/v2` connector, needs that a device computes from its configuration with `patched()`, and certificates that load without a restart, in place of the manifest's `panel` section.
  - [A configurable stream threshold, with bodies sent whole read by Bun](.agents/decisions/261118_165318-stream-threshold.md): `streamThreshold` in the panel and in `httpHandler`, 256 KiB by default, decides which bodies go whole and which stream, and a request body sent whole must arrive within `idleTimeout`.
  - [Panel responses no slower than the main-thread panel](.agents/decisions/261118_195832-faster-panel-responses.md): `httpHandler`'s default `streamThreshold` of 16 MiB.
  - [A test bench for one device](.agents/decisions/261118_173457-device-test-bench.md): `racku/bench`, which runs one device in a rack of its own, with stubs for its needs that the test implements.
  - [Running a rack under another program](.agents/decisions/261118_173838-running-under-another-program.md): `--stop-on-stdin-close` and `--log json` for `rack start` and `rack dev`.
  - [examples/net-tool, a TCP and UDP tool on Tauri 2 and Quasar](.agents/decisions/261118_173845-net-tool-example.md): the first project on racku, run from source.
  - [Content-Length for every response body of known size, without Bun's slow path](.agents/decisions/261118_215039-content-length-for-known-sizes.md): `wholeResponse()` in `racku`, with which the panel answers, so a body of bytes or text keeps its `Content-Length` at every size, sent from 15 KiB on as a direct stream that Bun writes in one piece.
- racku's newest version, 1.2.0, is tagged v1.2.0 since 2027-01-01, and the versions before it are withdrawn. racku follows Bun by a minimum version; [Versions](#versions) holds the rules for both.
- The documentation that [A README that explains racku, and complete documentation that tests hold to the code](.agents/decisions/261119_055008-documentation.md) decides is in place: `README.md` as the front page, and `docs/` with getting started, concepts, design, the guides, and the references, which tests hold to the code and `bun run check:docs` checks.
- [A skill for racku, trial apps built by independent agents, and their problems filed as GitHub issues](.agents/decisions/261119_074252-trial-apps.md) is in place: the skill in `skills/racku/`, the issue forms, and `.agents/trials/` with seven app specs, as [the trials of the newer features](.agents/decisions/261122_005441-trials-of-the-newer-features.md) adds `bot`, and [the trials of racku/ai and of devices in child processes](.agents/decisions/261225_233420-trials-of-ai-and-chassis.md), accepted by the Agent on 2026-12-26, `support` and `thumbs`, and the workflow `racku-trials`. The user runs a round from a Claude Code session in `.agents/trials/`; the Agent then commits the round, in a commit of its own, and files its issues, as that decision says. Four rounds have run, and their issues, #1 to #41, are fixed on `main`, but for a `probation` of a single device's own, for which #35 stays open.
- The issues of the first trials led to three decisions, all implemented:
  - [Files that a device answers with, sent with their length](.agents/decisions/261119_205344-file-responses.md): `fileResponse()` in `racku`, which a listener and the HTTP panel send from disk with their `Content-Length`.
  - [Faults that tests inject into a device](.agents/decisions/261119_205416-injected-faults.md): `injectFault()` on the rack handle, with `faultInjection`, and on the bench.
  - [Firmware keeps the import.meta paths of its sources](.agents/decisions/261119_213017-firmware-import-meta.md): a device reads a file next to its source.
- racku works around two bugs of Bun, up to 1.5.0, which aren't reported to Bun yet: [Watching two Bun bugs before reporting them](.agents/decisions/261119_031624-watching-bun-bugs.md) holds the reports, and the watch lasts until 2027-01-19. A third, of Bun 1.4.4 and 1.4.5, was Bun's issue #37189, which Bun 1.5.0 fixes: with the minimum at 1.5.0, its workaround has gone, as [Watching a third Bun bug, which Bun's main already fixes](.agents/decisions/261122_215551-watching-a-third-bun-bug.md) has it. A fourth, by which `Bun.serve` with `development: false` shares its port, isn't reported either, and Bun 1.5.0 fixes it: [Watching a fourth Bun bug, by which development: false lets another server share a port](.agents/decisions/261124_100308-watching-a-fourth-bun-bug.md) keeps `reusePort: false` in the dashboard's server. A fifth, up to 1.5.0, by which a Worker under `bun test` calls none of its process listeners for its own errors, and up to 1.4.5 exits with code 0 after an uncaught exception, isn't reported either: [Watching a fifth Bun bug](.agents/decisions/261216_032223-watching-a-fifth-bun-bug.md) has no workaround, and has the reference state, and tests hold, what it changes in a rack that a `bun test` process starts. A sixth, up to 1.5.0, by which Bun gives only the low byte of a Windows process's exit code, isn't reported either: [A sixth bug of Bun's, under watch](.agents/decisions/261217_044107-chassis-children-on-windows.md#a-sixth-bug-of-buns-under-watch) has the bridge of a `chassis` device read the whole code through `bun:ffi`. A seventh, up to 1.5.0, by which a request gets an empty `204 No Content` when another thread terminates the Worker that serves it, isn't reported either: [A seventh bug of Bun's, under watch](.agents/decisions/261226_221627-listener-handover.md#a-seventh-bug-of-buns-under-watch) has the rack ask an instance with listeners to end its own thread.
- Of what the P0 decision lists as not in P0, P1 covers editing the manifest of a running rack and replacing several devices together for a contract change, as [Hot swaps, cold swaps, and restarts](.agents/decisions/261116_233956-cold-swaps-and-restarts.md) decides. P2 adds the watchdog, and replaces the breaker and thermal with bounded backlogs. P3's decisions cover the WebSocket panel. Everything else on that list still needs its own decision before work starts, except the `inline` form, which [The main thread runs no devices, and what child processes, connected racks, and single executables must meet](.agents/decisions/261119_054850-main-thread-runs-no-devices.md) drops. That decision also sets what the decisions for the `chassis` form, connected racks, and `bun build --compile` packaging must meet: transports, one authentication method for sockets and TCP, and devices outside an executable with a fallback to the ones inside it.
- P4 is under way, and its work so far is on `main`. Its first decision, [A rack in one executable, which runs devices from files beside it and falls back to the ones inside](.agents/decisions/261120_011627-single-executables.md), is implemented: `rack compile` packages a rack into one executable, which runs a device from a file in its base directory when there is one, and falls back to the device packaged inside.
  - [Executables that apply changed device files on command, or as they change with --watch](.agents/decisions/261120_221450-watching-outside-files.md) is implemented: an executable with `--watch` reloads its rack as device files and JSON in its base directory change, with the watcher of `rack dev`, which no longer ends when its base directory is removed. [A watching rack also watches its base directory's parent](.agents/decisions/261121_034144-watching-the-parent-directory.md), so that it notices that removal on macOS too.
  - [Installers for net-tool, whose shell runs the rack as a sidecar compiled by rack compile](.agents/decisions/261120_203926-net-tool-installers.md) is implemented: `bun run bundle` in `examples/net-tool/app` builds a `.deb`, a `.dmg`, or an NSIS setup whose shell runs the compiled rack, with a Devices dialog and the setting `replaceDevices`, manual or automatic; `.github/workflows/net-tool.yml` builds and smoke-tests the three.
  - [Hot-plug directories, whose devices come and go with their files, and the contracts through which hosts reach them](.agents/decisions/261121_065823-hot-plug-directories.md) is implemented: `hotplug` in scanned manifests, whose devices start on their own and are left out when they can't run; every needs, which reach every device below that provides a connector; the standard connector `commands/v1`; the bench's stubs by device name; and the watch of the hot-plug directories under `rack start`.
    - [The watches of rack start and rack dev count the changes of a hot-plug directory wherever it lies in the base directory, but none of the rack's own builds, and the rack's scan warns of one that a link leads out of it, whose changes apply at the next reload](.agents/decisions/261217_111526-watches-of-hot-plug-directories.md), accepted by the Agent on 2026-12-23, is implemented: `rack dev` watches a hot-plug directory in `node_modules` or under a dot name as `rack start` does, no watch counts the rack's own builds, and the rack warns of a hot-plug directory that a link leads out of the base directory, whose changes wait for the next reload.
  - [Connected racks: a switch device offers ports of its rack to other racks, and an uplink device brings them into another one](.agents/decisions/261226_183908-connected-racks.md), accepted by the user on 2026-12-27, is implemented: `rackSwitch()` and `uplink()`, from an entry point of their own, `racku/racks`, carry calls, events, and streams between racks over a WebSocket, with one token that both sides prove to each other, and with TLS beyond loopback; and a device's `restore` gets a fourth argument, `stale`, which says that another instance went on from the state.
    - [A switch keeps its last 5,000 events, so that those that come at once after a loss leave room for the next ones](.agents/decisions/270102_043229-events-kept-by-a-switch.md), accepted by the Agent on 2027-01-02, is implemented: a switch keeps half as many events as a rack lets wait for a device by default, and the guide says what `eventsSince` leaves out.
- [The first formal release, 1.0.0, published to npm from a public repository](.agents/decisions/261122_005312-first-formal-release.md) was tagged v1.0.0 on 2026-11-22, but racku isn't on npm yet: npm refused the attempts to publish it, and on 2026-11-23 the user put publishing off. The GitHub release waits with it, as the decision's [Implementation](.agents/decisions/261122_005312-first-formal-release.md#implementation) records. Until racku is published, the documentation adds it through git, at the tag of its newest version, as [Apps add racku through git, at the tag of its newest version, until racku is on npm](.agents/decisions/261123_020201-git-installs-until-npm.md) decides.
  - [The releases 1.0.0 and 1.1.0, whose listeners' ports other users of the machine can share, are withdrawn](.agents/decisions/261228_045748-withdrawn-releases.md), accepted by the user on 2026-12-27: their tags, and those of the informal versions, are deleted since 2027-01-01, without a patch and without an advisory, and no later version gets their numbers.
  - [The fixes from the security review](.agents/decisions/261122_011655-security-review-fixes.md) came in 0.7.0, with [panel response bodies of 1 MiB or more in watched pieces](.agents/decisions/261122_061938-panel-bodies-in-watched-pieces.md).
  - [The trial round on the newer features](.agents/decisions/261122_005441-trials-of-the-newer-features.md) ran on 2026-11-22, and its issues, #23 to #30, are fixed in 1.0.0.
- The project and its package are named racku, as [The project and its package are named racku](.agents/decisions/261122_044025-the-name-racku.md) decides; the informal versions up to 0.6.0, and the decisions before that one, have the name rack42u.
- [rack dashboard, a page in the browser that monitors and operates a running rack, and the feed of the rack's recent events](.agents/decisions/261124_055114-rack-dashboard.md) is implemented, and came in 1.1.0: `events()` keeps the rack's last 1 000 events, which the management endpoint and `rack ctl events` serve, and `rack dashboard` serves a page on loopback, behind a token in its URL's fragment, that shows the rack and runs operations on it, as a client of the endpoint. The page is TypeScript with the DOM's types in `src/dashboard/page/`, which `bun run typecheck` checks as a program of its own, and shares the types of the reports in `src/reports.ts` with racku. [After the review of rack dashboard](.agents/decisions/261124_100151-after-the-dashboard-review.md) has the page read the feed from the record before the newest, bounds the waits of `rack ctl` as the dashboard's, checks the options of `rollback()` and `restart()`, and exports `ListenerStatus`, with `ListenerState` deprecated.
- The repository is public since 2026-11-22, as `DreamZora/racku`, as [The repository is public before the first formal release](.agents/decisions/261122_062703-public-before-the-first-release.md) records: with `SECURITY.md`, private vulnerability reporting, and actions pinned by commit.
- `racku/ai`, a fourth entry point, is on `main` since 2026-11-28, as five decisions accepted that day under the user's authorization decide:
  - [racku/ai, intermediate forms of AI APIs with converters to and from vendor formats, and MessagePack as their container](.agents/decisions/261128_012949-ai-api-formats.md): forms of plain data with `extensions` and vendor items, fallbacks for items without an equivalent, `dropExtensions` for untrusted input, a MessagePack codec of racku's own as the container, server-sent events, and the codes `AI_INVALID`, `AI_UNMAPPED`, `AI_LIMIT`, and `AI_VENDOR`;
  - [Chat formats](.agents/decisions/261128_013446-ai-chat-formats.md): Anthropic's Messages API and OpenAI's Chat Completions and Responses, streaming and not, and `ai-chat/v1`;
  - [Generation formats](.agents/decisions/261128_063814-ai-generation-formats.md): fourteen APIs of images and videos, from OpenAI's Images API to Veo, Runway, Kling, MiniMax, Luma, Seedance, Wan, and xAI, through descriptions of HTTP requests, tasks that callers poll, and `ai-generation/v1`;
  - [Decision formats](.agents/decisions/261128_064409-ai-decision-formats.md): TypeSafe's System One API for Jev, OpenRouter's, Perplexity's, Cloudflare's Clef, and OpenAI's Decisions API, and `ai-decision/v1`;
  - [The agent loop](.agents/decisions/261128_071210-ai-agent-loop.md): `agent()`, a chat model that calls tools in turns, with hooks, approvals, pauses, and states to resume from, `commandTools()` from `commands/v1`, and `agentHost()`, which serves runs as `ai-agent/v1` and carries them across a swap, with the code `AI_AGENT`.
- [A device that hosts agents is replaced by a cold swap, and those who follow a run see one run across it](.agents/decisions/261225_232340-agent-host-while-it-stops.md), accepted by the Agent on 2026-12-26, is implemented: such a device declares `swap: "cold"`, so that its callers wait for the next instance; a run that the host holds has neither paused nor ended for its callers and its readers; and as a host starts, it brings its store and its snapshot to the newest state of each run, so that a swap that fails late does no work twice.
- [Endpoints of racku/ai](.agents/decisions/261203_194801-ai-endpoints.md), accepted by the user on 2026-12-03, sends every request of `racku/ai` through `toRequest` to an endpoint, `{ url, versionPrefix?, direct? }`: the descriptions of requests carry their API's version prefix, such as `/v1`, which the URL gets unless `versionPrefix` is `false`, `direct` makes the URL the request's whole URL, and `chatHttp` describes the requests of the chat APIs.
- [Vendors of racku/ai](.agents/decisions/261203_231022-ai-vendors.md), accepted by the user on 2026-12-03, makes a vendor one setting, `{ api, url?, key?, headers?, body?, model? }`, that callers hold and pass with each request: request functions such as `sendChat` send the forms to the vendor it names, `aiDevice()` mounts the AI device, which provides the three AI connectors, takes the setting with each call, and holds none, and clients such as `chatClient(port, setting)` pass a caller's setting with every call and switch it with `use()`. `chatModel()` gave way to the chat client.
- [After checking racku/ai against its vendors' documentation](.agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md), accepted by the user on 2026-12-06, maps BFL's endpoints by their schemas, with its video endpoints and its failed tasks answered with `503`, Runway's models by their families, and Kling's audio by model; fails before sending the requests that the vendors' documentation refuses; and corrects the mappings of the decision APIs. Its tables of endpoints and models follow the vendors' documentation as implementation facts, and live calls with the user's keys wait for the user's word.
- [Kling's audio by endpoint and model, xAI's videos without an audio field, and edits of a source at Wan and Kling](.agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md), accepted on 2026-12-06 under the user's authorization, decides three mappings that the vendor check left: Kling's `settings.audio` by a table of endpoints and models, no `audio` for xAI's videos, and edits of a source whose operation needs no field at Wan and Kling.
- [racku/ai gives a chat vendor back what it needs of its own answers, its reasoning included, and reads the errors, the lists, and the ends of streams that other vendors and gateways send](.agents/decisions/261227_204509-ai-chat-of-other-vendors.md), accepted by the Agent on 2026-12-28, is implemented: a model's reasoning in Chat Completions is a part of the form that goes back to its vendor as it came, such as DeepSeek's `reasoning_content`, OpenRouter's `reasoning_details` with their signatures, and Mistral's `thinking` chunks, and so do the fields of a call, such as Gemini's signature; an answer that a vendor cut, or that holds an error, fails with `AI_VENDOR` instead of passing for a whole one; and fields of another API that set nothing, such as `container: null`, need no fallback.
- The defects that the Agent reported on 2026-12-10, which the user asked to have fixed, are fixed by three decisions that the Agent accepted on 2026-12-11 under [Agents accept decisions on their own](.agents/decisions/261210_204253-agents-accept-decisions.md):
  - [The rack waits timeouts and delays longer than a timer can wait, and racku/ai refuses them and checks every timeout and limit it takes](.agents/decisions/261210_222347-long-timeouts.md): every timer of the rack whose delay a caller sets waits through `armTimer()` in `src/timers.ts`, at any length, and `racku/ai` refuses a timeout longer than a timer can wait;
  - [Checks of every message from a device's thread, a private control port, and the limits of sharing a Worker with device code](.agents/decisions/261210_222556-worker-channels.md): every receiver checks each message of a data channel, a link, and the control channel, so that a malformed one crashes no device and ends no rack; each instance talks to the main thread on a private control port that its Worker's first message carries, and the main thread drops what device code posts on its Worker's own channel, with a warning;
  - [Reports keep errors in a form that JSON writes, within a bound, and the management endpoint always answers JSON](.agents/decisions/261210_222701-error-data-in-reports.md): the rack keeps and answers every error in its reported form, which JSON writes within 4,096 characters, with `cut: true` when the rack cut it, and the management endpoint answers every operation, and its own failures, with JSON.
- [A device's log data is written in the device's own thread within a bound, and rack ctl prints data below racku's own levels compactly](.agents/decisions/261211_073412-device-log-data.md), accepted by the Agent on 2026-12-11, is implemented: the Worker host writes the data of `ctx.log` and of its own entries as JSON text of at most 4,096 characters in the device's thread, with `cut: true` when it cut it, each receiver gets what `JSON.parse` gives of it, and `rack ctl` prints a report's data below its eighth level compactly. [A log entry's message, and a device's error messages, crash reports, watchdog names, and listener host names in the rack's own messages and errors, hold at most 16,384 characters, and the main thread takes no notice whose data JSON writes longer than its bound](.agents/decisions/261212_044259-log-entry-bounds.md), accepted by the Agent on 2026-12-12, is implemented: the Worker host cuts a log entry's message to 16,384 characters, the last of them `…`, the rack cuts a device's text so before it joins it into its own messages and errors, and the main thread drops a notice past those bounds, with the control port's warning. [An instance logs at most 1,000 entries of each level in each window of 10 seconds, of 250,000 characters together, unless the start option logLimit raises both, and the log says what it lacks](.agents/decisions/261223_192543-log-budget.md), accepted by the Agent on 2026-12-23, is implemented: the Worker host counts an instance's entries in the device's own thread, drops those beyond the budget of their level until the window ends, and logs that it does, and how many; the start option `logLimit`, and `--log-limit`, raise the budget. [The rack hears at once of the first 100 watchdogs that an instance arms in a second, and of later ones as the second ends](.agents/decisions/261224_082911-watchdogs-armed-in-a-second.md), accepted by the Agent on 2026-12-24, is implemented, in the device's own thread too.
- [At the end of its start, of each operation, and of each fallback, the rack moves its devices to where what they run fits](.agents/decisions/261223_010700-where-devices-sit.md), accepted by the Agent on 2026-12-23, is implemented: after a change that failed in part, or a fallback, the rack moves the devices so that each lies above what it runs with, and warns of what no order holds; a device that a change leaves out serves until it is unplugged.
- [A device keeps the configuration that it runs until an instance with the new one serves, and a fallback starts the known-good firmware with the configuration from before the update](.agents/decisions/261223_052414-configurations-that-ran.md), accepted by the Agent on 2026-12-23, is implemented: a change of configuration that fails leaves the device serving, through crashes too, with the configuration that it runs, each later reload tries it again, and a fallback starts the known-good firmware with the configuration with which that ran last.
- [In a reload, a device whose new firmware drops a port waits until the devices that use the port have turned to its new provider, and goes together with them when none of them can go first](.agents/decisions/261223_033214-contracts-that-move-between-devices.md), accepted by the Agent on 2026-12-24, is implemented: `reload()` takes its plugs and replacements one at a time, each once every need stays served, turns the users of a port that goes to its new provider first, and replaces together the devices that wait for each other, so that an edit that moves a contract applies in one reload; and at a crash on probation, those devices go back together that need each other's earlier firmware, while the others keep theirs, and those that the update left alone run on.
- [A device that can't start while one that it uses is down starts again once that one runs, and its crashes count only when all that it uses has stayed up](.agents/decisions/261224_055131-starting-once-providers-run.md), accepted by the Agent on 2026-12-25, is implemented: such a device waits for the other one, at most `hookTimeout`, before its next start, and holds back neither the fallback of others nor an operation meanwhile; a crash counts only when each device that the crashed one uses, but for one that uses it in turn, has been up since the crashed one last failed; devices that need each other in a circle start one at a time; and one whose old firmware doesn't start either, after a cold swap or a restart that failed, resets up to its crash limit.
- [Each event reaches its subscribers once, also while the device that emits it, or a subscriber, is replaced](.agents/decisions/261226_001038-events-across-swaps.md), accepted by the Agent on 2026-12-26, is implemented: an instance's events go out from its `activate` on until it ends, also once another one has replaced it, or, when that one has its state, until its `powerOff`; a provider keeps what waits for each need of a device above in an outbox of its own, which outlives the links and the instances of that device; a device that is replaced, unplugged, or stopped with the rack first takes the events and the calls that have come to it, for at most `drainTimeout`; and the decision, with the guide to updates, names what a subscriber still misses.
- [A hot swap keeps a listener's port from other users' programs, on Windows with a guard of the port, can move the listener to another host name, and answers the requests that still come to the old instance](.agents/decisions/261226_221627-listener-handover.md), accepted by the Agent on 2026-12-27, is implemented: a listener shares its port between two instances only where no program of another user can join it, on Windows beside a socket with which the rack guards the port; elsewhere the old one stops first, once it has checked that it could listen again; macOS's `::ffff:0.0.0.0` is refused; a request that comes to an instance which has left service gets the device's answer or 503; and an instance with listeners ends its own thread, so that no client gets Bun's `204 No Content`.
- [A device whose new instance crashes right after a hot swap starts again at once, beside the old instance that still answers what came to it](.agents/decisions/261227_041229-crash-after-hot-swap.md), accepted by the Agent on 2026-12-27, is implemented: it does so once; after a second failure of its own, for firmware that declares `cold`, and where it shares its probation with others, it waits for the end of the old instance, and the log says so; and `status()` shows it `resetting` from the crash on.
- [A manifest can give the start options that tune its rack, over which those of start() and of the command's flags win](.agents/decisions/261227_205737-start-options-in-the-manifest.md), accepted by the Agent on 2026-12-28, is implemented: `options` in a manifest gives any of the eight options of `start()` that tune a rack, such as `watchdog`, `probation`, and `callTimeout`; a reload that would change one of the values that hold is refused; and what a watch logs when it, or a reload, fails reaches the rack's log, and with it `events()`, once until it changes. An option of a single device's own for `probation` waits in issue #35.
- [A hot swap goes on with the new instance when the old one hangs or dies, and the event-loop watchdog watches an instance until it ends, but for the hooks that it runs](.agents/decisions/261227_210334-hot-swaps-of-hung-devices.md), accepted by the Agent on 2026-12-28, is implemented: a change to a device that hangs applies once the watchdog, or `hookTimeout`, has ended the old instance, without the state that it didn't give; it applies beside a thread that stays stuck in native code too, unless the new instance has still to power on, or needs a port of that thread alone; and while an operation replaces a device, its new calls and events wait from the moment on that the old instance is gone.
- [A call's `signal` aborts at its provider before the rack cancels the stream of its answer, and `httpHandler` sends the chunks that Bun's server sends](.agents/decisions/270102_051400-answers-that-stream-as-in-buns-server.md), accepted by the Agent on 2027-01-02, is implemented: a device that ends its work by the `signal`, as Bun's own examples do, no longer crashes when its client leaves or takes nothing more; a response body can hold text and buffers of any kind, and any other chunk breaks it; and the HTTP panel warns of a streamed body that fails, or whose client takes nothing more, and cancels a stream whose headers HTTP refuses.
- `rollback()` without `to` passes over the updates that kept the firmware, such as a restart whose build came out the same, in both forms, as [A change of form](.agents/decisions/261211_025602-chassis-details.md#a-change-of-form) has it.
- The `chassis` form, which runs each instance of a device in a child process of its own, is complete, and merged into `main` on 2026-12-23:
  - the user accepted [The chassis form, which runs each instance of a device in a child process of its own](.agents/decisions/261210_082430-chassis-form.md) and [The processes that a chassis device starts end with its instance, and its child runs without Bun's no-orphans mode](.agents/decisions/261210_142909-chassis-processes.md) on 2026-12-10; the Agent accepted [Details of the chassis form that its decisions leave open](.agents/decisions/261211_025602-chassis-details.md) on 2026-12-11, [The chassis relays pass a log entry's data as the device's thread writes it, and cut only a log message too long to cross a process](.agents/decisions/261212_043208-chassis-log-data.md) on 2026-12-12, [The chassis relays refuse every string too long to cross a process before they send it, and take Bun's error for a message too large to serialize as a refusal](.agents/decisions/261212_081412-strings-across-a-process.md) on 2026-12-12, [The chassis relays refuse a message whose objects and keys reach 2^22, and cut each name in a refusal's own error to 1,024 characters](.agents/decisions/261215_024251-keys-across-a-process.md) on 2026-12-15, after the user sent it back for further review, and [The chassis tests' bridges and hosts also stand for the faults that the decisions' rules and tests need](.agents/decisions/261216_002012-chassis-test-faults.md) on 2026-12-16;
  - its first part, P1, is built: the blocks in `src/chassis/`, the wire between a bridge and its host, the relays with their walk, which refuses every string too long to cross a process and every message whose objects and keys reach 2^22, and which cut each name in a refusal's own error to 1,024 characters, the process-group helpers, and the child's environment, command, and build;
  - its second part, P2, is built: in a placed rack, `slot(file, { form: "chassis" })` and the standard devices' `form` run each instance of a device in a child process of its own, through the bridge, `bridge.ts`, which the instance's Worker runs, and the host, `host.ts`, which the child runs, with `form` and `pid` in `status()`, the crash details, the log's entries, stuck instances, the process groups that end with an instance, and the reference's rows for them. Its tests passed on Linux and macOS in a run of `check.yml` on 2026-12-16, and on Windows, with the fixes for Windows below, in a probe run on 2026-12-17;
  - its third part, P3, is built: in a scanned rack, the manifest's `chassis` paths and a spec's `form` run a device's instances in child processes, the files of hot-plug directories included; an edited manifest that changes a device's form replaces the device; the management endpoint's `plug` takes a form; and `bench()` runs the device under test in the form that its options give, with the guides' sections for them. Its tests ran with P2's;
  - [Code that the manifest or a plug puts in a child process stays in one until one of them says otherwise, and a chassis path covers the files of a hot-plug directory wherever the directory leads](.agents/decisions/261222_235822-new-instances-in-the-declared-form.md), which the Agent accepted on 2026-12-23 on the user's word, in place of [the decision that waited for the user](.agents/decisions/261216_065204-after-the-p3-review.md), which it rejected, is built: `src/forms.ts` keeps the forms that the manifest and the plugs gave each device, its firmware, and its file, by which a swap, a restart, a rollback, and a reload start code that they put in a child process in one, and a fallback starts the known-good firmware as it ran last. The other defects that P3's review found are fixed;
  - [An injected crash ends the device's Worker even when the device's own code takes uncaught exceptions](.agents/decisions/261216_221231-injected-crashes-and-own-listeners.md), which the Agent accepted on 2026-12-23 on the user's word, is built: `injectFault("crash")` reaches the paths of a crash also in a device that registers its own `uncaughtException` listener or capture callback;
  - [On Windows, a chassis child's host keeps every process that its device starts in a job object of its own, and the bridge reads the child's whole exit code, both through bun:ffi](.agents/decisions/261217_044107-chassis-children-on-windows.md), which the Agent accepted on 2026-12-17 after a run of `check.yml` on 2026-12-16 failed on Windows, is built, with the fixes of that run's other failures: on Windows, every process that a `chassis` device starts ends with its instance, those started `detached` included, which comes first over [the processes decision](.agents/decisions/261210_142909-chassis-processes.md) there, and a crash's detail names the whole exit code, such as `0xC0000005`. With them, the whole suite passed on Windows in probe runs on 2026-12-17 and 2026-12-23;
  - its fourth part, P4, is built, as [CI runs the suites again with chassis devices](.agents/decisions/261211_024803-chassis-parity-in-ci.md), which the user accepted on 2026-12-16, [The chassis passes run in CI jobs of their own](.agents/decisions/261222_235446-chassis-passes-in-jobs-of-their-own.md), which the Agent accepted on 2026-12-23, and [Each CI job runs the suite or one pass](.agents/decisions/261228_064558-one-run-of-tests-per-ci-job.md), which it accepted on 2026-12-28, decide: the switch (`test/fixtures/forms.ts`), its script (`scripts/test-chassis.ts`), the jobs of `check.yml` that run the passes, and the rule for commits;
  - its fifth part, P5, is built: an executable that `rack compile` made runs each instance of a `chassis` device in a child process that it starts as itself, with `--racku-chassis-host` as its first argument, from the device's packaged firmware or its outside file;
  - its sixth part, P6, is built: the dashboard shows a `chassis` device's form and process id, and the process ids of its stuck instances;
  - its seventh part, P7, is built: the guides, the concepts, the design, the README, `SECURITY.md`, the skill, and the reference say when a device belongs in a child process, what that changes, and what can't cross to it.
- Do not assume that a module, command, or directory exists; trust the actual repository content.

## Project positioning

- **Direction**: racku aims at software that AI agents change while it runs, like changing an engine in flight. An agent replaces one device while the others keep serving, and a change that fails stays in its device, is reported, and falls back to the firmware that worked. The user set this direction on 2026-12-10.
  - It sets priorities, not scope: the core stays free of application logic, and the builder still decides what a rack holds.
  - When work competes, prefer what makes such changes safe and visible to an agent: a change confined to one device file, contracts with schemas, probation with fallback and rollback, faults that stay in their device, results an agent can read as plain data, and documentation and a skill that an agent can build from alone.
- The framework provides only the rack runtime and standard base components. Which devices go into the rack, and whether they form a backend, a frontend, a desktop application, or something else, is up to the builder ([Project scope](.agents/decisions/261112_035941-project-scope.md)).
- The core contains no logic for a specific application type; such capability can only be a device.
- The technology stack is Bun, with TypeScript and ESM. Bun is the runtime, the package manager, and the test runner, and its built-in capabilities are preferred.
- The license is MIT ([License](.agents/decisions/261112_035940-mit-license.md)). Every new dependency must be MIT-compatible.

## Design principles

Rack terms make the system easy to understand; they don't prescribe behavior. Features come from the goals and practices below, as [Design goals and principles](.agents/decisions/261117_062916-design-principles.md) decides.

**Goals**, in this order when they conflict:

1. **Reliability**: the rack keeps serving what it can. Every fault is detected, contained to its device, reported, and recovered from along a defined path.
2. **Maintainability**: each part can be understood, changed, and tested on its own.
3. **Observability**: an operator can see what the rack is doing, what it did on its own, and why.
4. **Extensibility**: builders add capabilities as devices and connectors, without changing the core.

**Simplicity**, after the Linux philosophy:

- One mechanism does one thing and composes with the others.
- The rack provides mechanisms; devices and manifests set policy.
- Reuse an existing path before adding a new one.
- Keep state and interfaces as plain data a person can read: text files, JSON, structured logs, and error codes.
- Keep options few, each with a safe, documented default.

**Reliability**, after industrial, automotive, and aerospace practice:

- Bound every queue, backlog, retry, record, file, and wait.
- Give every wait a timeout, and every timeout a defined outcome.
- Contain faults: a fault in one device must not stop the others or the rack.
- Fail fast and explicitly, with a structured code. Never fail silently, hang, or retry without limit.
- Supervise what can hang or crash, within limits. The service manager supervises the rack process.
- Keep a known-good state to return to, and make every change reversible.
- Prefer fixed, declared limits and explicit states to adaptive heuristics, so behavior under faults and overload stays predictable and testable.
- Validate data at every boundary.
- Test the failure paths, such as crashes, hangs, timeouts, overload, and bad updates, not only the paths that work.

**Within JavaScript's limits**: garbage collection, one event loop per thread, and third-party code rule out the timing guarantees of C on a real-time system. Aim for every known failure mode to have a detection, a bound, a recovery, and a test, and document the limits that remain instead of implying guarantees.

**Borrowed concepts**: adopt a physical concept only when it serves a goal through a mechanism that suits software; reshape or drop the rest. A decision for a feature states the goals it serves, the failure modes it handles, its bounds, how an operator observes it, and how tests exercise its failures.

## Architecture overview

See [Automatic assembly from scanned device files](.agents/decisions/261116_233919-automatic-assembly.md), which comes first where they differ, then [Rack runtime architecture](.agents/decisions/261112_035942-rack-architecture.md) and [Hot swap and hot reload](.agents/decisions/261112_035943-hot-swap.md) for details. The devices in the diagram below are examples only.

```text
rack (one process)
├── main thread: backplane · slot state machine · power sequencing · supervision · management bus
│     runs no devices and never imports device code; devices are mounted by path
├── U12 http-panel form=sled  -> a panel: listens with ctx.serve, calls the devices below it
├── U10 orders  form=sled     -> one Worker per device (default)
├── U5  memkv   form=sled     -> another Worker
└── U3  sqlite  form=chassis  -> a child process of its own
```

- **Basic composition**: the rack is one process, with a child process for each instance of a `chassis` device; devices are hot-swappable modules, the backplane is the only communication channel between devices, and panels are devices that hold the external ports, as [Panels as devices, with listeners that survive swaps](.agents/decisions/261118_070617-panels-as-devices.md) decides.
- **Gravity rule**: a device may depend only on devices in lower slots. On cold start, devices power on from the bottom up; on shutdown, they power off from the top down. In a scanned rack, the plan places every device above what it needs, and a cycle fails at startup.
- **Three buses**: the power bus carries lifecycle, the data bus carries business calls, and the management bus carries out-of-band commands.
- **Firmware**: each device is built into one bundle with a content hash, and the hash is the version, so a reload leaves a device alone whose hash and configuration are the same, unless a changed one can't be replaced without it.
- **Swap**: insertion, removal, replacement, and hot reload all use the same process. Requests make before break, background tasks break before make, and any failing step rolls back to the old instance.

### Terminology

Use the English identifiers in the table below consistently in code. Do not call a device a plugin, a module, a component, or a service.

| Term | Code identifier | Meaning |
|---|---|---|
| Rack | `rack` | One process and one deployment unit; 42U by default, configurable |
| Slot | `slot` | A position in the rack, numbered from 1 at the bottom up |
| Device | `device` | A hot-swappable module that occupies one or more U |
| Connector | `connector` | A contract with a name, a version, and schemas, for example `kv/v1` |
| Port | `port` | One instance of a connector on a device, addressed as `<device>.<port>` |
| Backplane | `backplane` | The only communication channel between devices |
| Link | `link` | A `MessageChannel` the backplane sets up from one need of a consumer instance to a provider port; calls and events between devices travel on it |
| Patch | `patch` | An explicit connection that picks the target when the choice is ambiguous |
| Panel | `panel` | A device that owns external connections, such as the standard HTTP panel, and passes the work to other devices through the backplane |
| Listener | `listener` | An HTTP server, WebSocket included, that a device opens with `ctx.serve`, and that the rack hands over across swaps |
| Switch | `rackSwitch` | A device that offers the ports of its needs to other racks |
| Uplink | `uplink` | A device that provides, in its rack, ports that the switch of another rack offers |
| Firmware | `firmware` | The hashed bundle a device is packaged into |
| FRU data | `fru` | The model, height, and `needs`/`provides` that a loaded device reports |
| Form | `form` | `sled` (Worker), `chassis` (child process) |
| Swap | `swap` | The process shared by insertion, removal, replacement, and hot reload |

### Hard constraints

These constraints come from the two architecture decisions above. Breaking any one of them breaks hot swap, so changing one requires a new `accepted` decision.

1. Devices interact only through backplane addresses; they never import each other's code and never hold each other's instances.
2. The rack main thread never imports device code; devices are mounted by path.
3. Ports carry only structured-cloneable data, errors must be serializable, and timeouts and cancellation must cross the backplane.
4. Background tasks start only after `activate` and stop in `deactivate`.
5. Panels are devices. The rack's main thread holds no external connections except the management endpoint; devices open listeners with `ctx.serve`, which the rack hands over across swaps.
6. A device may depend only on devices in lower slots. A running rack can hold others: while the steps of a change run, and in what a change that failed in part, or a fallback, leaves, by [What no order holds](.agents/decisions/261223_010700-where-devices-sit.md#what-no-order-holds).
7. Hot reload goes through the swap process only; `bun --hot` or reloading modules in-process is not a substitute.
8. The core contains no logic for a specific application type.

## Decision records

Read [Decision records](.agents/decisions/261112_035939-decision-records.md) and [Agents accept decisions on their own, and record how they reached each one](.agents/decisions/261210_204253-agents-accept-decisions.md), which comes first where they differ, before writing a decision. Summary:

- **Location**: `.agents/decisions/`, stored flat. File names are `<YYMMDD>_<hhmmss>-<topic>.md`, with the local time of the first recording.
- **Division of labor with `docs/`**: `docs/` holds only user-facing project documentation, never decision records.
- **Format**: the first two lines are `# Decision: <title>` and `Status: <status>`; the body is `## Background`, `## Decision`, `## Alternatives`, `## Impact`, in that order, then `## Decision process` in every decision from `261210_204253` on once it is accepted, superseded, or rejected, or while it is left for the user.
- **Status**: `proposed`, `accepted`, `superseded — replaced by [...](...)`, `rejected — <reason>`.
- **Who accepts**: since 2026-12-10, an agent may accept or reject a decision on its own, without the user's confirmation, as [Agents accept decisions on their own](.agents/decisions/261210_204253-agents-accept-decisions.md) decides, in every session until the user changes it. The decision must have been drafted in the user's sessions, not be left for the user, have every section the format requires and no open question, have finished its reviews, and have a complete `## Decision process`. A decision drafted by anyone else, such as in an outside pull request, stays `proposed` for the user. A committed proposal that is rejected is kept as `rejected`.
  - **Left for the user**: an agent neither accepts nor rejects a decision that changes that decision's Who accepts, Left for the user, The review, or The record, or of a decision that replaces them, other than by adding to what they require, or adds to what an agent may decide; that has an agent tag a version, publish a package, change the repository's visibility, or change the license without the user's word, or changes that these wait for it; that has an agent report to anyone outside `DreamZora/racku`, such as Bun's tracker, or changes that reports wait for the user's word; or that removes a step at which the user is asked, such as before starting a run of `check.yml` on a branch. The acts that accepted decisions leave to an agent, such as the GitHub release of a tag, a trial round's issues in this repository, and runs of `net-tool.yml`, stay with it. Such a decision is reviewed like any other, and stays `proposed`, with "Left for the user: <reason>" in its `## Open questions` and its `## Decision process` so far; so does one that its reviews leave for the user. Work that depends on it stops, and no code is written for it; other work goes on.
  - **When the user doesn't answer in time**: when the Agent has put a question to the user, such as a decision left for the user or an act that waits for the user's word, and the user hasn't answered it by the time the work needs the answer, the Agent may choose the answer that it holds most suitable and go on, as [When the user doesn't answer a question in time, the Agent chooses what it holds most suitable](.agents/decisions/261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md) decides. This covers the acts of Left for the user too; the Agent still asks first, and weighs what can't be undone. A decision drafted outside the user's sessions stays the user's. The Agent records each such choice in full: the question and when it was put, the options, the choice, and the reasons, for a decision in an entry of its `## Decision process` that cites that decision. Its next report names each such choice, and an answer that comes later replaces it.
  - **Review**: before deciding, a reviewer that didn't draft the decision reads it: a fresh agent, not a fork of the drafter's session, on the drafter's model or on the review model the user designates, or a person. It gets the decision, its record so far, its sources, and the code, not the drafter's conclusions; it marks the findings it holds blocking, and says whether the decision goes to Fable. Resolve every finding: change the decision, or decline the finding and say why; a finding that a statement contradicts its source can't be declined, and a declined blocking finding goes to Fable. Review every change other than wording and links again. Every round counts, whoever reviews it: a decision that still needs such a change after the third round is left for the user, and its count starts again when the user sends it back.
  - **Fable**: a decision with no clear tradeoff, one that changes a security rule, and a breaking change go to the review model the user designates (currently Fable) when the drafter or a reviewer says so. Its conclusion binds: make every change it asks for, or put your reasons to it in a further round; a finding it keeps is made, or the decision is left for the user. Once a decision goes to Fable, its later rounds are Fable's. When Fable can't be reached, the decision waits for Fable or for the user.
  - **Record**: every decision from `261210_204253` on has `## Decision process`, after `## Impact` and before `## Implementation`, once accepted, superseded, or rejected, and while left for the user; so does one the user decides, and one written earlier and decided later. It records, in order, with dates: what started the decision; what was read, measured, or probed, with commands and runs; each draft and review, with the reviewer, its model, what it was given, whether the decision goes to Fable and who said so, every finding, which were blocking, and what became of each; each open question and its answer, or that there was none; the acceptance or rejection, in an entry that starts "Accepted by the user", "Accepted by the Agent", "Rejected by the user", or "Rejected by the Agent", quoting the user's words with a translation, or citing the decision; and what wasn't checked. The reasons and grounds stay in `## Background`, `## Evidence` (or `### Evidence` within `## Background`), `## Alternatives`, and `## Impact`. These decisions have no `## Confirmation`.
  - **Reports**: a commit that accepts or rejects a decision says so in its subject, and its body repeats the entry's first words, such as "Accepted by the Agent". The report to the user names each decision accepted or rejected, with a line on what it decides, and each decision left for the user, with the reason and the work that waits on it.
  - **The user's word comes first**: the user can accept, change, or reject any decision, before or after an agent decided it. A decision the user changes or rejects after acceptance is replaced by a new decision that quotes the user, and the old one becomes `superseded`.
- **Editing rules**: the content of an `accepted` decision is never rewritten; write a new decision to replace it. Only implementation facts such as paths and symbol names follow the code, and dated entries, each naming who added it, may be added at the end of `## Decision process`; one that shows a recorded statement to be wrong is reported to the user.
- **When a decision is required**: architecture, public API, connectors, backplane protocol, data formats, runtime dependencies, toolchain, repository layout, process, breaking changes, security rules, or any departure from an existing decision. Local mechanical edits do not need one.
- **Code reference format**: `@decision .agents/decisions/<file>[#anchor]`.
  - A module that implements a decision references it in the file-header JSDoc.
  - A construction that only makes sense because of a decision references it in a line comment at that spot.
  - A test that pins a decision's behavior references the decision too.
- **Reference requirements**: a referenced decision must exist and be `accepted`. When a decision is superseded, update every reference in the same change.
- **Check**: `bun run check:decisions` enforces the location, file name, format, status, and code reference rules above, including that a referenced `#anchor` exists; that `## Decision process` comes after `## Impact` and before `## Implementation`; and that every decision from `261210_204253` on has it once accepted, superseded, or rejected, or while its `## Open questions` holds "Left for the user:", and has no `## Confirmation`. It checks headings and that line only; whether a record is complete is for the review.

## Development workflow

1. Read this file and the relevant decisions (`ls .agents/decisions`, then grep by topic).
2. If the task requires a decision, or conflicts with an existing one, write the decision first, have it reviewed, and accept it with its `## Decision process`, as [Decision records](#decision-records) describes; a decision left for the user waits for the user's word, and so does the work that depends on it, until the answer is late, as **When the user doesn't answer in time** under [Decision records](#decision-records) says. Do not write implementation code before the decision is accepted.
3. Implement only what `accepted` decisions cover, do not widen the scope along the way, and reference decisions in code as required.
   - Hand complex tasks of several steps to subagents when their results can be verified, such as by tests, a gate, or a comparison with the state before. The brief gives the goal, the sources, the files to change, and the checks that show the task done, and each subagent that changes files beside others gets a worktree of its own. The agent that hands a task over runs those checks itself, whatever the report says, and integrates and commits the result.
4. Put tests and implementation in the same change, using `bun:test`. See the global rules for how documented capabilities map to tests.
5. Run the checks closest to the change first, then widen them with the scope; see [Commands](#commands). Report only commands that actually ran, with their results.
   - CI runs only for pushes to `main` and manual runs, so `bun run check` before each commit is what checks a branch. A change to platform behavior, such as paths, sockets, signals, or file modes, needs a manual run on its branch before it merges; ask the user to start one.
   - Before a commit that changes `src/` other than `src/ai/` and `src/dashboard/`, `test/fixtures/`, a file of the set that `scripts/test-chassis.ts` lists, `test/ending.test.ts`, or `scripts/test-chassis.ts`, run `bun run test:chassis` after `bun run check`; before one that changes `src/chassis/`, run `bun run test:chassis --alternate` too, as [Locally](.agents/decisions/261211_024803-chassis-parity-in-ci.md#locally) decides. Never run a pass beside `bun test`, or beside another pass, in one checkout: `test/fixtures/app.ts` removes `test/fixtures/.rack` as it loads, under the other run's firmware.
   - The installer workflow, `net-tool.yml`, needs no asking: the Agent starts its runs by the rule of [When the workflow runs](.agents/decisions/261120_203926-net-tool-installers.md#when-the-workflow-runs), which the user left to it, and says why in its report.
6. Finish by updating `## Implementation` in the affected decisions and the documentation they affect, in `README.md` and `docs/`. A test that confirms what a section of the documentation says names it as `@doc <document>#<anchor>`, and every section of `docs/guides/` and `docs/reference/` needs such a test, as [A README that explains racku, and complete documentation that tests hold to the code](.agents/decisions/261119_055008-documentation.md#tests-that-hold-the-documentation) decides; `bun run check:docs` checks it. Commits follow the global rules and list the relevant decisions in `Context:`.

## Versions

[Informal versions until the first release, and the Bun versions racku follows](.agents/decisions/261119_054816-versions-and-bun.md) and [The first formal release](.agents/decisions/261122_005312-first-formal-release.md) decide these rules.

- From 1.0.0 on, racku follows semantic versioning, as [The version, and what it promises](.agents/decisions/261122_005312-first-formal-release.md#the-version-and-what-it-promises) defines: only a major version breaks the public API that `docs/reference/` documents, and a part of it that is to go is marked deprecated in a minor version first. The informal versions before it, 0.1.0 to 0.7.0, promised nothing.
- Every version is tagged at the user's word, with `package.json` set to it in a commit of its own before the tag, and published to npm as `racku` by the user, from a clean clone of the tag. The repository is public since 2026-11-22, as [The repository is public before the first formal release](.agents/decisions/261122_062703-public-before-the-first-release.md) records. Apps add racku from npm, and an unreleased commit through git. Until racku is on npm, they add it through git at the tag of its newest version, so the commit that sets a new version changes that tag in the documentation too, as [Apps add racku through git until racku is on npm](.agents/decisions/261123_020201-git-installs-until-npm.md) decides.
- Fixes go into the newest minor version only. A fix for a vulnerability comes as a patch, and its release notes say so.
- racku names a minimum Bun version, not a pinned one, and supports every later release.
  - The minimum is 1.5.0: Bun before it holds back the messages of a channel while a test waits in `expect().rejects` or `.resolves`, the third of the watched bugs, which racku worked around until then.
  - `engines.bun` names it as `>=1.5.0`. `@types/bun`, `.github/workflows/check.yml` and `net-tool.yml`, the README's Requirements, and this file name the same version, and `test/bun-version.test.ts` checks that they agree.
  - CI tests the minimum on Linux, macOS, and Windows, and the latest Bun release on Linux. A failure on the latest release is a defect: fix racku, or work around the bug of Bun and record it.
  - A minor version may raise the minimum when work needs it, such as for a fix, an API, or a workaround that can go, and its release notes say so. Move the six places in one change, run CI by hand on its branch, and say why in the commit.
  - Use only the Bun APIs that the minimum has. Code that exists for a bug of a Bun release names the bug and the release.

## Commands

| Purpose | Command |
|---|---|
| Run all tests | `bun test` |
| Run one test file | `bun test test/connector.test.ts` |
| Run the tests whose names match a pattern | `bun test -t "<pattern>"` |
| Type check | `bun run typecheck` |
| Check formatting and lint rules | `bun run lint` |
| Apply formatting and safe lint fixes | `bun run format` |
| Check decision records and `@decision` references | `bun run check:decisions` |
| Check the documentation, its links, and the `@doc` references of tests | `bun run check:docs` |
| Render the README's image from `docs/images/rack.html`, and write its hash into the README | `bun run render:images` |
| Run the type check, lint, decision gate, documentation gate, and tests in order | `bun run check` |
| Run the parity run's set again with every device `chassis`, the chassis pass | `bun run test:chassis` |
| Run the set again with each rack's devices `chassis` and `sled` in turn, the alternating pass | `bun run test:chassis --alternate` |
| Run a pass on some files of its set only | `bun run test:chassis [--alternate] test/links.test.ts` |
| Run the example app | `bun src/cli.ts start examples/shop-api/rack.ts` |
| Run the example app with hot reload | `bun src/cli.ts dev examples/shop-api/rack.ts` |
| Serve the dashboard of the running example app | `bun src/cli.ts dashboard --dir examples/shop-api` |

## Coding standards

- **Language**: code identifiers, comments, JSDoc, and every repository document, including this file and everything under `.agents/`, are in standard American English.
- **Types**: TypeScript runs with `strict`; no `any`, and when it is unavoidable, comment why.
- **Public API**: every exported symbol has JSDoc stating its parameters, return value, possible errors, and lifecycle constraints.
- **Comments**: state only the constraints and reasons a reader needs, never restate the code. Link to the decision when the reason is long.
- **Errors**: use structured errors with codes that survive the backplane; every empty `catch` explains why it is empty.
- **Temporary files**: tests remove the temporary files and directories they create promptly. When the files still have value, removal can wait, such as for a directory that later tests of the same run share, or what a failing test leaves for examination.
- **Scratch files**: worktrees, copies, downloaded tools, logs, notes, and every other file of an agent or a script that isn't part of the repository go into `.scratch/` at the repository's root, which Git ignores, such as `git worktree add --detach .scratch/wt/<name> <commit>`. Remove each scratch file and directory as soon as its use ends, not at the end of the task; keeping a task's scratch files in one directory lets one removal clear them. Agents and scripts do not put files under `/tmp` at will, and never many or large ones: it is often held in memory, so what stays there takes memory from the whole machine.
- **Dependencies**: a new runtime dependency needs a decision first; do not add a third-party package when Bun built-ins suffice.
- **Naming**: use the words in the glossary; do not invent synonyms.

## Prohibitions

- Do not introduce a new architecture, public API, connector, runtime dependency, directory, or toolchain without an `accepted` decision.
- Do not rewrite the content of an `accepted` decision. Do not accept or reject a decision without its review and its `## Decision process`. Do not accept or reject a decision left for the user before the user's answer is late, as **When the user doesn't answer in time** under [Decision records](#decision-records) says, or one drafted outside the user's sessions: the user decides those.
- Do not import device code in the rack main thread, and do not let devices import each other or hold each other's instances.
- Do not modify or delete tests just to make them pass. A test may change only when an `accepted` decision covers the behavior change, or when it is clear that the test itself is wrong; the commit then says what was wrong and how that was shown. See [When a test may change](.agents/decisions/261118_011457-changing-tests.md).
- Do not create, change, move, or delete anything outside this repository's directory, such as in its parent directory or in a project beside it. Everything that an agent does stays inside, as **Scratch files** under [Coding standards](#coding-standards) says. Only what the tests put into the system's temporary directory, and remove again, and what an agent's own program keeps for it, such as its memory, lie elsewhere.
- Do not commit files unrelated to the task, such as temporary probe scripts, editor configuration, or build output.

## Repository structure

```text
AGENTS.md            this file; CLAUDE.md is a symlink to it
README.md            the front page of the documentation; test/example.test.ts runs its quick start,
                     and test/readme.test.ts its hot-reload example and the image's rendering
docs/                user documentation; README.md is its map
  getting-started.md an app of one's own; test/getting-started.test.ts installs and runs it
  concepts.md        how a rack works
  design.md          why racku is built this way, and its limits
  guides/            how to do one thing; test/guides.test.ts runs the app they build
  reference/         the API, the rack command, error codes, reports, and limits;
                     test/reference.test.ts holds them to the code
  images/            rack.html, the source of the README's image, and rack.png, which
                     bun run render:images renders with Chrome or Chromium
LICENSE              MIT
SECURITY.md          how to report a vulnerability privately, and what racku protects against
package.json         manifest, exports, bin, and scripts
tsconfig.json        TypeScript configuration
biome.json           formatter and linter configuration
bun.lock             lockfile
.gitattributes       LF line endings in every checkout, Windows included
src/                 framework source
  index.ts           entry point of racku
  cli.ts             the rack command (start, dev, plan, compile, ctl); commands.ts holds what an
                     executable shares with it, and dev.ts the file watcher
  compile.ts         rack compile: packages a rack, its firmware, and packages into one executable
  executable.ts      the command line of an executable that rack compile made
  packaged.ts        what an executable carries, the keys of its device files, and its
                     import.meta paths
  rack.ts            assembly, power sequencing, swaps, resets, and the rack handle
  backplane.ts       links between instances, holds and switches, and calls from outside the rack
  instance.ts        the main thread's handle on one device Worker
  worker.ts          the Worker host: firmware, hooks, link traffic, and counters
  metrics.ts         the counter shapes rack.metrics() returns, and the count of errors by code
  reports.ts         the shapes of status(), history(), events(), and the events of subscribe(),
                     without Bun, which the dashboard's page shares
  plan.ts            the planner of scanned racks, and the plan file
  control.ts         the management endpoint that rack ctl talks to
  dashboard/         rack dashboard: server.ts serves the page and forwards its requests to the
                     management endpoint; page/ is the page, TypeScript with the DOM's types and
                     a tsconfig.json of its own, which Bun bundles with its HTML imports
  transfer.ts        checks and moves the buffers that calls and results transfer
  streams.ts         both ends of the byte streams in calls, on a link or the data channel
  logbudget.ts       how much an instance logs in a window, which its Worker host counts
  options.ts         the options that tune a rack, which a manifest and start() can both give: their
                     defaults, their checks, and which value holds
  timers.ts          armTimer(), which every timer of the rack whose delay a caller sets waits
                     through, at any length, and the queue of the timeouts of a device's calls
  turns.ts           how the Worker host takes the messages of its ports, so that the device's event
                     loop turns between them, however many wait
  listeners.ts       the listeners that devices open with ctx.serve, in the Worker host
  ports.ts           which listeners share their port between two instances, by the system and the
                     host name, and where to look for another program at the port of one that doesn't
  guard.ts           the guards of the devices' ports on Windows, which keep other users' programs
                     off them, through ws2_32.dll and bun:ffi
  firmware.ts        per-device Bun.build with content hashes
  forms.ts           the forms that the manifest and the plugs gave the devices' code, by which a new
                     instance starts in the rack's process or in a child process
  chassis/           the chassis form, which runs each instance of a device in a child process:
                     bridge.ts, which a chassis instance's Worker runs in the rack's process, and
                     host.ts, which the child runs on its main thread, from host-entry.ts under
                     bun; wire.ts, their envelopes, the walk that finds what can't cross a process,
                     and the ports that a request hands over; relay.ts, what the relays do with
                     what can't cross, and their counts of a link's events; group.ts, the process
                     groups of children; child.ts, a child's environment; entries.ts, its command
                     and build, and the seams for tests; windows.ts, the calls of kernel32.dll
                     through bun:ffi on Windows, the host's job object and the bridge's read of a
                     child's whole exit code; and empty-bunfig.toml
  ai/                entry point of racku/ai, which the runtime never imports: common.ts, what the
                     forms share; msgpack.ts and container.ts, the container; sse.ts; http.ts, the
                     descriptions of HTTP messages; errors.ts; connectors.ts; vendors.ts, settings
                     and the request functions; clients.ts; device.ts, the AI device, which
                     mount.ts mounts; chat/, generation/, and decision/, a form and a module per
                     API each; agent/, the agent loop
  racks/             entry point of racku/racks, which the runtime never imports: wire.ts, the
                     messages between two racks, and their bytes; session.ts, one connection at
                     either end, with its proofs and its bounds; and switch.ts and uplink.ts, the
                     two devices
  bench.ts           entry point of racku/bench: one device in a rack of its own, with stubs
  std/               entry point of racku/std and the standard devices
    http.ts          the http/v2 connector and httpHandler
    http-panel.ts    the standard HTTP panel device
    commands.ts      the commands/v1 connector and commands(), through which devices offer calls
    listening.ts     what the panel and the switch share: certificates that load without a restart,
                     and warnings of which the log gets one of a kind in a while
test/                bun:test tests, named *.test.ts
  fixtures/          test devices, connectors, and helpers, such as browser.ts, which drives
                     headless Chrome for the page's tests; no tests
    chassis/         the devices, their helpers, the test host, and the test bridge of the chassis
                     tests, which no test scans; those that abort, or write to a child's channel,
                     refuse to in the test runner's own process
    racks/           the connected racks of the tests, their devices, a peer that speaks the
                     protocol on its own, and a proxy that breaks and slows connections
examples/shop-api/   the example app
examples/net-tool/   a TCP and UDP tool: its rack, devices, and connector, which the suite checks
  app/               the window, Vue 3 and Quasar with its own package.json, src-tauri/, the
                     Tauri shell, and scripts/, which builds the sidecar and smoke-tests an
                     installer; the root's type check and lint cover only scripts/
skills/racku/        the skill for agents that build apps on racku, which apps copy from
                     node_modules; it names documents by their path in an app, such as
                     node_modules/racku/docs/concepts.md, which bun run check:docs checks
scripts/             project scripts: check-decisions.ts, the decision gate; check-docs.ts, the
                     documentation gate; markdown.ts, the headings and anchors both read;
                     render-images.ts, which renders the README's image; and test-chassis.ts, the
                     parity run, which runs its set of suites again through the switch of
                     test/fixtures/forms.ts, with its list of the tests that it leaves out
.github/workflows/   check.yml, the CI jobs on Linux, macOS, and Windows, those of the chassis
                     passes included; net-tool.yml, which builds net-tool's installers on the
                     three and smoke-tests them
.github/ISSUE_TEMPLATE/  the issue forms: trial, bug, documentation, and feature
.agents/decisions/   decision records, stored flat as <YYMMDD>_<hhmmss>-<topic>.md
.agents/trials/      trial apps that agents build from the skill and the documentation alone;
                     its README.md says how to run a round, and its .gitignore what stays out
.scratch/            worktrees, copies, logs, and other scratch files of agents, which Git ignores
```

- `docs/` holds user documentation only, laid out as [A README that explains racku, and complete documentation that tests hold to the code](.agents/decisions/261119_055008-documentation.md#the-documentation) decides.
- The code layout for P0 is fixed by [P0 scope, repository layout, and toolchain on Bun 1.4.4](.agents/decisions/261115_232410-p0-scope-and-toolchain-bun-1-4-4.md); `test/fixtures/` by [P0 standard connectors, rack handle shapes, and test fixtures](.agents/decisions/261115_222025-p0-api-details.md#test-fixtures).
- Device files, including `src/std/memkv.ts`, `src/std/sqlite.ts`, and `src/std/http-panel.ts`, import the framework as `racku` and `racku/std`, never by relative path, so firmware keeps it external.

## Maintaining this file

- `CLAUDE.md` is a symlink to `AGENTS.md`; edit only `AGENTS.md`.
- Keep this file to rules and navigation; rationale lives in decisions, and this file only links to them.
- When a rule tied to a decision changes, write or update the decision first, then change this file.
- When the architecture, process, or directory layout changes, update this file in the same change.
