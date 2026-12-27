# Decision: A device that hosts agents is replaced by a cold swap, and those who follow a run see one run across it

Status: accepted

## Background

- An agent host runs an agent's runs in the background of a device, by [The connector](261128_071210-ai-agent-loop.md#the-connector). When the device is replaced, `host.stop()`, for `deactivate`, lets each run reach its next safe point, interrupts those that haven't after `stopTimeout`, 10 s by default, and marks all of them `held`. The next instance goes on with them.
- **Everyone else is turned away meanwhile.** From the moment `stop()` begins, the host refuses `start`, `resume`, and `wait` with `AI_AGENT`, reason `stopped`. In a hot swap, the rack holds a device's calls only once its `deactivate` is over, by [The swap sequence](261112_035943-hot-swap.md#the-swap-sequence). So while one model call goes on, all others who ask the agent get an error, for up to `stopTimeout`. A [cold swap](261116_233956-cold-swaps-and-restarts.md#cold-swaps) holds the calls before `deactivate`. But neither the guide's assistant declares it, nor does the documentation say that a device that hosts agents needs it.
- **Those who follow a run hear that it's over, though it goes on:**
  - Every open `wait` fails as `stop()` begins, also when its run ends in the old instance a moment later. A caller that asks again at once is refused again at once, up to 110,110 times in 1.7 s.
  - Subscribers get `pause`, with the reason `host stopped`, and `end`, with the status `paused`, as for a run that waits for a person. The documentation says that the run goes on, but not that they hear this.
  - The `seq` of the run's events, by which "a subscriber sees what it missed", starts again at 1 in the next instance.
- **A swap that fails late does work twice.** A new instance can fail after its host went on with the runs: in what else its `activate` does, or because another device of its group doesn't start. The old firmware then goes on from the snapshot that the new one started from, also when the store has newer states of the runs. So a tool's call that ran in the new instance runs again. After a cold swap, or a replacement of a group, nothing goes on with a run that a caller started in the new instance.
- **In these cases the code departs from the agent loop's decision, or loses what a caller asked:**
  - The next instance is to go on "with exactly the runs that carry `held`, never those paused for an approval or by `pause`". But every run that pauses while the host stops gets `held`. So the next instance goes on with a run that its caller had paused, and starts one that waits for an approval, only to pause it again.
  - A `cancel` that comes while a run writes its last state fails that write, and the run ends with the error `Symbol(cancel)`. The interrupt after `stopTimeout` does the same.
  - `cancel` of a paused run does nothing, and says nothing.
  - `maxRuns` is to bound the runs that haven't ended. It doesn't count those that wait for an approval.
  - Two `start`s with one id begin two runs, when the store takes its time to say that it has none. A `start` whose store answers only once the device has given its snapshot begins a run that no instance goes on with, and answers `running`.
  - New input for a cancelled run whose call waited for an approval fails with `AI_INVALID`. By [Pausing, approvals, and resuming](261128_071210-ai-agent-loop.md#pausing-approvals-and-resuming), such a call is settled, and the input added.
  - After a crash, `list()` lacks the paused runs that the store holds. The ended ones stay in the store for good, since the host never counts them.
  - A run whose state holds more than a new version's `maxStateBytes` fails, but its state stays `running`. So nothing can end it, and each next instance goes on with it, to fail again.
  - A run's writes to its store don't wait for each other. When one takes longer than the next, such as than that of a `cancel`, the store keeps the older state, and a crash brings the cancelled run back.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since replacing a device mustn't turn away work that its next instance can do, or do work twice; and the project's direction, by which an agent replaces one device while the others keep serving.

### Evidence

Probes on 2026-12-26, on the Linux workstation with Bun 1.5.0. `main` is commit `fa163f3`. The prototype is this draft's, on top of that of [the events decision](261226_001038-events-across-swaps.md).

`host/run.ts` replaces a device that hosts agents 0.3 s after a run began whose answer takes 2 s. Every 150 ms meanwhile, four callers come: one calls `start`; one `start` and `wait`; one the same, and `wait` again after `stopped`; and the fourth calls a handler of the agent's own device, which does `start` and `wait`.

| | `main`, hot | `main`, cold | Prototype, hot | Prototype, cold |
|---|---|---|---|---|
| **`stopTimeout` 10 s:** the swap took | 1.7 s | 1.7 s | 1.8 s | 1.7 s |
| Callers that got `stopped` | 44 of 48 | 0 of 48 | 44 of 48 | 0 of 48 |
| Times that the slow run's caller had to ask again | 88,266; 110,110 in another run | 1 | 0 | 0 |
| Runs whose events' `seq` had a gap, or started again | 0 of 5 | 11 of 49 | 0 of 5 | 0 of 49 |
| **`stopTimeout` 0.5 s:** the swap took | 0.6 s | 0.6 s | 0.7 s | 0.6 s |
| Callers that got `stopped` | 12 of 16 | 0 of 16 | 12 of 20 | 0 of 16 |
| Times that the slow run's caller had to ask again | 27,278 | 1 | 2 | 1 |
| Runs whose events' `seq` had a gap, or started again | 1 of 5 | 4 of 17 | 0 of 9 | 0 of 17 |
| What the slow run's subscriber got, beside `model` events | `start`, `pause`, `end`, `message`, `end` | the same | `start`, `start`, `message`, `end` | the same |

- **Draft 1,** in which a hot device's host took calls until its snapshot, beside `main`, and `main` with nothing but `swap: "cold"` added. The first review measured it:

  | Calls that failed | `main`, hot | Draft 1, hot | `main`, cold |
  |---|---|---|---|
  | `start` alone | 91 of 105, `stopped` | 29 of 106, `RACK_OVERLOADED` | 29 of 106, `RACK_OVERLOADED` |
  | `start` then `wait`, from a device above | 36 of 43 | 37 of 43 | 0 of 43 |
  | The guide's assistant, whose HTTP handler calls both | 19 of 23 | 19 of 23 | 0 of 23 |

  In the cold swap, `list` took 0.8 s, where it took 1 ms in the hot one.
- **Draft 2,** whose host asked its store about the id of each `start`, refused those for which the store answered only after `stop()` had begun. The second review measured that with `p43`, in six cold swaps with a caller each 20 ms and a store that takes 200 ms to answer: draft 2 refused 46 of 106, and `main` with `swap: "cold"` none of 106. This draft's prototype refused none of 242.
- **Asking again at once, inside the device:** on draft 2, a tool that waited for a held run of its own host took all of a `stopTimeout` of 1 s, and its own run was interrupted; and a handler that repeated its `wait` kept the instance from giving its snapshot, so that the run was gone, in `p1-nested` and `p11`. On this draft's prototype, the three stops of `p1-nested` took 11, 511, and 200 ms, and in `p11` the swap took 3.2 s, of which 3 s were the probe's `drainTimeout`, and the run went on.
- **A swap that fails after `host.start()`:**
  - `p3b`, whose new instance fails in its `activate`: a tool's call ran twice on draft 2, with a store too. On this draft's prototype, with a store, it ran once.
  - `p36b`, a replacement of a group whose other device doesn't start, while callers start runs: 13 of 19 runs were gone on draft 2. On this draft's prototype none of 19 was with a store, and 13 of 20 were without one.
  - `p36c`, one such replacement while a run calls a tool in each of eight turns, with a store: the tool ran eight times, twice in the new instance and six times in the old firmware.
- **What it takes to read the store,** `many/run.ts`, with ended runs of 2,000 characters each:

  | | 1,000 on `sqlite` | 10,000 on `sqlite` | 10,000 on `memkv` |
  |---|---|---|---|
  | `host.start()` after a restart, `main` | 88 ms | 658 ms | 414 ms |
  | The same, the prototype | 68 ms | 577 ms | 378 ms |
  | `host.start()` in a cold swap, `main`, which doesn't read the store | 0 ms | 0 ms | 0 ms |
  | The same, the prototype | 52 ms | 374 to 405 ms | 262 to 283 ms |

- **A slow store,** which the third review measured on this draft's prototype, on a disk on which each write of `sqlite` takes about 125 ms:
  - `burst/run.ts`, 64 runs under way as their device is replaced: in three of six swaps the stop took 15.0 s, with 13 to 33 last states unwritten. In the other three, all were written.
  - `burst/first-store.ts`, a version that gets its first store, with ended runs in its snapshot: with 64, the swap took 8.9 s. With 400, its `activate` timed out after 30 s.
  - `burst/hang.ts`, a store that answers what it reads, and never takes one last state: the swap failed after 67 s, and the device was reset without its snapshot. On `main`, which doesn't wait for that write, the swap took 2.1 s.
- The rest follows from the code at `fa163f3`: `src/ai/agent/host.ts`, `src/ai/agent/loop.ts`, and `#swapSlot`, `#stopForReplacement`, and `#powerDown` of `src/rack.ts`. Tests on the prototype hold each case.

## Decision

### Cold swaps

- **A device that hosts agents declares `swap: "cold"`.** The guide's assistant does, and the reference, the guide, and the skill say that such a device needs it. So the rack holds the device's calls before its `deactivate`, and the next instance answers them.
- **It offers nothing else.** All that it offers waits during a cold swap, for as long as the longest answer under way: `get` and `list`, its other ports, and a listener of its own, which closes. A device above it takes the requests of people, as the guide's new device `ask` does over HTTP.

### A stopped host

- **From `stop()` until the next `start()`, a host begins no run.** It refuses each call that it can't answer with `stopped`: `start` and `resume`, `cancel` of a run that is paused or held, and `wait` and `pause` of one that it holds. `pause` and `cancel` answered before as though they had done something.
- **Such a call has done nothing, and its caller makes it again.** In a cold swap, the rack then holds it for the next instance. Those that a stopped host still gets there are the last ones before the hold, and those of its own device. The guide's `ask` makes such a call again, in a few lines.
- **A caller inside the device can't reach the next instance,** such as a tool, an event's handler, or a handler that the device took before the hold. The guide and the reference say so.
- **The host refuses a call after 100 ms,** not at once, so that one which asks again at once leaves the thread the time to stop.
- In a hot swap, all callers are refused in this way until the next instance has the calls.

### What `stop()` does with a run

- It lets the model call, or the tools' calls, under way end, for up to `stopTimeout`, and interrupts those that take longer. A run that only writes its last state isn't interrupted.
- After that, each run has ended, is paused, or is held:
  - **Ended:** it's done, has failed, or was cancelled meanwhile.
  - **Paused:** its caller paused it, before the stop or during it, or all its calls that are left wait for an approval. No instance goes on with it by itself.
  - **Held:** all others. The state is `paused`, with the reason `host stopped` and `held: true`. A run that has another call left beside one that waits for an approval, such as an approved call that hasn't run, is held, and the next instance runs that call first.
- Then `stop()` waits up to 5 s for the runs' last states to be written, however long `stopTimeout` is.

### What `start()` does

- **It brings the host and its store to the same runs, each in its newest state.** It reads the whole store, with a snapshot too. It takes the runs that it doesn't know and the states that are newer than its own, and it writes the runs that the store lacks or has in an older state. From then on, the host asks its store nothing, and only writes to it.
- **`revision`** in the state tells which of two states of a run is the newer one. It goes up by 1 at each safe point, and a run is under way in one instance at a time.
- **Then it goes on with the runs that are held, and with those whose state is `running`,** which a crash ended: in the next instance, or in the old firmware when a swap fails. One that a `stop()` is still holding goes on once it's held.
- **So with a store, a swap that fails late costs no run, and repeats no tool's call that had ended.** The old firmware has what the runs did in the new instance, up to their last safe points, and the runs that began there. Only a run that ended there, and that gave way there beyond `maxEnded`, goes on again.
- **Without a store,** the old firmware goes on from its own snapshot: what the runs did in the new instance is done again, what callers asked for there, such as a `cancel`, is undone, and the runs that began there are gone. The reference says so, and that `host.start()` comes last in `activate`.

### `wait`, `pause`, and `cancel`

- **`wait` answers when its run ends, or pauses,** also while the host stops. As the host holds the run, `wait` fails with `stopped`.
- **`pause` and `cancel` take effect until the run's last state is written.** Then that state is written again. A run that pauses, or that its host holds, ends as cancelled when it's cancelled meanwhile, and one that its host holds is paused when its caller pauses it. One that is done, or has failed, stays so.
- **`cancel` ends a paused run too,** and answers once it has ended.

### Events

- **The subscribers of a held run get no `pause` and no `end` for it,** since for them it's still under way. When it goes on, they get another `start`, whose `step` counts the model calls before it. By [the events decision](261226_001038-events-across-swaps.md#which-events-go-out), they get what the new instance emits from its `activate` on.
- **What an interrupted model call had sent comes again,** as the next instance asks the model again. So a reader of `model` events discards those since the last `message` at a `start`, as it does at a `retry`.
- **`seq` goes on across a swap:** the snapshot carries, beside the states, how many events each run has sent. Without a snapshot, as after a crash or a restart, it begins at 1 again. After a swap that failed once the new instance's host had started, it goes on from the old firmware's own snapshot. For readers that had heard the new instance, as in a group that is taken back, it goes back; for the others, it is the next number, although they lack what the new instance sent. The `step` of a `start` then shows how far the run is.
- **A run that ended, or paused, in an instance that crashed or was taken back may send no `end`, or no `pause`:** the next one finds it so in the store, and tells nobody. Whoever follows a run that has gone quiet asks `get`, `wait`, or `list`.
- **`pause` and `end` come once the host has the run's last state.** So whoever hears them can resume the run, or cancel it, at once.
- The agent's own hooks and `run.events()`, inside the device, get the `pause` and the `end` of a held run, as before.

### What a host holds

- **`maxRuns` counts every run that hasn't ended,** those that are paused or wait for an approval included. Their `resume` needs no further place, and `cancel` ends them.
- **`start` takes its id at once,** so a second `start` with it fails with `exists`.
- **`maxEnded` counts every run that has ended,** those of the store included, in the order in which they ended, or in which a store lists them to a host without a snapshot. Beyond it the first ones go, from the store as well.
- **A stored state that doesn't fit the schema stays as it is,** and no new run takes its id. When the host has the run itself, from its snapshot, its own state replaces the stored one.
- **A run's writes to the store go one after another,** and so does its removal from there. A new run with the id of one that gave way is written after that removal.

### The loop

- Nothing aborts the write of the last state, and `maxStateBytes` doesn't bound it: a run that fails for that limit has ended.
- `pause` is told after that write, right before `end`.
- New input for a run that was cancelled, or that failed, settles a call that waited for an approval as one that didn't run.

### Failure modes and bounds

- **A stop takes at most `stopTimeout` and 5 s,** and 0.1 s more when a hook of the agent's own outlasts these. When `deactivate` outlasts the rack's `hookTimeout`, 30 s by default, the rack ends the instance without a snapshot, as with any device. So `stopTimeout` stays more than 5 s below it.
- **A last state that isn't written by then,** or that the store refuses: the host logs it. The run goes on from the snapshot, which has that state, whatever `maxEnded` and `maxSnapshotBytes` are, and the next `start()` writes it. Only a run that gave way before the stop, beyond `maxEnded`, isn't in the snapshot: when the store refused its last state and then its removal, too, as in an outage, the next instance goes on with it from the older state. As a stop gives up on the store, those who wait for these runs, and their readers, hear what became of them, which the next instance won't tell. A `cancel` or a `pause` that comes later is refused with `stopped`, not lost.
- **The calls that wait** keep their timeouts, `callTimeout`, 30 s, unless they set their own, and at most `queueLimit` wait. They reach the next instance together: beyond `maxRuns`, `start` fails with `RACK_OVERLOADED`, as ever.
- **A store that can't be read** fails the start of a host without a snapshot, which would lose its runs. One with a snapshot goes on with that, logs it, and writes over a newer state that the store may have. When the store never answers, the rack's `hookTimeout` ends the start, as with any device that waits for another in `activate`.
- **A store with many states** makes each start longer, and a swap with it: to read 1,000 states of 2,000 characters takes 30 to 70 ms, by [Evidence](#evidence). `maxRuns` and `maxEnded` bound it.
- **A store that writes slowly** makes a start longer, too: `start()` waits until the states that the store lacks, or has in an older version, are written. That is so in a version that gets its first store, and after a stop that gave up. By [Evidence](#evidence), 64 of them took 8.9 s on a slow disk, and 400 more than `hookTimeout`. When the store takes no write at all, the new instance and then the old firmware time out in `activate`, and the device resets without its snapshot.
- **A next instance that doesn't start:** the rack starts the old firmware again from the same snapshot, and the runs go on there, by [What `start()` does](#what-start-does). A run that ended in the failed instance, and that gave way there beyond `maxEnded`, goes on again from the old snapshot.
- **Without a snapshot,** as when the rack stops, at an unplug, a restart, or a crash, the runs go on only from a store, as before, each from the last state that it took. When a stop gave up on the store, or the store refused a last state, that can be a run that had ended, or was cancelled, whose followers have heard so. The same goes for what a run did in a new instance that is taken back. A run is lost when the crash comes before its first state is written. Those who follow a run that is gone hear no `end`, and their `wait` then fails with `unknown_run`.
- **A store belongs to one host,** as before. A version that uses another store leaves the old one as it is, and a run that was held there goes on when a host uses that store again.
- **A tool that waits for another run of the same host** gets `stopped` when that run is held, and its model an error result. A tool that runs another agent with `agent.run()` doesn't.
- **A next version with a smaller `maxRuns`** goes on with all the runs that it gets, and takes new ones once it has room.

### What an operator sees

- `history()` has the swap with `mode: "cold"`.
- The host logs what it interrupts, what isn't written, and what it leaves out: once for all the runs that one thing befell, with how many they are and the first ten ids. For a held run whose last state its store refused, it logs the error.
- The guide's assistant gives the host `ctx.log.warn` as its `log`, so that these come into the rack's log. The default, `console.warn`, writes only to the output of the process.

### Tests

- In a rack:
  - the guide's app, whose assistant is replaced in the middle of an answer while others ask it: all get their answers, every run ends as `done`, and the swap was a cold one;
  - swaps, hot and cold, that fail before the new instance went on with a run and after it, and a crash, with a store: the run ends, its tool ran once, and what its subscriber got.
- On hosts alone, with a scripted model and a store that takes its time, refuses, or never answers:
  - a stop with a run that ends in it, one that is held, one that its caller paused, one that waits for an approval, one with an approved call beside, and one that is interrupted: what `wait` answers, and what the readers of each get;
  - calls to a stopped host, during the stop and after it, and the 100 ms;
  - `cancel` and `pause` during the last write, and `cancel` of a paused run;
  - the bound of a stop whose store never answers, and what those who wait for its runs, and their readers, hear then;
  - `start()` while a stop still holds a run, and a stop while `start()` still reads the store;
  - a host with an old snapshot and a newer store, or none; one whose store lacks runs; one without a snapshot; and stores that can't be read, or that hold what doesn't fit;
  - the order of a run's writes, and of those of a new run with its id; two `start`s with one id; `maxRuns`, `maxEnded`, and `maxSnapshotBytes`; a caller that leaves its `wait`; and what the log says.
- Of the loop: `pause` after the last state, a cancel during its write, and new input after a cancel, or a failure, with a call that waited for an approval.
- 97 changes to the prototype's code, each of which breaks one rule, make the tests fail.

### What only restores the agent loop's decision

These rules fix defects against [that decision](261128_071210-ai-agent-loop.md), which stands there: a run that its caller paused, or that waits for an approval, isn't held; a cancel, or the host's interrupt, doesn't fail the write of the last state; `maxRuns` counts the runs that wait for an approval; an id has one run; and a cancelled run takes new input.

### What this comes first over

- [The connector](261128_071210-ai-agent-loop.md#the-connector) of the agent loop:
  - that every run of a host that stops carries `held`, and that `stop()` fails every open `wait`;
  - that a host loads its store only without a snapshot, and then only the states that carry `held` or are `running`;
  - that the host emits each event of a run: it leaves out the `pause` and the `end` of a held one;
  - that `stopTimeout` need only stay below the rack's `hookTimeout`;
  - that a host keeps at most `maxEnded` ended runs: a stopped one keeps more, until the next `start()`;
  - that beyond `maxSnapshotBytes`, the largest states of ended runs stay out of the snapshot: those that the store lacks stay in it.
- [The state](261128_071210-ai-agent-loop.md#the-state) there: `AgentState` also has `revision`, a number, which a state from elsewhere may lack.
- [Limits](261128_071210-ai-agent-loop.md#limits) there: `maxStateBytes` doesn't bound the state with which a run stops.

## Alternatives

- **`swap: "cold"`, and the host as it is on `main`.** That turns nobody away either. But those who follow a run would still hear that it's over, `seq` would start again, and a swap that fails late would do work twice.
- **The host takes calls until its snapshot,** in a hot swap, which was draft 1: a `start` during the stop begins a run that is held at once. That spares those who only call `start`, but not those who also wait for the answer, as [Evidence](#evidence) shows: a handler in the old instance can't reach the next one, so 19 of 23 callers of the guide's assistant got an error, while the model worked for them all the same. It needs a third phase of the host, besides, with rules of its own.
- **The host reads its store only without a snapshot, and asks it about each unknown id,** as before, and as in draft 2. A swap then costs no reading. But a swap that fails late goes on from old states, and each `start` waits for the store, so a stop comes in between: draft 2 refused those `start`s, and the second review's patch had `stop()` wait for them. A host that knows its runs needs neither rule.
- **A counter for all of a host's writes, or the time, to tell the newer state.** Two instances would have to agree on it. The number of a run's own states needs no agreement.
- **The rack holds the calls of each device before its `deactivate`,** also in a hot swap. A device that answers until the switch would then stop answering for as long as its `deactivate` takes. `swap: "cold"` gives that to the devices that need it.
- **Let every run end before the stop.** A run of many steps takes minutes, and an approval can take days.
- **Let runs go on until `stopTimeout`,** and hold only those that haven't ended by then. More of them would end in the old instance, but each swap during a long run would take all of `stopTimeout`, while every call waits.
- **Interrupt every model call at once,** so that a swap takes no time. Each answer under way would be lost, paid for twice, and come twice to those who read it as it streams.
- **`pause` and `end` with `held: true` for the subscribers.** One that doesn't look at the field ends its answer in the middle. The next `start` tells the same to one that wants to know.
- **`wait` for a held run fails only as the stop ends,** as in draft 2, so that a caller which asks again at once isn't refused over and over. A tool that waits for another run of the same host then holds up its own run's stop for all of `stopTimeout`, and is interrupted. The 100 ms do the same without that.
- **The rack hands open calls over to the next instance,** so that `wait` never fails. That is a protocol for all devices, for one call of one library, which its caller can repeat.
- **A client in `racku/ai` that makes refused calls again.** It would spare the guide's `ask` ten lines. It can come when apps ask for it.
- **`seq` in the store,** so that it goes on after a crash too. Each event would cost a write, or the number would still be behind.

## Impact

- No release has `racku/ai`, so nothing that a release promised changes.
- Whoever asks an assistant that is being replaced gets an answer, later by up to the longest answer under way, or `stopTimeout`.
- The guide's app gains a device: `ask` takes HTTP above the assistant, which offers only `ai-agent/v1`.
- Approvals that nobody answers take places: with 64 of them, by default, `start` fails until one is answered or cancelled.
- A host with a store holds the states of its ended runs in memory after a restart too, up to `maxEnded`, and each swap reads the store.
- `resume` answers with the run's id, status, and steps, without the calls that waited and the reason for which it paused, which no longer hold.
- `docs/reference/ai.md`, `docs/reference/limits.md`, the guides to `racku/ai` and to updates, and the skill say what callers and subscribers get.

## Decision process

- **Start:** on 2026-12-25 the Agent prepared a trial round whose app `support` is a chat assistant that is to be replaced while it answers. A prototype of that app failed another chat's message with `stopped` while the assistant was replaced. On 2026-12-10 the user had asked that known defects be fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too").
- **Read:** [The agent loop](261128_071210-ai-agent-loop.md), [Hot swap and hot reload](261112_035943-hot-swap.md), [Hot swaps, cold swaps, and restarts](261116_233956-cold-swaps-and-restarts.md), `src/ai/agent/`, the swaps in `src/rack.ts`, `test/ai-agent.test.ts`, `test/ai-agent-host.test.ts`, `test/ai-guide.test.ts`, the guides to `racku/ai` and to updates, and the reference.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-25: in a hot swap, the host takes calls until its snapshot, and holds the runs that they begin. A run that is held has neither paused nor ended for its callers. A prototype of it passed the existing tests of the agent, 54.
- **Review, round 1,** on 2026-12-26, by a fresh agent (Claude Opus 5.6), which got the draft, its sources, and the prototype's worktree. It ran about 15 probes on `main` at `6dd6858`, on the prototype, and on a copy with trial fixes. Ten findings, the first four blocking:
  1. (blocking) The `start` with which a held run goes on reaches no subscriber, since the rack drops what an instance emits before its install. A reader of a stream that was interrupted showed nine words twice. → That is a defect of the rack for every device, not of the host: [the events decision](261226_001038-events-across-swaps.md) fixes it, and this one relies on it.
  2. (blocking) `wait` fails as its run is held, not right before the calls switch: of 43 callers that started a run and waited for it, 37 got `stopped`, one of them 27,118 times in a row. → In a cold swap, no call of a device above comes while the host stops. In draft 2, a `wait` for a run that is held already failed only as the stop ended.
  3. (blocking) `swap: "cold"` is missing from the alternatives, and does better. → It is the decision now, and draft 1's approach an alternative.
  4. (blocking) After a swap that fails, nobody goes on with a run that the stop was still holding. → It goes on once it's held, with a test.
  5. Statements that contradict their sources: that the documentation doesn't say that a run goes on; that the rack holds the calls only after `deactivate`, which is so in a hot swap only; `#swap` for `#swapSlot`; that every checkpoint that fails fails its run, though the last one doesn't; that `maxRuns` works during a stop as in an open host; and one `hookTimeout` for a checkpoint that has two hooks. → Corrected, or gone with draft 1's approach.
  6. The snapshot doesn't hold each run of which a caller has heard, such as one from an event's handler. → In draft 2, the host checked again that it wasn't stopped once its store had answered, and began no run then.
  7. `pause` and `cancel` are lost while a run writes its last state, and a `cancel` after the interrupt too; `pause` would wait for up to `stopTimeout`; and the draft doesn't say what `start` answers when the first checkpoint fails. → What the caller asks during that write holds, by [The loop](#the-loop), with tests. `pause` answers at once, as before. A `start` answers before the first checkpoint, as before, and a failure shows in the run.
  8. The rule by which a call goes on with a held run that it finds in the store serves only devices that break another rule, and begins runs beyond `maxRuns`. → Dropped.
  9. How an operator sees it is missing, and each held run logs a warning about a dropped event. → [What an operator sees](#what-an-operator-sees). The warning goes with the events decision.
  10. A run that writes its last state as `stopTimeout` passes ends with the error `Symbol(cancel)`. → Nothing aborts that write.
  - It doesn't go to Fable, the reviewer said: measurements can settle the choice, no security rule changes, and no release has `racku/ai`. The Agent agreed.
  - Not checked by the reviewer: `chassis`, macOS, Windows, an unplug, a crash during the stop, and the rack's own stop.
- **Measured and probed for draft 2:** `host/run.ts`, on `main` as [Evidence](#evidence) has it, and a new prototype in a worktree. The cases of the background that the review didn't name, two `start`s with one id, the paused runs in `maxRuns`, a `cancel` of a paused run, new input after a cancel, and the store after a crash, came up as the Agent wrote that prototype and its tests.
- **Draft 2,** by the Agent (Claude Opus 5.6), on 2026-12-26.
- **Review, round 2,** on 2026-12-26, by another fresh agent (Claude Opus 5.6), which got draft 2, its record, its sources, and the second prototype's worktree, not the Agent's view of them. It wrote some 25 probes, on hosts alone and in a rack, reran the Agent's, and broke rules of the prototype one at a time to see whether a test fails. It held that the cold swap is the right choice. Eleven findings, the first three blocking:
  1. (blocking) With a slow store, a cold swap still refuses `start`s of other devices, which `main` with `swap: "cold"` doesn't: those that came before the hold, and whose store answers after `stop()` began. → The host reads its store as it starts, and asks it nothing afterwards, by [What `start()` does](#what-start-does). So no `start` waits for the store. The review's own patch, by which `stop()` waits for such calls, is among the [alternatives](#alternatives).
  2. (blocking) The rule that a `wait` for a held run fails only as the stop ends does harm: a tool that waits for another run of its host holds up the stop, and is interrupted, and a handler inside the device that asks again starves the thread, so that the snapshot times out. → The rule is gone. A stopped host refuses each call after 100 ms, and the documentation says that only callers in other devices ask again.
  3. (blocking) A swap that fails after `host.start()` does work twice, with a store too, and loses runs that callers started meanwhile. → With a store it does neither, by `revision` and [What `start()` does](#what-start-does). Without one, the decision and the reference say it, and that `host.start()` comes last in `activate`.
  4. Some subscribers never hear an end, such as after a restart without a store. → Said here and in the reference.
  5. A statement of the background was false: a `start` whose store answers after the stop does go on in `main`'s next instance, unless it began after the snapshot. → Corrected.
  6. Inside the device, a `resume` or a `cancel` made as `pause` or `end` is told still fails, or is lost. → `pause` and `end` come once the host has the run's last state.
  7. The bound of a stop was incomplete: a hook that hangs outlasts the rack's `hookTimeout`, and each `pause` or `cancel` during the last write writes again. → A stop ends 5 s after its `stopTimeout` at the latest, and a last state is written at most three times: held, paused, and cancelled.
  8. A run that fails for a smaller `maxStateBytes` keeps the state `running`; and writes that finish out of order bring a cancelled run back after a crash. → The last state isn't weighed, and a run's writes go one after another.
  9. The guide's assistant answers HTTP itself, against the draft's own advice, so a request under way still fails at a swap; and two alternatives are missing. → The guide has the device `ask`. Both alternatives are in the draft.
  10. Six rules had no test that fails without them, and one test asserted less than the draft says. → Each has one.
  11. Small ones: the message of `RACK_OVERLOADED` speaks of runs that run; `cancel` of a paused run answers `running`; an interrupted call has a `tool_start` and no `tool_end`; the JSDoc of `log` is out of date; and `resume`'s answer lost two fields without a word. → Corrected, or said.
  - It doesn't go to Fable, the reviewer said: no security rule changes, nothing released breaks, and measurements settle the tradeoff. The Agent agreed.
  - Not checked by the reviewer: macOS, Windows, real vendors, the first review's table, a `host.start()` that isn't awaited, the whole suite, and the chassis pass.
- **Measured and probed for draft 3,** with a third prototype: the second review's probes, on hosts alone and in `sled` and `chassis` devices; `p36c` and `many/run.ts`, both new; `host/run.ts` in its four combinations; and the app `support` of the trial round that the start of this record names, whose 30 checks passed twice. On the prototype, the whole suite passed, 2,938 tests, and so did the chassis pass, 1,020. The Agent then broke 53 rules of its code one at a time. Those that went unnoticed at first have tests now.
- As the Agent measured the start with stores that hold states which don't fit, the host logged a line for each. It logs one for all now, by [What an operator sees](#what-an-operator-sees).
- **Draft 3,** by the Agent (Claude Opus 5.6), on 2026-12-26.
- **Review, round 3,** on 2026-12-26, by a third fresh agent (Claude Opus 5.6), which got draft 3, its record, its sources, and the third prototype's worktree, not the Agent's view of them. It reran the Agent's probes, wrote its own, on hosts alone and in a rack, and ran random operations, with swaps, crashes, and restarts: 320 worlds whose swaps succeed or fail early, and 150 of each kind of late failure, crash, and restart. It broke 36 further rules of the prototype. It held that the design is right, that the evidence reproduces, and that no finding needs a change to what the decision decides. Seven findings, the first blocking:
  1. (blocking) As a stop gives up on the store after 5 s, nobody hears of the runs that are still being written: their readers get no `end` or `pause`, and a `wait` fails 10 s later with `RACK_LINK_DOWN`, which the guide's `ask` doesn't repeat. With 64 runs on a slow disk, that befell two to four readers in three of six swaps. The decision's rules already say otherwise. → A defect of the prototype: a run now waits for its last write no longer than the stop does, and the failure modes say what comes of it. A test holds it.
  2. After a swap that failed late, `seq` doesn't always show that events are missing, and an `end` or a `pause` can be missing for good. → [Events](#events) and the reference said otherwise, and are corrected. The rack's test asserts what the reader gets.
  3. `start()` waits for the states that it writes, which the failure modes didn't say. → They do now, with what the review measured. It suggested to wait for them for at most 5 s, too, which would change what this decides, and which it didn't ask for. The Agent left it to a decision of its own, should an app run into it.
  4. Two sentences on swaps that fail late lacked their exceptions: a run that gave way beyond `maxEnded`, and what callers asked for without a store. → Added, in the reference too.
  5. A new run with the id of one that has just given way wasn't written after that one's removal, so that a slow removal took the new run from the store. → A defect of the prototype, fixed, with a test.
  6. Of its 36 changes to the code, each of which breaks a rule, 12 went unnoticed. It held that two of these don't matter. → Each of the other ten fails a test now.
  7. Small ones: an unfit stored state does give way to the state of a run that the host has, and `docs/reference/limits.md` lacked the 5 s and the 100 ms. → Corrected.
  - It doesn't go to Fable, the reviewer said: no security rule changes, no release has `racku/ai`, and measurements settle the tradeoff. The Agent agreed.
  - Not checked by the reviewer: macOS, Windows, real vendors, the whole suite, the chassis pass, the numbers of drafts 1 and 2, a `host.start()` that isn't awaited, a store device that crashes in the middle of a stop, a hot swap that fails while both instances run, and the events decision, beyond what this one uses.
  - The app `support` passed 29 of its 30 checks in this review. The other one, of what other chats send while the assistant changes, failed on the slow disk, where an answer waited for longer than the app's own 30 s. With a database in memory, it passed 5 of 5 times.
- **After round 3,** on 2026-12-26, the Agent fixed the two defects in the prototype, and ran the review's probes of them again, the second one in `sled` and `chassis` devices:
  - `late-write`, with a store that takes 7 or 8 s for a last state: the readers heard the `end` and the `pause`.
  - `hold-hang`, with one that takes 20 s: the caller got its answer, after 28 s. The next instance's `start()` took 20 s of them, for the same state.
  - `same-id`: the store had the new run, and so did the next host after a crash.
  - It broke the code in 96 ways, the review's 36 among them. 92 fail at least one test. Of the others, two are those that the review held not to matter, and two change only how long the host remembers a removal.
- **Check of the corrections,** on 2026-12-26, by the reviewer of round 3, not counted as a round. It repeated its probes, with 64 runs and a store that takes 125 ms for each write, broke its ten rules again, each of which a test now notices, and ran random swaps whose stops give up on the store after 10 ms. It held findings 2 to 7 resolved, and the first one, too, but for a defect:
  - A run that ends as the stop gives up can give way at once, beyond `maxEnded`. The snapshot lacks it then, while the store still has an older state, so the next instance went on with a run that had been cancelled: in 22 of 40 random worlds with `maxEnded: 2`, and never with the defaults. → Fixed: a stopped host lets no run give way. The Agent found the same in two more places: runs that give way as the stop comes, and a snapshot beyond `maxSnapshotBytes`, which leaves out ended runs. It leaves out none now whose last state the store lacks. A test holds the three. In 240 random worlds with 28,000 runs, 160 of them with a `maxEnded` from 0 to 3 and 80 with 64, nothing went wrong then.
  - The host kept a promise for each write of a run that had ended. → Fixed.
  - The failure modes didn't say what becomes of a state that isn't written when no snapshot follows. → They do now, and so does the reference.
  - In three sentences of this decision, in a comment of a test, and in this record, a fact was missing or wrong. → Corrected.
- **The reviewer's word on these changes,** on 2026-12-26. It read them, with probes of its own, such as 40 random worlds with `maxSnapshotBytes: 1` and 4,527 runs, in which nothing went wrong. Without the rule on the snapshot, 9 of 20 go wrong. It has no objection to the design or to the code. It found four facts that were missing or wrong, and said that none of them changes what the decision decides:
  - A run that gave way before the stop isn't in the snapshot. When the store had refused its last state and then its removal, too, as in an outage in which 64 more runs end, the next instance goes on with it. → The failure modes and the reference say so.
  - [What this comes first over](#what-this-comes-first-over) lacked two departures from the agent loop's decision, on what a stopped host keeps, and on what stays out of a snapshot. → Added.
  - This record gave all of the 240 worlds the same `maxEnded`. → Corrected.
  - It didn't say whether the suites ran again after the corrections. → They did, on the Agent's commits for `main`, with [the events decision](261226_001038-events-across-swaps.md) and two smaller fixes: 3,050 tests passed, and 1,108 in each chassis pass, and none failed.
  - It named one more case, which it doesn't ask to change: a host with a snapshot that can't read its store doesn't know what the store lacks. When it is replaced before it could, a snapshot beyond `maxSnapshotBytes` can leave out such a run, which then goes on from the store's older state. To keep all ended runs in such a snapshot would cost its bound.
- **Broken again:** the Agent changed the final prototype in 101 ways, those of the review and of the check among them. 97 make the tests fail. The other four are the ones above.
- **Open questions:** there was none.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-26, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). What changed after round 3 is the prototype's code, its tests, and facts in the text. None of it changes what the decision decides, as the reviewer of that round holds.
- **What wasn't checked:** macOS and Windows; real vendors; on the final prototype, the numbers that the record gives for drafts 1 and 2; a host whose `start()` its device doesn't wait for; a store in another device that crashes in the middle of a stop; and a hot swap that fails while two instances of a host run side by side, which a device with `swap: "cold"` doesn't have.

## Implementation

- Built on 2026-12-26, on [the events decision](261226_001038-events-across-swaps.md).
- `src/ai/agent/host.ts`:
  - `sync()` brings the host and its store to the same runs, `PART` states at a time. `revision` in `AgentState` of `src/ai/agent/form.ts` tells the newer of two states of a run.
  - `stop()` holds the runs, interrupts those that outlast `stopTimeout`, and waits `LAST_WRITES`, 5 s, for the last states. `Entry.leave` has a run wait for its writes no more. `Entry.behind` marks a run of which the store lacks the last state, which `snapshot()` leaves out at no size. `giveWay()` does nothing in a stopped host. `refuse()` fails a call after `REFUSAL`, 100 ms.
  - `follow()` keeps a run's `pause` and `end` until the host has its last state, and sends neither for a held one. `Entry.writes` has a run's writes go one after another, and `leaving` puts those of a new run behind the removal of the one that had its id.
- `src/ai/agent/loop.ts`: `hold()` and `interrupt()` for the host, `ending()` and `writeEnding()` for the last state, and `pausing`.
- The fixtures `ai-agent-broken`, `ai-agent-late`, `ai-agent-cold`, and `ai-agent-reader` of `test/fixtures/devices/`, for the swaps that fail and a subscriber.
- `host/run.ts` again, on this decision built upon the events decision's: each number of the table in [Evidence](#evidence) for the prototype came out the same, but for a few ms.
- The app `support` of the trial round, whose 30 checks passed on it.
