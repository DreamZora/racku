# Decision: A device keeps the configuration that it runs until an instance with the new one serves, and a fallback starts the known-good firmware with the configuration from before the update

Status: accepted

## Background

- An edited manifest that changes a device's configuration replaces the device, by [Applying a changed plan](261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan). The slot takes the new configuration at the first step of the change, in `#beginChange` of `src/rack.ts`, before any replacement. So every instance that starts from then on gets it, whatever became of the replacement.
- When the replacement fails, that is the configuration that has just failed:
  - After a hot swap that failed, the old instance serves on with the configuration that it had. The first crash resets the device with the other one, and it ends `faulted`.
  - After a cold swap that failed, "the rack starts the old firmware again from the same snapshot", by [Cold swaps](261116_233956-cold-swaps-and-restarts.md#cold-swaps). It does so with the configuration that failed, so the device is `faulted` at once.
  - The next reload with the same manifest finds the configuration unchanged and resolves with `[]`, so a change that failed looks applied.
- A new version often comes with a configuration of its own, such as one with a new field. When the version crashes on probation, the known-good firmware starts with that configuration too. If it refuses it, the fallback fails, and the device ends `faulted`.
- These are in the operation that the framework is for, a change that fails while the rack runs, and against "Keep a known-good state to return to" of [Design goals and principles](261117_062916-design-principles.md). A panel shows it: one whose new port another program holds serves on at its old port, until its first crash takes both away.
- [A change of form](261211_025602-chassis-details.md#a-change-of-form) met the same question for a device's form, had the slot take the form of the instance that it installs, and left the configuration to a later decision: "Whether it should follow the slot's form is a question for `sled`, outside this decision." This is that decision.

### Evidence

`probe.ts`, a script of the Agent's, ran each case on 2026-12-23 with Bun 1.4.4 on Linux, at `041ce93`, at `v1.1.0`, which gave the same, and with a prototype of this decision. The device answers with its version and its configured label, and its `powerOn` throws for a configuration with `bad`, or, in the last case, its first version throws for one with a new field.

| Case | At `041ce93` | With this decision |
|---|---|---|
| A hot swap to a bad configuration, then the same reload again | The first reload reports `RACK_HOOK_FAILED`, the second nothing; the device serves with its old configuration, `degraded` | Both report it, and the device serves so |
| Then a crash | `faulted` after four crashes | `online` after one reset, with its old configuration |
| A cold swap to a bad configuration, then the same reload again | `faulted` at once; the second reload reports nothing | `degraded`, serving with its old configuration; both report it |
| Then a crash | It is `faulted` already | `online` after one reset, with its old configuration |
| A new version with a new field, which crashes on probation | The fallback fails, and the device is `faulted` after four crashes | The first version serves with its own configuration, `degraded` |

## Decision

### Which configuration a new instance gets

- **A slot holds two configurations**: the one with which its instance started, which it takes from each instance that it installs, as it takes its form; and the one that the manifest, or the spec of a `plug()`, last gave its device, with that one's file.
- **What the manifest or an operator asks for starts with the manifest's**: a plug, that of a copy which a hot-plug device owns included, a reload, a swap, a restart, a rollback, and each device whose new firmware a contract change takes along with one of these. The rack reads firmware whose needs come from its configuration with that one, too.
- **The manifest's configuration goes with the manifest's file.** Where one of these replaces a device, and starts it from another file, the new instance gets the configuration that the device runs: such as at a restart after a fallback that brought back the file before, or at the `swap(name, source)` of a device whose change of configuration failed. The manifest gave its configuration to other code.
- **What the rack brings back on its own starts with the configuration that it ran with**: a reset, the old instances of a cold replacement that failed, and the consumers that a restart's `cascade` reloads.
- **A fallback starts the known-good firmware with the configuration with which the device ran it before the update that goes back**, for each device of its group, one whose configuration alone the update changed included. Such a device keeps the form that it runs in, by [the decision on forms](261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in), also one that the update gave it. When its earlier configuration can't start in that form, the group's fallback fails whole, as that decision has it. Known-good firmware that never ran in this rack, as in an executable that started a device from a file beside it, gets the manifest's, as the instance that crashed did, since an executable's manifest doesn't change while it runs.
- **A need whose port the configuration names**, by [`patched()`](261118_071513-http-panel-device.md#needs-from-configuration), goes with it, wherever the rack wires a device that has another configuration than the manifest's. A fallback gives it the wire that it had with the configuration that comes back, or, when it had none then, the port that this names. When neither is there, the need goes without, and the log says so. The plan's wires are those of the manifest's configuration, as the version that crashed read it, which only firmware that never ran in this rack takes, and another device with the same connector isn't the one that the configuration means. Where the manifest wires the need itself, by a patch or a `use` entry for it, that comes before the configuration, as at a start, and the need takes what any other does, by [Wires](261223_010700-where-devices-sit.md#wires).

### When a change is tried again

- A reload that [compares the device with the manifest](261211_025602-chassis-details.md#a-change-of-form) replaces it while its instance's configuration isn't the manifest's. So a change of configuration that failed is tried again, and reported again, as one of firmware or of form is, until it succeeds or the manifest takes it back, which needs no new instance while the device runs.
- A device that is down, such as a `faulted` one, starts at such a reload when the manifest changes its configuration or its form, also back to those with which it ran. When that start fails too, a restart or a swap tries again, and no later reload does.
- A reload of the hot-plug devices alone, and a `reload()` without a manifest in a placed rack, try no change of configuration of a device that they don't compare. New firmware that the latter finds for such a device starts by [the rules above](#which-configuration-a-new-instance-gets).

### What stays

- A rollback restores code only, by [Active rollback](261117_005743-fallback-rollback-and-history.md#active-rollback): the earlier firmware of the manifest's file starts with the manifest's configuration. When it can't, the rollback fails, and the device serves on.
- A change of configuration alone starts no probation for a device that runs its known-good firmware, as [A change of form](261211_025602-chassis-details.md#a-change-of-form) has it. A configuration with which the device starts, and then crashes again and again, ends it `faulted`, as now. A decision of its own can change that.
- The rack keeps the manifest's objects themselves, as now. A program that changes one in place changes what the next instance gets, and no reload sees that.

Why:

- What the rack brings back has to come back, and nobody may be there to help. The configuration that served is the one that is known to work.
- Known-good firmware served with the configuration that it had before the update, while the update's can hold what that version can't know. That the one before can be one that crashes it is the case of [What stays](#what-stays).
- A device that goes back with its group has to fit the group: its earlier configuration can name a port that the group's new firmware took away and its known-good firmware gives again.
- An operator's own operation takes the manifest's, as it does now, since the operator sees it fail while the device serves on.

### Failure modes and observation

| Failure | Outcome |
|---|---|
| The new instance can't start with the manifest's configuration | The device serves on with its own, `degraded`. The reload reports the failure, and so does each later one that compares the device |
| The device crashes meanwhile | Its reset starts it with its own configuration, after which it is `online` |
| It reaches its crash limit meanwhile | It stays `faulted`, and a restart and a swap fail with the manifest's configuration. A reload whose manifest takes that back, or gives one that works, starts it |
| Firmware and configuration change together, and the new version crashes on probation | The known-good firmware serves with the configuration that it had, `degraded` until its next reset. The next reload that compares the device tries both again, and so does a rollback, which undoes the fallback. A restart, a swap, and, in a placed rack, a `reload()` without a manifest do so where the update changed the device's file in place, and that file still holds the update. Once it is put back, a `reload()` without a manifest finds nothing to replace, and the device keeps the configuration that came back until a restart, a swap, or a reload with the manifest. Where the update brought another file, they start the file that came back, with the configuration that came back |
| The configuration that comes back names a port that nothing provides now, such as one of a device that the update took out of the rack | The need goes without, with a warning in the log, and its calls fail with `RACK_LINK_DOWN` until a reload, or a swap of the device, gives it a provider |
| A hot-plug device brings a copy of a fixed model whose change of configuration failed | The copy gets the firmware that the model runs and the manifest's configuration, as now. When it can't start so, its plug fails, as any other |
| What the old configuration names is gone, such as a port that another program has taken since | The reset fails as any other, up to the crash limit |

- An operator sees the failure in the reload's results, the slot's error, `history()`, and the log, as for any replacement that fails. After a crash, the slot's error is the crash's, so only the others tell that its configuration isn't the manifest's. After a fallback none of them does: its record and its log line name the firmware alone. A device that serves stays `degraded`, with the old error, once the manifest has taken the configuration back, as it does when a file that failed is put back. Nothing shows the configurations themselves, which can hold keys and passwords.
- Bound: a slot holds at most three configurations, its instance's, the manifest's, and the one of its known-good firmware, until the device leaves the rack.

### Tests

- In `test/changes.test.ts`, with a device that answers with its version and its configured label:
  - a configuration with which the new instance can't start, by a hot and by a cold swap: the device serves with the one that it ran, also after a crash; a reload with the manifest tries again, one without doesn't; the manifest's old configuration needs no new instance, and a third one replaces the device;
  - after such a failure, a restart of the device's provider starts it with the configuration that it runs, by a hot and by a cold swap, and a restart, a swap, and a rollback of the device try the new one;
  - a device whose configuration computes its needs keeps them with the configuration that it runs;
  - each reload of a scanned rack tries again, and a reload of its hot-plug devices alone doesn't;
  - devices whose contract and configurations change together all go back to the configurations that they ran when one of them can't start;
  - a `faulted` device that doesn't start either at the reload whose manifest takes its configuration back starts at a later restart;
  - a fallback on probation, of one device and of a group, starts the known-good firmware with the configuration from before the update, and the next reload tries both again;
  - devices that a renamed port has replaced together fall back to the configurations from before that update, also the one whose configuration alone changed, and one that proves itself keeps the new ones, in both kinds of rack;
  - a device whose configuration names the port of its need falls back in a scanned rack, alone and with its group, to the port that the configuration names with which it comes back;
  - such a need goes without once the update has taken that port away, though another device provides the connector, and takes the port again once a device gives it, at the next fallback too; one that the manifest itself wires keeps to the manifest, in both kinds of rack, also where a `use` entry has the name that a spec gives the model;
  - a device whose configuration named another port, and that falls back while a reload replaces another device, gets what the manifest gives it when the reload comes to it later, its file or its configuration alone, and keeps what came back, with the port that this names, when the reload has passed it, in both kinds of rack;
  - a device falls back to its last run, not to the one before, once the device that changed with it has left the rack;
  - after a fallback from a version in another file, a restart, a swap, and a `reload()` without a manifest keep the file and the configuration that came back, with the port that this names, and a reload with the manifest and a rollback try both again;
  - once the file that the update changed is put back, a `reload()` without a manifest leaves the device the configuration that came back, and a restart gives it the manifest's;
  - a version that comes with another form and configuration, and crashes on probation, falls back to the firmware, the form, and the configuration before, where that configuration alone lets it start in that form;
  - a device that reaches its crash limit while the manifest's configuration, or its form, can't start stays `faulted`, through a restart and a swap too, until a reload whose manifest takes that back.
- In `test/executable.test.ts`, a device that started from a file beside its executable, and crashes, falls back to its packaged firmware, which never ran, with the configuration that it had.
- In `test/http-panel.test.ts`, a panel whose new port another program holds serves on at its old port and routes, also after a crash.
- The documentation says it, with `@doc`: `docs/guides/updates.md#changed-plans-and-edited-manifests` and `docs/guides/updates.md#fallback`, `docs/guides/devices.md#needs-from-configuration`, `docs/reference/api.md#the-rack-handle`, and `docs/reference/limits.md#supervision-and-history`.

### What this comes first over

- Over "The configuration keeps its rule" of [A change of form](261211_025602-chassis-details.md#a-change-of-form), over "A fallback and a rollback restore code only" there, for a fallback's configuration, and over what that section says of the slot, which keeps the declared configuration.
- Over "The configuration stays as the manifest gives it now" of [Active rollback](261117_005743-fallback-rollback-and-history.md#active-rollback), which [the decision on forms](261222_235822-new-instances-in-the-declared-form.md#what-this-comes-first-over) repeats, for a rollback to firmware of another file than the manifest's.
- Over two rows of [Failure modes](261222_235822-new-instances-in-the-declared-form.md#failure-modes-and-observation) in the decision on forms: known-good firmware that ran in a child process, and can't start in one with the present configuration, starts there with the configuration that it had; and a `faulted` device starts at the reload whose manifest takes its form back, not only at a restart after that.
- Over the order of [Wires](261223_010700-where-devices-sit.md#wires) in the decision on where devices sit, for a need whose port the configuration names.

## Alternatives

- **Leave it, and document it.** A device that serves well would still end `faulted` at its first crash, for a change that its operator saw fail and may have taken back since.
- **Put the old configuration back on the slot when a replacement fails.** It covers a crash after the failure, and the next reload. But a device that crashes while a change still replaces others would start with the new one, before its own replacement tried it, and so would a fallback.
- **Start a fallback with the manifest's configuration**, as now. It keeps one rule for a fallback and a rollback. But a fallback comes when nobody looks, and has no second try: "A device falls back at most once per update", by [Passive fallback](261117_005743-fallback-rollback-and-history.md#passive-fallback).
- **Start any file with the manifest's configuration, whatever file the manifest gives.** It is one rule for each operation. But after a fallback from a version in another file, a restart of the device would start a pair that nobody gave, the earlier code with the configuration of the later, which is what a fallback avoids.
- **Give a need whose port went away the only device that provides its connector**, as [Wires](261223_010700-where-devices-sit.md#wires) does for others. A panel's route would then answer from another device than the one that its configuration names, with nothing in the log. A failed call is seen.
- **Keep each update's configuration in the history, so that a rollback restores it too.** `rack ctl history` and the dashboard would show keys and passwords, or hide part of a record. An operator who rolls back can edit the manifest, too.
- **Check a configuration before the change.** The device's schema does, while the old instance still serves. What only `powerOn` finds, such as a port that another program holds or a password that a server refuses, needs an instance.

## Impact

- `src/rack.ts`: a slot gains the manifest's configuration beside its instance's, the member of a replacement carries the one with which it starts, and the record of a cold replacement keeps the old one. `src/instance.ts`: an instance keeps the configuration with which it boots. The build adds 212 lines to `src/` and removes 105, comments included.
- For users: after a change of configuration that failed, the device keeps serving through crashes, and each `reload()` with that manifest reports the failure instead of resolving with `[]`. `rack dev` tries it again at each change of a file, as it does an edited manifest that didn't apply whole.
- Documentation: `docs/guides/updates.md`, on changed plans, fallback, and rollback; `docs/guides/devices.md`, on needs from configuration; `docs/reference/api.md`, on `reload()`; and `docs/reference/limits.md`, a row on the tries of a change of configuration.
- It holds for both forms. No public type, option, or error code changes.
- It is built on [the decision on forms](261222_235822-new-instances-in-the-declared-form.md), which gives a slot what the manifest declares beside what it runs, and on [the decision on where devices sit](261223_010700-where-devices-sit.md), which keeps how a device last ran its known-good firmware.

## Decision process

- **Start**: P3's review of the `chassis` form left "the configuration that a failed replacement leaves on a slot" as it was, in [Impact](261211_025602-chassis-details.md#impact) of the decision on the form's details. The user had asked that defects still unfixed be fixed too: "还有未修复的缺陷也需要修复" ("The defects that aren't fixed yet need fixing too").
- **Read and measured**, 2026-12-23, by the Agent, at `e20691e`: `#beginChange`, `#replace`, `#groupFor`, `#replaceCold`, `#rollBackCold`, `#restart`, `#swapSlot`, `#rollback`, `#fallBack`, `#fallBackGroup`, and `#reset` of `src/rack.ts`, and `boot()` of `src/instance.ts`; the sections named above; and the probe of [Evidence](#evidence), run as `RACKU=<checkout> bun probe.ts` in a worktree of `e20691e`, in one of the tag `v1.1.0`, and in the prototype's.
- **Prototype**, 2026-12-23, by the Agent, on those of [the decision on forms](261222_235822-new-instances-in-the-declared-form.md) and [the one on where devices sit](261223_010700-where-devices-sit.md). The nine tests of [Tests](#tests) pass with it, and fail without it. With them, `test/changes.test.ts`, `hotplug`, `safety`, `reset`, `replace`, `swap`, `needs`, `every`, and `http-panel` gave 277 pass and 3 fail: the three that the decision on forms has change, whose new text its prototype there didn't have yet.
- **First draft**, 2026-12-23, by the Agent, on Opus 5.6.
- **Review, round 1**, 2026-12-23, by a fresh agent on Opus 5.6, which got the draft, its record and sources, the code, the prototype, the probe, and this repository's rules, and the request to prefer cutting to adding. It ran the probe in the three worktrees, wrote four of its own, and tried its change on a copy of the prototype. It found the table to hold. Verdict: another round; not to Fable, since the tradeoffs are clear, no security rule changes, and no documented API breaks. Its findings, 1 to 5 blocking, and what became of each:
  1. A reload whose manifest took the configuration back left a `faulted` device down, and resolved with `[]`, where it starts today. Made, for the form too, which the finding didn't name: [the decision on forms](261222_235822-new-instances-in-the-declared-form.md#failure-modes-and-observation) leaves such a device down until a restart.
  2. The draft and the decision on forms contradicted each other on a fallback whose earlier configuration can't cross a process. Made, as a row of [Failure modes and observation](#failure-modes-and-observation), and in what this comes first over there. The row went again with the second draft, since the decision on forms has a fallback start in the form in which the firmware ran now, where that configuration served.
  3. After a fallback, the device is `degraded` until its next reset only, and a restart and a swap try both again too. Corrected as proposed.
  4. What this comes first over left out "A fallback and a rollback restore code only". Named.
  5. The record lacked the open questions, what wasn't checked, and the commands of the runs. Added.
  6. The reason for the configuration with which the known-good firmware ran last spoke of the one of its probation. Changed, with the case of [What stays](#what-stays).
  7. After a crash, the slot's error doesn't tell that the configuration isn't the manifest's. Said.
  8. A device that serves stays `degraded` after the manifest has taken the configuration back. Said, since an edited file that is put back leaves the same.
  9. A copy that a hot-plug device brings gets the running firmware with the manifest's configuration. Said.
  10. The rack keeps the caller's objects. Said, in [What stays](#what-stays).
  11. No test held known-good firmware that never ran in the rack. One of `test/executable.test.ts` does, and [Tests](#tests) names it.
- **Second prototype**, 2026-12-23, by the Agent, with finding 1's change and its test, on the third prototype of [the decision on where devices sit](261223_010700-where-devices-sit.md), on `041ce93`. The whole suite, `bun test`, gave 2,366 pass, 13 skip, and no fail, and `bun run test:chassis` and `bun run test:chassis --alternate` 551 pass and no fail each. A test of a version that comes with another form and another configuration, and crashes on probation, came after: it fails with the prototype's base, and passes with the prototype, three times in a row and in the chassis pass.
- **Third prototype**, 2026-12-23, by the Agent, on the prototype of [the decision on where devices sit](261223_010700-where-devices-sit.md) on `2217730`, a fix on its own that keeps the wires that run at a restart and at a rollback:
  - The last review of that decision found that a device which falls back with its earlier configuration took the wires of the present plan: its finding 6. `patched.ts` and `patched2.ts`, scripts of the Agent's, showed a device that names one port, and calls another, alone and in a group. Hence the rule on a need whose port the configuration names, with a test, which fails without the rule.
  - The test of a restart after a change that failed also holds a swap and a rollback now, and the documentation came.
  - `bun test`, its files spread over six checkouts, gave 2,400 pass, 13 skip, and no failure; `bun run test:chassis` and `bun run test:chassis --alternate`, over three checkouts each, 572 pass each, and no failure.
- **Second draft**, 2026-12-23, by the Agent, on Opus 5.6.
- **Review, round 2**, 2026-12-23, by another fresh agent on Opus 5.6, which got this draft and one on contracts that move between devices, `261223_033214`, which is built on this decision, with their records, the builds, the scripts with their logs, and the rules, and the request to prefer cutting to adding. It wrote five probes for this decision, `d1.ts`, `d2.ts`, `p3b.ts`, `p12.ts`, and `p13.ts`, and tried its changes on a copy of the builds. Verdict: another round; not to Fable, for the reasons of round 1. It found the findings of round 1 resolved in the text and the build, except the correction of its third. Its findings, 1 to 3 blocking, and what became of each:
  1. A need whose port the configuration names could fall to another device with the same connector, by the end of [Wires](261223_010700-where-devices-sit.md#wires): `p13.ts`. Made: it takes the wire that it had with the configuration that comes back, or none. The finding proposed that only where that configuration isn't the manifest's; made for every fallback, since the version that crashed can name another port with the same configuration. An entry of the manifest's for the need itself comes before it, which the finding didn't name: `use` and a patch win over `patched()` at a start.
  2. A device of the group that runs its known-good firmware came back with the update's configuration, which was being undone: `p3b.ts`, and the standard panel in `p12.ts`, whose route then failed. Made, with the sentence on such a device's form, without which a test of the decision on forms fails.
  3. After a fallback from a version in another file, a restart and a swap started the earlier file with the later configuration, a pair that the manifest never gave: `d1.ts`. The finding held wording to be enough, and proposed to say so. The rule changed instead: the manifest's configuration goes with the manifest's file.
  4. When the start of a `faulted` device fails at the reload that takes its configuration back, each later reload resolves with `[]`: `d2.ts`. Said, with what to do.
  5. The counts of lines in [Impact](#impact) were old. Counted anew.
- **Fourth prototype**, 2026-12-23, by the Agent, on `a919872`, which has the build of [the decision on where devices sit](261223_010700-where-devices-sit.md): the changes of round 2, and five more tests. On the third prototype, three of them fail; the one of a `faulted` device holds there too, and the one of a need that the manifest itself wires fails without that part of the rule. The five probes of round 2 give what [Which configuration a new instance gets](#which-configuration-a-new-instance-gets) says. How a device last ran its known-good firmware is now noted in one way, before anything replaces its instance.
  - `bun test`, its files spread over six checkouts, gave 2,413 pass, 13 skip, and no failure; `bun run test:chassis` and `bun run test:chassis --alternate`, over three checkouts each, 584 pass each, and no failure.
- **Third draft**, 2026-12-23, by the Agent, on Opus 5.6.
- **Review, round 3**, 2026-12-23, by a third fresh agent on Opus 5.6, which got this draft, its record and sources, the code, the fourth prototype, the scripts with their logs, and the rules. It wrote 19 probes, `n1.ts` to `n19.ts`, and `fuzz.ts`, random sequences of edits, reloads, operations, and crashes with checks after each step, and tried its changes on a copy of the prototype. Verdict: accept after wording changes only, its findings 5 to 8, without a further round; not to Fable, since the tradeoffs are clear, no security rule changes, and nothing released breaks. Its findings 1 to 4 are of the prototype, which did other than the text says there: they block the build, and "the text stays". They are also what remained of the findings 1 to 3 of round 2; it found all others resolved, and no gap in the record. What became of each:
  1. In a scanned rack, a need whose port the configuration names went back to the plan's wire: at the end of a reload during which its device fell back, `n11.ts`, and at a restart or a swap after a fallback from another file, `n12.ts`. In both kinds, it stayed without a provider after a last run without one, though its port ran again, `n2.ts`. Made in the build, and [the rule](#which-configuration-a-new-instance-gets) says both: where it holds, and which port a need takes that had none.
  2. A device that fell back during a reload, before its turn, neither got the manifest's file and configuration nor was reported: `n5.ts` and `n10.ts`. Made in the build: a reload compares each device when its turn comes.
  3. A fallback could bring back an older run than the last one, once the device that had changed with it was gone: `n1.ts`. Made in the build.
  4. The build missed a `use` entry with the name that a spec gives its model: `n4.ts`. Made in the build.
  5. After a fallback, nothing tells that the configuration isn't the manifest's, and once the file is put back, a `reload()` without a manifest leaves it so: `n8.ts` and `n16.ts`. Said, here and in the guide.
  6. That the plan's wires are those of the manifest's configuration holds only as the version that crashed read it: `n13.ts`. Said. The finding also names a shorter rule: "a device with another configuration than the manifest's, or one that falls back, is wired to the port that its own configuration names, or to none". It would end the case of `n3.ts` too, where a fallback gives a need the wire of an entry that the edit took out, or none when that device is gone. It wasn't taken: it changes the rule after the third round, and a swap or a restart ends that case.
  7. [What this comes first over](#what-this-comes-first-over) left out a sentence of Active rollback, which `n7.ts` shows. Named.
  8. The draft didn't say in which form a device goes back whose form the update changed too: `n6.ts`. Said.
  - It also saw, as at the base for the firmware, that a reload which gives a crashed device of a group another configuration reports it as replaced, and that the group's waiting fallback then undoes it: `n9.ts`. That stays: only other firmware keeps a group from falling back.
  - Its runs: the seven probes that it got, and `probe.ts` at the base too, where both columns of [Evidence](#evidence) hold; `changes`, `given-forms`, `safety`, and `http-panel`, 252 pass and no failure; 360 random sequences, 3,220 steps, with 4 wrong wires, all of finding 1, and none on its copy; and 180 with entries of the manifest's, 1,606 steps, with 4 of the kind of `n3.ts` on both.
- **Fifth prototype**, the build, 2026-12-23, by the Agent: findings 1 to 4, with tests, of which 11 fail on the fourth prototype.
  - `n1.ts`, `n2.ts`, `n4.ts`, `n5.ts`, `n10.ts`, `n11.ts`, `n12.ts`, and `n14.ts`, an own copy with a configuration of its own, which keeps the wire of its model, give what the text says. `n3.ts` and `n13.ts` give what they gave.
  - `fuzz.ts`, the same number of sequences with 3,227 and 1,602 steps: its checks mark five. Three are of the kind of `n3.ts`. In one, the provider was `faulted`, after four crashes. In the last, a port came back in a reload in which the device's own replacement failed: such a device keeps the wires that it runs, as at the base, so its need goes without until an operation that replaces it succeeds. That is outside this decision.
  - `bun test`, its files spread over six checkouts, gave 2,425 pass, 13 skip, and no failure; `bun run test:chassis` and `bun run test:chassis --alternate`, over three checkouts each, 596 pass each, and no failure.
- **Fourth draft**, 2026-12-23, by the Agent, on Opus 5.6: the wording of round 3, its tests, and the counts.
- **Open questions:** none.
- **Not checked:** macOS and Windows, though no part of the change reads a system; the table of [Evidence](#evidence) at `041ce93` and `v1.1.0` since the first draft; and an executable beyond `n13.ts` and the test that [Tests](#tests) names.
- **Accepted by the Agent, 2026-12-23**, by [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#who-accepts). Three rounds reviewed it, and every finding is resolved. The third asked only for wording here, which the fourth draft has; what it held blocking was in the prototype, and the build has it right. No question is open, and nothing in the decision is left for the user. It breaks no documented API, changes no security rule, and its tradeoffs are clear: what the rack brings back on its own starts with the configuration that served, and what an operator asks for with the manifest's.

## Implementation

- Built on 2026-12-23, on `chassis-form`.
- `src/rack.ts`:
  - `Slot.config` is the configuration of the instance that a slot runs, which it takes with each instance that it installs, and `Slot.declared` has the one that the manifest, or a plug's spec, gave the device last. A `Member` carries the one with which its new instance starts: the declared one at a reload, a swap, a restart, and a rollback, and for the devices that a contract change takes along; the slot's for the consumers of a restart's `cascade`.
  - `#reload()` replaces a device that it compares with the manifest when its file, its configuration, or its form isn't what that gives, `differs()`, by the time its turn comes; `#beginChange()` also has one start that is down when the manifest changes what it had given.
  - `KnownGood.ran` holds how the device last ran its known-good firmware: its form, its configuration, and its wires. `#keepGoodRun()` brings it up to date, and `#fallBack()` and `#fallBackGroup()` start the firmware so.
  - A need whose port the configuration names, by `patched()`: `#patchFor()` has its own address come before the plan's wire while the configuration isn't the manifest's, and `#wireFallback()` takes the wire that it had, or that address. `#entryFor()` says whether the manifest wires the need itself, which comes before both.
  - `snapshotOf()` keeps the old configuration for a cold replacement that fails, with which `#rollBackCold()` starts the old firmware.
- `src/instance.ts`: `Instance.config` is the configuration with which an instance boots.
- Tests: "changes of configuration" in `test/changes.test.ts`, and the tests of the two other files that [Tests](#tests) names.
- The documentation that [Impact](#impact) lists.
- **A device without new firmware that a contract change takes along**, since 2026-12-24, by [the decision on contracts that move between devices](261223_033214-contracts-that-move-between-devices.md): it starts with the configuration, the firmware, and the form that it runs, as a consumer that a restart reloads does.
- **A need without a provider**, since 2026-12-24, by [What falls back together](261223_033214-contracts-that-move-between-devices.md#what-falls-back-together) there: it gets one at the end of the first operation, fallback, or reset after which one runs, not only by a reload, or a swap of the device.
