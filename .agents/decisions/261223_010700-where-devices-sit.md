# Decision: At the end of its start, of each operation, and of each fallback, the rack moves its devices to where what they run fits

Status: accepted

## Background

- [Applying a changed plan](261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan) moves a running rack to a new layout in steps, plugs, replacements, rewires, and unplugs, and says: "Each step leaves a valid rack. If a step fails, the rack keeps running with the steps that succeeded, and `reload()` reports the failure." [Changed plans and edited manifests](../../docs/guides/updates.md#changed-plans-and-edited-manifests) says so to users.
- A valid rack keeps the [gravity rule](261112_035942-rack-architecture.md#gravity-rule), hard constraint 6 of `AGENTS.md`: a device depends only on devices in lower slots, so a provider runs before its consumers start, and after they stop. Its devices also overlap in no slot, and fit its size.
- The slots that a change gives are worked out for its new firmware, and every device that stays gets its own at the first step, in `#beginChange` of `src/rack.ts`. What runs afterward can be something else:
  - A device whose replacement fails runs its old firmware, with its old needs, at the new slot.
  - A device that the change leaves out stays when another one still uses it, or when its thread is stuck. The new layout has no slot for it. `#placeKept`, which came with `b87b553` on 2026-12-17, finds one in some of these cases. Its fixer left the others, since no accepted decision says where such a device goes.
  - A device that falls back, or is rolled back, runs firmware with other needs or ports than those of the plan. So does a group that goes back, after a crash on probation or because its cold replacement failed; it starts in the order of the new slots, and a fallback wires it by the new plan.
- A device that a change leaves out also stops serving at the first step: no instance that starts during the change, as after a cold swap, a reset, or a fallback, gets a link to it, and it doesn't come back from a crash of its own.
- The new slots are checked against the old heights, so a change in which a device becomes shorter, and one above it moves down, is refused each time.

### Evidence

`probe.ts`, `planfile.ts`, and `more.ts`, scripts of the Agent's, ran each case on 2026-12-23 with Bun 1.4.4 on the Linux workstation, at `b2507df`, and with a prototype of this decision. `U1 d, U2 x` gives slots and devices, and `x` needs `d` unless a case says otherwise. In a scanned rack, a new `priority` of 10 puts `x` lowest. "Alone" is a reload of the hot-plug devices alone, as `rack start` runs one when their files change.

| Case | At `b2507df` | With this decision |
|---|---|---|
| **A step fails** | | |
| 1. `x`'s new file needs nothing, and its replacement fails | `U1 x, U2 d`. `stop()` powers `d` off first, and `x`'s `powerOff` gets `RACK_LINK_DOWN` from it | `U1 d, U2 x`, and `x` powers off before `d` |
| 2. A host's new file has no every need, and its replacement fails | The host sits below its hot-plug devices and reaches none, also after another one comes | It stays above them, and reaches the new one too |
| 3. As 1, where `d` leaves the plan and needs `b` | `U1 x, U2 b, U2 d`: two devices in one slot | `U1 b, U2 d, U3 x` |
| 4. As 3, beside hot-plug devices | Each later reload alone fails: `aux at U6 overlaps store at U6-U6` | They come and go as they should |
| 5. `j`, whose thread is stuck in native code, leaves the manifest | `U1 j, U1 x` | `U1 x, U2 j` |
| 6. In a rack placed by hand, the manifest swaps `x` and `d`, and `x`'s replacement fails | `U1 x, U2 d` | `U2 d, U3 x` |
| 7. A hot-plug device's new file provides another connector, and its replacement fails | It sits above the host, which no longer reaches it | It stays below the host, which reaches it |
| 8. A new fixed device fails to plug in a rack of 4U that has a slot for it alone, and then a hot-plug device comes | It is left out: "the rack has no room for it: it would end at U5 of 4" | It is plugged, in the free slot |
| 9. `d`'s new file no longer needs `p`, and `p`'s new file needs `d`; `d`'s replacement fails | `U1 d, U2 p`, and each needs the other | The same, with a warning that names the cycle |
| 10. As 9, beside a host one of whose hot-plug devices needs `d` | Each later reload alone reports a failed rewire of `d`: "U4 is not below U1" | None does |
| 11. In a rack of 3U, `x`'s replacement fails, so that the two devices that the manifest leaves out stay, beside two new ones | `U1 e, U1 x, U2 d, U2 m, U3 n` | Five slots, with a warning that they end at U5 of 3U |
| 12. As 11, beside hot-plug devices, in a rack of 6U | Each later reload alone fails: `x at U1 overlaps e at U1-U1` | They change, come, and go, in the slots up to where the devices end |
| 13. A manifest of a smaller size, where a device that it leaves out stays | `U1 d, U1 x, U2 z` | `U1 d, U2 x, U3 z`, with a warning |
| **The change leaves `d` out** | | |
| 14. `x` swaps cold and calls `d` as it powers on, and its new version fails | `x`'s old firmware can't start again either, so `x` stays `faulted` | `x` runs its old firmware, above `d` |
| 15. As 14, but `x` swaps hot, and its old instance crashes while the change still runs | `x` is `faulted` after four crashes. When its `powerOn` calls nothing, it runs, but its calls to `d` fail with `RACK_LINK_DOWN` from then on | `x` runs after one reset, and its calls reach `d` |
| 16. As 15, but `x`'s new version runs, and falls back while the change still runs | `x` is `faulted`, and `d` is unplugged | `x` runs its old firmware, and `d` stays |
| 17. `d` crashes while the change still runs, and then stays, since `x`'s replacement failed | `d` stays `resetting` | `d` runs after one reset |
| **Another version runs again** | | |
| 18. `x`'s new file needs nothing; it crashes on probation, and falls back | `U1 x, U2 d`, and `x`'s calls to `d` fail with `RACK_LINK_DOWN` | `U1 d, U2 x`, and they reach `d` |
| 19. As 18, where the change unplugged `d` | `x` runs without its provider, and nothing says so. In a scanned rack, each later reload alone reports a failed rewire of `x`: "no device below U1 provides it" | `x` runs without its provider, with a warning that names the need, and no reload alone reports anything |
| 20. As 18 in a rack placed by hand, where the manifest had moved `x.d` from `d1` to `d2` before, or puts `d2` in the place of `d1` in the same change | The calls fail with `RACK_LINK_DOWN` | They reach `d2` |
| 21. A hot-plug device is rolled back to a version that the host should reach | It sits above the host, which doesn't reach it | It moves below the host, which reaches it |
| 22. `x` and `y` share `b`; `x`'s new version has a copy, `x-b`, for an `own` need, and falls back | `x` calls its copy, and no longer the `b` that it shares with `y`, without a word. `x-b` shows no owner, and a host's every need reaches it | `x` calls `b`, and `x-b` stays `x`'s copy |
| 23. A contract change of `d` and `x` in a scanned rack renames `d`'s port too, and `x` crashes on probation | The group can't fall back, "`d.store`: not a `t.d/v1` port", and stays on the firmware that crashed | Both fall back |
| 24. In a contract change, the new `d` needs the new `x`, where the old `x` needs `d`, and `x` crashes on probation | The group can't fall back: "no device below U2 provides it" | It falls back, `d` first |
| 25. As 24, but the new `d` fails to start | The group starts its old firmware in the new order, so `x`, which calls `d` as it powers on, ends `faulted` | All run their old firmware |
| **The change or the plan file asks for another order** | | |
| 26. A device's new version is shorter, and the devices above it move down, scanned or placed by hand | Each reload fails: `b at U2 overlaps a at U1-U2` | It applies |
| 27. A host's new file has an every need for a connector that a fixed device provides, which the plan file has above the host, and the rack starts | The host never reaches it | It moves above it, and reaches it |
| 28. A rack placed by hand whose manifest swaps `x` and `d`, with no file changed | The reload succeeds with `U1 x, U2 d`, an order that the start refuses | `x`'s rewire fails with the `RACK_MANIFEST` of the start: `U2 d, U3 x` |
| 29. As 28, where the manifest also puts `d2`, which provides the same, below `x` | `x` keeps its wire to `d`, above it | `x` turns to `d2`, as at the start |
| 30. A manifest of a rack placed by hand leaves out `y`, and gives what `y` owns to `x`; `y` stays, since the replacement of `z`, which uses it, fails | Each swap and each restart then fails, `z`'s with a file that works included: "`y.b` owns `b`, but `x.b` is wired to it too" | They succeed, and the next `reload(manifest)` unplugs `y` |
| 31. Two devices that need each other leave, while a third uses one of them | The other one is unplugged from under it | Both stay |

A device that a manifest leaves out, and that stays, also loses the shared probation of the contract change that brought its firmware, at `b2507df` only: when one of that group crashes, the group can't fall back, "`x.d`: no device below U2 provides it", and the device resets with the firmware that crashed. With this decision, the group falls back.

**Random sequences.** `fuzz.ts`, a script of the Agent's to which the second round's reviewer added checks, changed a rack of six devices 5 to 12 times in each sequence, and up to three hot-plug devices with them in a scanned one: by reloads of an edited manifest, by files with other needs, `own` needs, every needs, ports, and heights, of which a third can't load or power on, by contract changes, swaps, restarts, rollbacks, plugs, and unplugs, and by crashes, a part of them while an operation ran. After each step, it asked every device what it reaches, and checked by the rules of [Where they go](#where-they-go) and [Wires](#wires) that no two devices share a slot, that each lies above what it needs unless a cycle holds it, that each list of an every need has what it should, that each need is served while a device gives its connector, and that no device that an `own` need uses serves another need. It checked neither which device serves a need nor what a restart reports, and it excused a need that a fallback had left without a provider. Then an operation that does nothing had to move nothing, and, after about half of the steps in a scanned rack, the last of three reloads of the hot-plug devices alone had to change nothing and to have no failed step of a fixed device. At the end, the script brought whole files twice, and compared the layout with the one of a fresh start.

| Of 1,040 sequences each | At `b2507df` | With this decision |
|---|---|---|
| Scanned: a rule broken on the way | 119 | 0 |
| Scanned: the second reload of whole files still fails | 569 | 0 |
| Placed by hand, without `own` needs: a rule broken on the way | 74 | 0 |
| Placed by hand, without `own` needs: the second reload of whole files still fails | 489 | 0 |
| Placed by hand, with `own` needs: a rule broken on the way | 86 | 0 |
| Placed by hand, with `own` needs: the second reload of whole files still fails | 487 | 0 |

In nine of the prototype's sequences, that second reload needed files without needs before it, for one of two reasons that [aren't covered](#not-covered): in four, a device that arrived needed the new contract of one that couldn't change without it; in five, a device was to share what another one's `own` need gave up only in the same edit.

## Decision

### When the devices move

- **At the end of the rack's start, of each operation, and of each fallback**, the rack works out where its devices sit from what they run, and moves those that sit elsewhere. The operations are `reload()`, `swap()`, `plug()`, `unplug()`, `restart()`, and `rollback()`, and the reloads of the hot-plug directories under `rack start`.
- A fallback can come while an operation runs, whose steps go by the slots that its change gave. So its move waits in the queue of the operations.
- Moving changes slot numbers only, as now: it restarts nothing, and calls to other devices go on. The every needs then reach what they should where the devices sit, also after each reset of a device.

### During a change

- **A device that the change leaves out serves the devices wired to it, resets, and falls back as any other, until it is unplugged.** An instance that starts meanwhile gets a link to it for each need that is wired to it.
- **Its unplug ends a reset or a fallback of it that still runs.** The instance that this was starting ends first, without another hook, and the unplug waits for its thread, as [Ending an instance](261117_185131-ending-instances.md#ending-an-instance) has it.
- **A device that stays keeps the devices that it uses**, directly or through others: the rack finds what stays before it unplugs the rest, as in case 31.
- **Each step is checked by the heights that the change gives**, and against the devices that its own device would overlap. An edited manifest of a rack placed by hand is refused before the first step only when it fits neither these heights nor those that run.
- **A conflict over an `own` need refuses only the step that causes it**, not the later ones, as in case 30. Until the device that stays goes, both use the one that it owned.

### Where they go

The rack works it out from each device's slot and height, the providers that its needs are wired to, and the devices that its every needs should reach.

- **Nothing moves** while each device lies above those providers and devices, in slots of its own within the rack's size.
- **Otherwise the devices keep the order that the change gave them**, except that each comes after those providers and devices. A device that the change left out comes right before the first device that needs it, or last when none does, at the move that ends that change. From then on, it keeps its place as any other.
- **Slots:** a scanned rack fills them from U1, as its plan does. In a rack placed by hand, each device keeps its slot, or takes the next free one above; when they would end past the rack's size so, they fill the slots from U1.
- **What an every need should reach:** in a scanned rack, each device that provides the connector, as [Every needs](261121_065823-hot-plug-directories.md#every-needs) has it; in a rack placed by hand, those of them that its manifest puts below the device, where a device that the manifest leaves out counts by the slot that it had.

### What no order holds

The rack runs these as they are, with a warning, until a change ends them. In a rack placed by hand, a device that a manifest left out goes with a later `reload(manifest)`, which `rack dev` runs at each change until the manifest applies whole, or with `unplug()`.

- **Devices that need each other**, directly or through others, as in case 9. The order drops one step of the cycle, an every need's before a need's, and keeps every other one. All serve, and at `stop()` one of them powers off after its provider; an every need whose step is dropped goes without that device.
- **More devices than the rack holds**, as in cases 11 to 13. They run past its size, and as long as they do, the hot-plug devices have the slots up to where they end. `plug()` refuses a slot past the size, as always.
- **A fallback whose provider is gone**, as in case 19. The need has no link, and its calls fail with `RACK_LINK_DOWN`.

### Wires

- **After a fallback, each need takes the first of these that provides its connector**, wherever it sits, since the devices move after: what a patch or the plan gives it; the wire that the device has; the one that it had when it last ran this firmware; and, for a need that isn't `own`, the only fixed device that provides the connector, apart from copies and from devices that a running change leaves out.
- **None of them breaks the rule of `own` needs.** An `own` need takes no device that another need uses, and no other need takes a device that an `own` need uses. A need that isn't `own` takes a copy of the device's own only when nothing else serves it.
- **A group falls back by the same wires**, to what its members then run, and each member starts after those that it needs, as in cases 23 and 24. A group whose cold replacement failed starts its old firmware in such an order too, as in case 25.
- **In a rack placed by hand, a need no longer keeps its wire when an edited manifest puts its provider above the device**, which it was below. It is wired as at the start, to its patch or to the only provider below, as in case 29. When neither serves, the step fails as in case 28, and the device keeps its wire, and moves above its provider.

### What the rack records

- The plan that a scanned rack holds is the one that runs: its devices in their order, with the slots of the change's plan when that runs whole, and from U1 without gaps otherwise.
- A copy keeps its owner while that runs firmware without the need, in the plan and in `status()`, and no every need reaches it.
- A reload of the hot-plug devices alone places them by the needs and ports that the fixed devices run, not by those of files that failed. It rewires no fixed device, since that plan holds the wires that they have: a need without a provider stays as it is.
- The plan file is written when it is now: under `rack dev`, once every step of the fixed devices has succeeded.

### Observation

- `the devices moved to where what runs fits`, a warning with `moved`, such as `["x: U1 -> U3"]`: each device that ends elsewhere than the change put it, and than it was before.
- Two warnings that come when they begin to hold, or change, not at each operation; one cycle always reads the same:
  - `no order of slots puts every device above what it needs: d → p → d`;
  - `the devices end at U5, past the rack's 3U`.
- `x fell back without a provider for x.d (demo.d/v1)`, a warning.

### Failure modes and bounds

- The move can't fail, and waits for nothing: it computes slots from what the main thread holds. For the 42 devices of a rack of the default size, in 2,000 random layouts, it took 0.04 ms in the median, and 0.9 ms at most.
- While a change runs, or a fallback waits for its move, `status()` can show two devices in one slot, or a device below what it needs, as now. An every need can miss any device that the change's slots put above it, until the change ends.
- As now, `status()` lists a device that the change leaves out, while calls from outside the rack to it fail with `RACK_NO_ROUTE`, until it stays. When it crashes again and again, it ends `faulted`, by the reset limit, as any other.
- An unplug waits at most as long as the device's instances take to end, which `hookTimeout` bounds; one that is starting ends at once.

### Not covered

- **A group's fallback while a device outside the group uses a port that the earlier firmware lacks.** It fails, and the group keeps the firmware that crashed, as now.
- **A device whose provider alone falls back to an earlier contract.** It goes on calling that port by the contract of its own firmware, as now.
- **A port that another device's new firmware takes from a device that the change leaves out.** That replacement goes ahead, since the device is to go. When it stays, its calls to the port fail with `RACK_NO_ROUTE`, or reach a port of another contract by the same name, until a change ends that, as now.
- **`rollback()` to firmware that doesn't fit the plan**, which [Active rollback](261117_005743-fallback-rollback-and-history.md#active-rollback) refuses. Putting the files back brings it.
- **A contract change with a device that the same change plugs.** Its group holds only devices that already run, so a new provider of the new contract doesn't count, as [the guide](../../docs/guides/updates.md#hot-swaps-cold-swaps-and-restarts) says. A new device that needs the new contract of one, and that another device of its group needs, holds the change back for good, as it does today.
- **In a rack placed by hand, a device that is to share what another one's `own` need gives up in the same edit.** It is refused while the other one still runs its old firmware, as now, and takes the next `reload()`, or none when the two wait for each other. A decision on contracts that move between devices is under way, and takes this up.
- **The configuration that a failed change leaves with a device**, and **a contract that moves from one device to another**. A decision of its own is under way for each.

### Tests

- `test/plan.test.ts` holds the function of [Where they go](#where-they-go): what stays, the order, a device left out with and without a user, a cycle with and without an every need and beside devices outside it, both ways to fill the slots, a layout past the size, and random layouts from fixed seeds, each checked by the rules, and moved by nothing afterward.
- `test/changes.test.ts` holds the cases of the fixed devices, with their slots, the calls between them, and the warnings, the order of the power-offs in cases 1 and 9, a second operation that moves nothing, and the unplug of a device that resets; `test/hotplug.test.ts` those of the hot-plug devices, with the every needs' lists, a host whose reset outlasts the change, and a reload alone after case 19; `test/safety.test.ts` those of the fallbacks, those of groups, copies, and `own` needs included; and `test/assembly.test.ts` the one of the plan file.
- `test/ending.test.ts` holds case 5, and `test/chassis.test.ts` the same with a stuck process of a `chassis` device. The switch of the chassis passes, `test/fixtures/forms.ts`, records each device's form by its spec's name or file, since a device can leave its slot.
- The documentation says it, with `@doc`: the "Failures" bullet of `docs/guides/updates.md#changed-plans-and-edited-manifests`, `docs/guides/updates.md#fallback`, `docs/guides/racks.md#the-plan-file`, the warnings in `docs/reference/reports.md#the-log`, and `docs/reference/limits.md`, `docs/concepts.md#the-gravity-rule`, and `docs/design.md#the-gravity-rule` on [What no order holds](#what-no-order-holds).

### What this comes first over

- Over the [gravity rule](261112_035942-rack-architecture.md#gravity-rule), hard constraint 6 of `AGENTS.md`, which rules out circular dependencies too, and over "Each step leaves a valid rack" of [Applying a changed plan](261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan): while a change runs, and for [What no order holds](#what-no-order-holds). Otherwise the rack is valid once the change ends. `AGENTS.md` names this exception beside the constraint.
- Over "it is binding: the rack runs the plan the file records" and "follow the file as written" of [Plan file](261116_233919-automatic-assembly.md#plan-file), for the order in case 27. Such a file passes `rack plan --check`, and each start moves the device, with the warning, until `rack plan --write` or `rack dev` writes the order.
- Over [Where hot-plug devices go](261121_065823-hot-plug-directories.md#where-hot-plug-devices-go), from a move that parts them from their host until the next reload that places them.
- Over "an `own` need must be wired to an instance that no other need is wired to" of [Shared and own needs](261116_233919-automatic-assembly.md#shared-and-own-needs), in a rack placed by hand: a device that the manifest left out, and that stays, shares what it owned with the device that the manifest gave it to, as in case 30 and as now, until a change ends that.

## Alternatives

- **Undo the whole change when a step fails.** The layout before it is valid. But the devices already replaced have handed over their state, and going back takes as many swaps, each of which can fail. The accepted rule is to keep the steps that succeeded.
- **Give a device its new slot only once its replacement succeeded.** It solves cases 1 and 6, but not a device that the change left out, a cycle, or a fallback, and a device that arrives needs the slot that another one still holds.
- **Refuse a step that would leave a cycle, or no room.** The rack would have to know, before a replacement, which of the later ones fail. An earlier draft of this decision tried it, with a second round of steps after the unplugs. It reached 135 KB and still left cases open, for states that serve and that a later change ends.
- **Plan again from what runs**, with the planner of the start. It would order the devices by priority, and so move more of them than needed; a rack placed by hand has no plan; and it refuses a cycle, which here runs already.
- **Move only after a change in which a step failed, and after a fallback**, as the first draft had it. A rollback, a swap, and a start can leave the same states, as in cases 21 and 27, and a condition adds a rule where the function already leaves alone what fits.
- **Refuse, at the start, a plan file that keeps a device below one that its every need should reach**, as one whose needs' order no longer fits. A rack that ran would refuse to start after an update of one device, for an order that the rack can put right.
- **Wire a fallback by the rules of a start**, from the providers below. The device often sits below its provider at that time, as in case 18, and those rules end at the first need without one, while a fallback has to run.
- **A repair for each case**, as `#placeKept` is for one. There are more cases than the table lists, and each repair has to keep what the others put right.
- **Leave it, and document it.** In cases 4, 10, 12, 19, 26, and 30, later operations fail or report a failure, each time; in cases 2, 7, 8, 14 to 18, 20, 21, 25, 27, and 31, a device is lost, or stays without another; in cases 23 and 24, a group stays on the firmware that crashed; and in case 22, a device calls another instance than the one that it shares, without a word. That is in the operation that the framework is for: a change that fails while the rack runs.

## Impact

- `src/plan.ts` gains the pure function of the layout. `src/rack.ts` loses `#placeKept`, and gains the move, the wires of a fallback, the heights of a change, and the models and the plan of what runs, and starts a group that goes back in the order of its wires. The prototype adds 575 lines to `src/` and removes 151, comments included.
- For users: a rack placed by hand refuses, in a reload, the order that its start refuses. Devices can move after an operation or a fallback, where their numbers show in `status()`, in the dashboard, and in the log. No API changes.
- It holds for both forms alike, since it reads slots, wires, and heights only.
- It comes in a minor version, as a fix.

## Decision process

- **Start**, 2026-12-17: the review and the verifier of the fixes after P3's review found layouts like cases 3 and 4, and judged that they need a decision. The user had asked that defects still unfixed be fixed too: "还有未修复的缺陷也需要修复" ("The defects that aren't fixed yet need fixing too").
- **An earlier draft**, 2026-12-17, by an agent of the Agent's workflow, `261217_110834-layouts-of-changes-adopted-in-part.md`, never committed to `chassis-form`. Its own first probes had most cases of the first draft's table, the cycles, the lack of room, and the fallback among them; its two rounds of review found others, such as the reset, and a third had begun. It answered each with rules of its own, and grew to 135 KB. The Agent set it aside on 2026-12-23, since most of those rules prevent states that this decision lets run with a warning, and wrote this one from its cases.
- **Read**, 2026-12-23, by the Agent, at `3136ddd`: `#beginChange`, `#finishChange`, `#placeKept`, `#wire`, `#everyOf`, `#fallBack`, `#reset`, and `#runningPlan` in `src/rack.ts`; `place()` and `cycleOf()` in `src/plan.ts`; and the decisions that [What this comes first over](#what-this-comes-first-over) names.
- **First prototype**, 2026-12-23, by the Agent, in a scratch worktree on `3136ddd`: it type-checked, and passed the 203 tests of `test/changes.test.ts`, `hotplug`, `safety`, `plan`, `swap`, `replace`, `every`, `rack`, and `reset`.
- **First draft**, 2026-12-23, by the Agent, on Opus 5.6: the devices move after a change in which a step failed, and after a fallback to other needs, ports, height, or priority.
- **Review, round 1**, 2026-12-23, by a fresh agent on Opus 5.6, which got the draft, its record and sources, the code, the prototype, the probe with its logs, and this repository's rules, and the request to prefer cutting to adding. It ran some 35 cases of its own. Verdict: another round; not to Fable, since the tradeoffs are clear, no security rule changes, and no documented API breaks. Its findings, 1 to 7 blocking, and what became of each:
  1. A device that is to leave stops serving when the change begins, which cases 14 to 17 show. Made as proposed, in [During a change](#during-a-change), in place of a repair for one case.
  2. The first draft's fallback used the wires that a firmware had as it became known-good, and so could use a provider that the manifest no longer names, or none where another one serves, as in case 20, or in an executable whose packaged firmware never ran. Made: the order in [Wires](#wires). The finding proposed the function of a start, which [Alternatives](#alternatives) turns down.
  3. A cycle put devices outside it in the wrong order. Made as proposed: one step goes, an every need's first.
  4. Past the size, a reload of the hot-plug devices unplugged running ones, or failed each time. Made as proposed: their end counts as the size there.
  5. A copy whose owner fell back lost it in the recorded plan, and a hot-plug device went. Made as proposed, in [What the rack records](#what-the-rack-records).
  6. The rule on wires in racks placed by hand refused restarts and swaps of devices that already ran so. Made as proposed: only a change that puts the provider above refuses the wire. Its failed step left no record; `0faa5c9`, a fix of its own, records it. The text now says that the need can turn to another provider.
  7. A host whose reset outlasts the change kept an empty list. Made as proposed: each reset ends by bringing the every needs up to date.
  8. `rollback()` and `swap()` leave the same states. Made as proposed: the move comes after each operation, without conditions.
  9. Two lasting failures of the earlier draft had gone without a word, now cases 26 and 27, which the finding would name as not covered. Both are covered instead: the first by the heights of [During a change](#during-a-change), the second by the move at the end of the start.
  10. `moved` named devices that end where they were, and case 10's rewire failed each time. Made: `moved` leaves them out, and a need keeps the wire that its patch gives.
  11. Statements that contradicted their sources: which case the recorded plan is for; that every device serves in the other cases, which 5, 13, and 19 aren't; that a later reload puts each case right, which 13 needs its manifest for; that the plan file stays as it is, though `rack dev` writes it when only a hot-plug step failed; how a rack placed by hand gets its next change; that calls go on, though an every need can miss a device for a time; that the decision comes first over nothing else; the earlier draft's history; and a case without a saved log. Each corrected, or gone with its sentence.
- **Second prototype**, 2026-12-23, by the Agent, with those changes, on `f226f24`, then on `e20691e`:
  - It has 35 tests, of which 6 call the function of `src/plan.ts`. Of the 29 that start racks, 28 fail at `e20691e`; the other one holds what works there too.
  - `bun run check` on it gave 2,260 pass, 13 skip, and no failure. The chassis passes gave three failures: a new test for which the switch had recorded a form by its slot, which the switch now does by its device; and two tests of `test/http-panel.test.ts` that race with the rack at `bdcac51` too, which `bb168f0` and `4c4d4c8` fix. With the switch changed, `test/changes.test.ts`, `hotplug`, and `safety` gave no failure in either pass.
  - A first run of the random sequences, of 1,040 each, ended one with two devices in one slot: a change of a scanned rack checked its steps by heights that it read from the new firmware, and not by those of its plan. It takes the plan's now, and the sequences of [Evidence](#evidence) ran after that.
- **Second draft**, 2026-12-23, by the Agent, on Opus 5.6.
- **Review, round 2**, 2026-12-23, by a fresh agent on Opus 5.6, which got the second draft, its record and sources, the code, the prototype, the scripts with their logs, and this repository's rules, and the request to prefer cutting to adding. It ran twelve probes of its own and the random sequences with checks that it added, and tried its changes on a copy of the prototype. It held that the table's cases, 25 then, match their logs. Verdict: another round; not to Fable, for round 1's reasons. Its findings, 1 to 8 blocking, and what became of each:
  1. A fallback's wires broke the rule of `own` needs, after which unrelated swaps, restarts, and plugs failed. Made as proposed, in [Wires](#wires), except that a need which isn't `own` takes the device's own copy, last, rather than nothing.
  2. The unplug of a device whose reset ran didn't wait for it: the instance that the reset started got `activate` after the reload had reported the unplug, and ran beside the next one. Made as proposed, in [During a change](#during-a-change); the unplug also waits for the reset itself.
  3. An instance that crashed while its reset brought the every needs of all devices up to date stayed down, in the prototype. Made otherwise: the reset updates its own device's every needs only, before it looks for such a crash.
  4. Devices that a change had left out changed places at each later operation. Made as proposed, in [Where they go](#where-they-go).
  5. After case 19, each reload of the hot-plug devices alone still reported a failure. Made as proposed: it rewires no fixed device. A device whose provider alone falls back to an earlier contract, which the finding asked to name, is under [Not covered](#not-covered).
  6. A hot-plug device's fallback could take another hot-plug device as its provider. Made as proposed.
  7. Two statements contradicted their sources: that `status()` lists no device that a change leaves out, and what the random sequences check. Both corrected; the script excuses no refusal any more.
  8. [What this comes first over](#what-this-comes-first-over) lacked the gravity rule, and the plan file's order in what is now case 27. Named as proposed.
  9. While a change runs, an every need can miss devices that stay too. Said, in [Failure modes and bounds](#failure-modes-and-bounds).
  10. Of two devices that need each other and leave, the change unplugged the one that only the other used. Made: case 31.
  11. A copy whose owner fell back showed no owner, and every needs reached it. Made: case 22.
  12. A cycle through an every need leaves its device without the next one, and one cycle came with two warnings. The first is said; one cycle reads the same now.
  13. A sentence on racks past their size said nothing new. Cut.
  14. Two sections of `docs/` say that a provider always runs first. Added to [Tests](#tests).
- **Third prototype**, 2026-12-23, by the Agent, with those changes, on a prototype of [the decision on forms](261222_235822-new-instances-in-the-declared-form.md), which lands first:
  - Probes of what the second draft had listed as not covered, and of what the round's findings touch, gave cases 23 to 25 and 30. The groups' fallbacks and the order of `own` needs came with them.
  - It had 48 tests, of which 6 call the function of `src/plan.ts`. Of the 42 that start racks, 38 failed with the source on which it was built, and 4 passed there: they hold what the prototype could have broken.
  - It reads each height of a change from the firmware that the change built, in both kinds of rack, and no longer from the plan. A device whose firmware can't be read keeps the height that it has.
  - Its random sequences, 1,040 of each kind, broke no rule. One ended with a device marked `degraded`, where the fresh start that the script compares with has none: a crash that the script had asked of that device came only after the last reload, and it fell back.
- **Restack**, 2026-12-23, by the Agent, on `b2507df`, four fixes of the passive fallback that landed on that day, and the build of the decision on forms:
  - The groups' fallback of `b2507df` starts its members by a shared plan of steps, into which the wires and the order of [Wires](#wires) went. That commit had also brought the loss that [Evidence](#evidence) names under the table, for which the prototype gained a test: 49 in all, and of the 43 that start racks, 39 fail with the source on which it stands.
  - `bun test` on it gave 2,348 pass, 13 skip, and no failure.
  - `probe.ts`, `planfile.ts`, and `more.ts`, each as `RACKU=<checkout> bun <script>`, ran again, on `b2507df` and on the prototype. Hashes, times, and the order of two log lines aside, each gave what it had given at `e20691e`, whose `src/` is that of `bdcac51`, and on the earlier prototype. The random sequences of [Evidence](#evidence) are new runs of both, as `batches.sh <label> <checkout>`, with the seeds from 300000, 310000, and 320000 on.
- **Third draft**, 2026-12-23, by the Agent, on Opus 5.6.
- **A second restack**, 2026-12-23, by the Agent, on `041ce93`, onto three more fixes that landed on that day. One of them, `041ce93`, stops a group by the wires that it runs with, for which it brought the order in which a group starts, `startOrder`. The prototype type-checked and passed the lint. `bun test`, its files spread over six checkouts, gave 2,355 pass, 13 skip, and no failure; `bun run test:chassis` and `bun run test:chassis --alternate`, over three checkouts each, gave 540 pass each, and no failure.
- **Review, round 3**, 2026-12-23, by a third fresh agent on Opus 5.6, which got the third draft, its record and sources, the code, the prototype `698213a` on `b2507df`, the scripts with their logs, and this repository's rules. It held that all of round 2's findings are made, and that the tables match their logs. It ran some 25 probes of its own, 720 random sequences with more `own` needs, which broke no rule but the one of finding 2, 300,000 random layouts, and case 27 through the `rack` command, and tried its changes on a copy of the prototype. Verdict: accept after changes of wording, as long as finding 1 is fixed on its own; not to Fable, for the reasons of round 1. Its findings, 1 to 3 blocking, and what became of each:
  1. A restart's cascade wires the consumers that it reloads by the last change's plan, and not by the wires that they have. So after a fallback, as in cases 19, 22, and 23, a restart of a provider turned a need to another device without a word, or failed each time, with `RACK_MANIFEST`; a part of it does so at `041ce93` too. The decision says nothing of it, and needs no rule: by [Restarts](261116_233956-cold-swaps-and-restarts.md#restarts), those devices only run their `powerOn` again. Fixed on its own as `2217730`, before the acceptance; the Agent found that a rollback did the same, and fixed that with it.
  2. In case 30, two devices share what one of them owns, against a rule of [Shared and own needs](261116_233919-automatic-assembly.md#shared-and-own-needs), as now, and the draft didn't name it. Named, in [During a change](#during-a-change) and [What this comes first over](#what-this-comes-first-over).
  3. A device that stays keeps the devices that it uses, but not always the port. Named, under [Not covered](#not-covered).
  4. In the prototype, a second device that shares what another one owns made the next restart fail, against [During a change](#during-a-change). Made in the build, as it proposed.
  5. In the prototype, the every needs of a device that fell back during an operation were brought up to date only after that operation, while [When the devices move](#when-the-devices-move) has only the move wait. Made in the build, as it proposed.
  6. The known-good firmware of the decision on configurations, which is under way, comes back with its earlier configuration, but its needs by the present plan. That decision takes it up.
  7. Five statements didn't match what they describe: how long an unplug waits, what the random sequences check, what an every need reaches beside a device that is left out, from where the heights come, and, for several cycles that share devices, that a second operation moves nothing. The first four are corrected. For the last, one layout in some 900 random ones moved once more, and the build now repeats the pass until it moves nothing.
  8. The record lacked commands, and two sentences said nothing new. Made, and cut.
- **Open questions:** none.
- **Not checked:** macOS and Windows, though no part of the change reads a system; `rack dev` from end to end with these cases; and the documentation, which comes with the build.
- **Accepted by the Agent, 2026-12-23**, by [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#who-accepts). Three rounds reviewed it, and every finding is resolved: the last round asked for changes of wording alone, and its changes to the prototype bring that to the text, so none is left without a review. Its finding 1, which asked for a fix of its own, is `2217730`. No question is open, and nothing in the decision is left for the user. It breaks no documented API, changes no security rule, and its tradeoffs are clear: the rack runs what a failed change leaves, moved to where it fits, or with a warning, in place of refusing it or going back.

## Implementation

- Built on 2026-12-23, on `chassis-form`.
- `src/plan.ts`: `layoutOfRunning()` is the function of [Where they go](#where-they-go). It takes a `RunningDevice` for each device, with its slot, its height, the providers of its needs, and what its every needs should reach, and gives a `RunningLayout`: the slots, and the cycles that no order holds. It passes over cycles that share devices until a pass moves nothing. `cycleOf()` finds a cycle for it, as for `place()`.
- `src/rack.ts`:
  - `#settle()` ends the start, each operation, and, in the queue of the operations, each fallback: `#moveToFit()` moves the devices and warns, and `#syncEvery()` brings the every needs up to date. `#unsettled` holds the warnings that stand, so that each comes once.
  - During a change, `Slot.leaving` marks a device that the change leaves out, which `#wire()` gives no new user, and `Slot.was` and `Slot.next` where a device sat and the height that it gets, by which `#checkPlace()` checks each step, up to where the devices end, `#room()`. That counts the heights that run: with the change's, as it was first built, `reload(manifest)` let a device whose new firmware is taller end past the rack's size, as the review of the whole branch found on 2026-12-23.
  - `Slot.reset` is the reset or the fallback that runs, whose end `#unplugSlot()` waits for, after it ended the instance that this was starting.
  - `#wireFallback()` gives a fallback its wires, and `#rollBackCold()` and a group's fallback start the devices in the order of the wires that they get, with `startOrder()`. `#turnedOver()` tells `#wire()` that a manifest put a provider above its user.
  - `#ownershipProblem()` refuses only what a change adds to `#ownedAndUsed()`, and `Slot.owner` keeps the owner of a copy.
  - `#record()` ends the probation of a device only once it is unplugged. A failed unplug ended it at first, so that a device which a change left out, and which stayed, ran on with the firmware that crashed, against [During a change](#during-a-change), as the same review found; so does a refused `unplug()` in 1.1.0.
  - `#runningPlan()` and `#runningModels()` are the plan and the models of what runs, by which a reload of the hot-plug devices alone places them.
- `src/backplane.ts`: `connect()` links an instance to a device that is to leave, until that is unplugged.
- Tests: the 51 of the files that [Tests](#tests) names, most of them on the devices of `test/fixtures/parts.ts`, which tell what they reach, and one of the switch in `test/forms.test.ts`.
- The documentation that [Tests](#tests) lists, with a section of its own in `docs/reference/limits.md`, on slots.
- **The wire of a need whose port the configuration names**, since 2026-12-23, by [the decision on the configurations that ran](261223_052414-configurations-that-ran.md): when a device falls back, `#wireFallback()` takes the wire that such a need had with the configuration that comes back, or the port that this names, instead of those of [Wires](#wires).
- **What [Not covered](#not-covered) left to other work**, since 2026-12-24, by [the decision on contracts that move between devices](261223_033214-contracts-that-move-between-devices.md): a group's fallback goes ahead while a device outside it uses a port that goes, a device with new firmware whose provider falls back to an earlier contract goes back with it, and the devices also move at the end of a reset; a contract change with a device that the same change plugs, or with one that takes what another one's `own` need gives up, applies in one reload, as far as that decision says.
- **What an every need reaches while a change runs**, since 2026-12-26, by [the events decision](261226_001038-events-across-swaps.md#what-a-subscriber-gets), which comes first over [During a change](#during-a-change) and [Failure modes and bounds](#failure-modes-and-bounds) there: also each device that was below it before the change, wherever the change's slots put that one, and also one that the change leaves out. `wasBelow()` in `src/rack.ts` says so to `#everyOf()`. So neither a reset, a fallback, nor a replacement of the host in the middle of a change takes from it a device that still serves.
- **When the devices move**, since the same day, by the same decision, which comes first over [When the devices move](#when-the-devices-move): `#finishChange()` also calls `#moveToFit()` before it unplugs what a change leaves out, so that the every needs lose and gain what they do at once. The copies of a hot-plug device that didn't start leave only then, too, and from the top down.
