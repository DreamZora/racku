# Decision: A switch keeps its last 5,000 events, so that those that come at once after a loss leave room for the next ones

Status: accepted

## Background

- [Connected racks](261226_183908-connected-racks.md#events), which the user accepted on 2026-12-27, has a switch keep the last 10,000 events of its ports, up to 16 MiB together. An uplink that comes back after a loss gets those after the last one that it has, and so does one whose connection is slower than the events. The implementation isn't on `main` yet, nor in any version.
- An uplink passes the events on as they come: after a loss, all that the switch kept, one right after the other.
- A rack lets `queueLimit` events wait for a device, 10,000 by default. A device that is so far behind misses the next ones, by [Bounded events](261117_063228-bounded-backlogs.md#bounded-events). Its provider counts them in `dropped`, and `emit` doesn't fail, so neither of the two devices hears of it. Nothing goes to the log either, though [Two devices](261226_183908-connected-racks.md#two-devices) says so.
- So after a loss with more than 10,000 events, those that the switch kept take all the room that a device above the uplink has, when it takes longer for one than the uplink takes to pass it on. The device then misses what comes next: the newest events.
- Nothing says so. `eventsSince`, by which that device knows when to read its copy of the other rack's data anew, changes as the first events are missed, before those that the switch kept. It doesn't change again, and the copy can stay wrong for good.

### Evidence

- The last review of the implementation found this on 2027-01-02, with the copy of [the guide](../../docs/guides/connected-racks.md#keeping-a-copy), which was given a little work for each event, as a write to a database would be. In each round, the connection was lost for 12,000 events, while 2,000 more came each second, before and after. With 50 µs to 200 µs of work for each event, the uplink dropped up to 160 events in 49 of 60 rounds, and after 2 of them the copy was wrong, and stayed so. Without that work, it dropped none there, and 81 events once in 8 rounds of another probe, with the uplink in a child process.
- The Agent ran the same probe with 10,000 events kept, and with 5,000, for 12 rounds each:

| Work for each event | The uplink's form | 10,000 kept: dropped in a round | 5,000 kept |
|---|---|---|---|
| 100 µs | `sled` | 30 to 120 | none |
| 200 µs | `chassis` | 100 to 120 | none |

- The first review of this decision ran it again: with 5,000, no drop in 24 rounds, and with 10,000, 20 to 120 in 23 of 24. It also found what 5,000 doesn't cover:
  - After a loss with 4,900 events, 6,000 more came in one burst. A device with 200 µs of work for each event missed 142 to 405 in each of 10 rounds. Without the loss, it took a burst of 9,000.
  - The device above was replaced for 8 s, while 2,000 events came each second. It missed 5,694.
- The review of the implementation compared both bounds where more events come than the switch keeps. At 10 MB/s, with events of 1 KB, for 40 s, an uplink missed:

| The events come at | 10,000 kept | 5,000 kept |
|---|---|---|
| 1.1 times what the connection carries | 4.8% | 6.3% |
| 1.5 times | 28.8% | 29.9% |

- It also read a copy of 14 MB at 2 MB/s, beside 2,900 events a second, and read it anew after each gap. As one value, the copy never became whole with either bound, since more events came during each read than the switch kept. 28% of the events went missing with 10,000 kept, and 47% with 5,000. Read as a stream, it was whole after 8.2 s, and none went missing, with either.
- And it replaced the switch three times, for 7.9 to 9.4 s each, during which more than `queueLimit` events came. The switch's own rack dropped 5,340 to 26,600 of them. With 10,000 kept, about 5,100 went without a word. With 5,000, the uplink also missed 5,000 of those that had waited for the switch, so the logs and `eventsSince` told of a gap.
- The third review of this decision found events that went missing without a word, though the device above kept up with the steady flow:
  - **A connection that stands still** breaks only after 15 s. What the switch sends meanwhile waits in the buffers of the system, outside its record, and comes at once. At 2,000 events a second, a connection stood still for 8 s in each of 13 rounds. The uplink dropped 3,446 to 6,097 events in each, and 86 to 110 of the 2,000 counts of the copy stayed wrong. The bound made no difference: with 10,000 kept, it dropped 6,137 and 6,311. After 4 s, it dropped none.
  - **A connection that is slower than the events for a while,** and then fast again, needn't stand still. One carried 50 KB/s for 12 s, while 142 KB/s came. Once it was fast again, the uplink dropped 5,846 to 6,108 events in each of 3 rounds.
  - **Three uplinks below one device,** at 3,700, 100, and 100 events a second, with 200 µs of work for each, lost their connections together, four times. As they came back, the first one dropped 1,422 to 1,698 events each time.
  - **Racks in a row,** at 2,000 events a second, with 200 µs of work for each. The device was in the last of four, with one uplink below it. It lost 2,068 to 4,278 events in each of 8 rounds in which the three connections broke about 4 s apart, and came back within 0.6 s of each other. In the last of three racks, it lost 35 and 87 in 2 of 8 rounds. As all three connections broke at once, in 4 rounds, nothing went missing without a word.
  - **The switch was replaced** 13 times, for 7.9 s each, at 2,000 events a second. Its rack dropped about 5,700 events each time. They came after those that the switch kept, while the gap of which the uplink heard came before them. After 4 of these swaps, 117 to 1,176 counts of the copy stayed wrong, though `eventsSince` had changed.

## Decision

- **A switch keeps the last 5,000 events of its ports,** 16 MiB together at most, or the newest one alone when it is larger. That is half of a rack's default `queueLimit`. So what comes at once after a loss of the connection leaves as much room again for the events that come while a device above the uplink works through them. A device misses none of either while it is in service, keeps up with a steady flow of events, and gets them through one connection alone.
- **The guide says what `eventsSince` covers:** the events that go missing between the switch and the uplink. It also says what that leaves out, which stays as it is:
  - An event that can't cross, such as one that holds a `Blob`, is [left out](261226_183908-connected-racks.md#what-crosses), and the log of the switch's rack warns.
  - What each rack itself drops. No device hears of it, as in one rack. The guide to updates has the list, in [What a hot swap hands over](../../docs/guides/updates.md#what-a-hot-swap-hands-over), to which the guide links. With connected racks, the events past a `queueLimit` matter most, of which only `dropped` in `metrics()` tells. `eventsSince` may have changed before, for another gap, and doesn't change again. More than `queueLimit` events can wait:
    - for a device that can't keep up, whether above the uplink or the switch itself. That can also happen in a rack with a lower `queueLimit`, and with a burst of about 5,000 events within seconds of a loss;
    - for a device above an uplink, when more come at once than it has room for: as a connection is fast again that stood still, or was slower than the events, for some seconds, or as several connections come back together, of uplinks below it or of racks in a row;
    - for a device above the uplink, or for the switch, while it is being replaced.
- **What is left gets a decision of its own before a version has connected racks,** since it may change the protocol between them: whether a device hears of the events that it has missed, or an uplink says which ones it has taken, as [Alternatives](#alternatives) has both.
- **What this changes in [Connected racks](261226_183908-connected-racks.md):**
  - In [Events](261226_183908-connected-racks.md#events) and [Bounds](261226_183908-connected-racks.md#bounds), 5,000 takes the place of 10,000.
  - In [Swaps, resets, and stops](261226_183908-connected-racks.md#swaps-resets-and-stops), no event is missed when at most 5,000 come from the start of the swap until the uplinks are connected again, instead of 10,000. When more come, the log and `eventsSince` say so, as after a loss. When more than `queueLimit` wait for a switch that is being replaced, its own rack drops the next ones, as before, and only `dropped` tells of those. With the default `queueLimit`, the new instance then takes in more events at once than it keeps. So its uplinks, which connect again later, miss some of those as well, and hear of that gap, which comes before the one that the rack left.

## Alternatives

- **Keep 10,000 events, and have the guide ask for a larger `queueLimit` in the uplink's rack.** An uplink could be away for twice as many events without missing any. But each app with a copy would have to know of it, and one that doesn't has a copy that is wrong, without a word. The default has to be the safe one.
- **Have each uplink ask for half of its own rack's `queueLimit`.** It would fit racks with another limit. But a device can't read the limit of its rack today, and that alone would be a change of the public API.
- **Have the uplink pass the events on more slowly.** It can't know how far the devices above it are, since `emit` gives nothing back.
- **Have `emit` say that an event was dropped, or wait until there is room.** The uplink could then change `eventsSince`, or hold the next events back. But [emitting is fire-and-forget by design](261117_063228-bounded-backlogs.md#alternatives), so that one slow device stops the events of no other. A change of that concerns every device, and isn't one for two of racku's own.
- **Have the uplink say which events it has taken,** as a subscriber does in one rack, so that a switch has at most 1,000 under way, and sends the next ones from its record. What goes missing because a connection stood still, or was too slow for a while, would then go missing between the racks, and `eventsSince` would tell of it. In a prototype of the third review, the copy was right after each of 3 such rounds, and an uplink on loopback still got 80,000 events a second. But it changes the protocol, lets no more than 1,000 events come in the time that a message takes there and back, and does nothing for the other cases.
- **Tell a device that it has missed events,** in the place of those that were dropped, or log a warning as a rack drops some. Either would show all the cases that are left, in one rack as well. The first changes the backplane's protocol and the public API, and the second concerns every device, so each needs a decision of its own.
- **Keep fewer still.** It would leave more room, and have uplinks miss events after shorter losses. Half of the room is enough for a steady flow through one connection, since what a device that keeps up has to catch up with never grows beyond what came at once. Where several connections come back together, fewer would help only in part, and where one stood still, or was too slow for a while, not at all.
- **Have an event that can't cross count as missed, too,** so that `eventsSince` tells of it. Draft 2 had that. Such an event is no loss, but a defect of its device, or of its contract: it never crosses, however often it is sent, and the log says so from the first one on. A rack treats one that can't go to a [`chassis` device](../../docs/guides/data.md#what-crosses-a-process) in the same way: it drops it, and warns.
  - With a number among the others, each uplink would take it for a gap, also one that doesn't have its port. In a probe of the second review, 200 of them came each second, beside 2,000 good events. A shop without their port read its copy of 20,000 items anew for each, and missed 6,168 and 7,731 of 29,998 good events in two runs. Without the rule, it missed none.
  - A message without the value would spare the other ports. It changes the protocol, and the devices that use the port would still read their copies anew for each one.
  - Neither covers all of them for a switch in a child process, whose bridge drops some, such as one that holds a `Blob`, before the switch gets them.

## Impact

- **An uplink misses events sooner:** once 5,000 have come while it was away, or behind. The longest swap takes 10 s with the defaults, and the next attempt to connect up to 2 s more. So from about 400 events a second on, such a swap costs events, and the devices above read anew what they have a copy of. At 1,000 a second, a swap of 8.9 s cost 3,660 in a probe of the review.
- **On a connection that is slower than the events,** an uplink misses somewhat more of them, as [Evidence](#evidence) has it. A large copy that is read as one value fails to become whole from half as many events a second on. So the guide says to read such a copy as a stream.
- **Goals,** as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since after a loss, a device that is in service, keeps up with a steady flow, and gets its events through one connection alone, either gets each of them, or learns that some are missing. In the cases that are left, it doesn't learn of it, which falls short of the same goal. So a version waits for the decision on them.
- **Nothing to migrate,** since no version has connected racks yet.
- **Tests:**
  - The switch keeps 5,000 events.
  - More than 10,000 events come during a loss, and some thousand more right after it, while a device above the uplink has work with each. It gets each of those that the switch kept, and all that came next.
  - An event that can't cross leaves `eventsSince` as it is, and the switch's rack warns of it.
- **Documentation:** the guide's [Keeping a copy](../../docs/guides/connected-racks.md#keeping-a-copy) and [Updating either rack](../../docs/guides/connected-racks.md#updating-either-rack), and [Limits](../../docs/reference/limits.md#connected-racks).

## Decision process

- **Start:** on 2027-01-02, the last review of the implementation of [connected racks](261226_183908-connected-racks.md) found that a device above an uplink can miss events right after a loss, and hear nothing of it. On 2026-12-10 the user had asked that known defects be fixed: "还有未修复的缺陷也需要修复" ("the defects not fixed yet need fixing too").
- **Read:** the decisions that [Background](#background) and [Decision](#decision) name; in `src/racks/`, the switch's record of events and the uplink's `eventsSince`; how `src/worker.ts` counts and drops events; and the guides to connected racks and to updates.
- **Measured and probed:** what [Evidence](#evidence) has, by the Agent and the reviews, with the guide's copy, in worktrees under `.scratch/`.
- **Draft 1,** by the Agent (Claude Opus 5.6), on 2027-01-02: the bound of 5,000, and what the guide says.
- **Round 1,** on 2027-01-02, by a fresh agent on Claude Opus 5.6, the drafter's model, which got draft 1, the linked decisions, the implementation in a worktree of its own, and the probe with its outputs, and not the Agent's conclusions. Its verdict: 5,000 is right for a steady flow, to be accepted once findings 1 and 2 are made and reviewed again; not to Fable, since the tradeoff is clear, no security rule changes, and nothing released breaks. Of its eight findings, it held 1 and 2 blocking:
  1. (blocking) The draft promised too much: that a device above an uplink misses none of the events, or learns of each gap. The reviewer's probes lost some, unannounced, in the two cases that [Evidence](#evidence) has. → The decision promises it for a steady flow alone, and names both cases.
  2. (blocking) "Everything else there stays" wasn't so: that decision, and the guide, say that a swap costs no event. → [Decision](#decision) lists what changes there.
  3. `eventsSince` can change for one gap before another that it doesn't tell of. → The decision says so.
  4. The draft named 500 events a second as the rate from which a long swap costs events, without the up to 2 s until the next attempt. → 400.
  5. The draft's test passed with 10,000 events kept, too. → Its loss has more than 10,000.
  6. A rack only counts the events that it drops, and logs nothing, against "counts and logs" in Connected racks. → [Background](#background) says so, and so does a dated entry there. A warning in the log stands among the [Alternatives](#alternatives), for a decision of its own.
  7. An uplink that asks for half of its own rack's `queueLimit` was missing. → It's among the alternatives.
  8. A slow connection gets its events from the record as well. → [Background](#background) says so.
- **Draft 2,** by the Agent, on 2027-01-02, with these changes, and with a second rule, since another review of the implementation had found that `eventsSince` says nothing of an event that can't cross: such an event got a number, and counted as missed, and each rack logged its missed events at most once a minute.
- **Round 2,** on 2027-01-02, by another fresh agent on Claude Opus 5.6, which got draft 2, the report of round 1 with what became of its findings, and the sources of round 1, and not the Agent's conclusions. It built the second rule in a copy of its own. Its verdict: 5,000 is right, and so is counting such events; to be accepted once findings 1 to 3 are settled and reviewed; not to Fable, for the same reasons. Of its eight findings, it held 1, 2, and 3 blocking, all of them on the second rule:
  1. (blocking) The limit on the log hides real losses: after one event that can't cross, a loss of 7,000 left no word in either log. → It went with the second rule. The implementation bounds these entries otherwise: one in 10 s at most, with the sum of what went missing since the last one.
  2. (blocking) A port whose events can't cross costs uplinks that don't have it, as [Alternatives](#alternatives) has it.
  3. (blocking) The rule fails for a switch in a child process.
  4. Two sentences still promised too much: the goal, for a device that is being replaced itself, and "Beyond that", once more than `queueLimit` events wait. → Both are narrower.
  5. Such events take places among the 5,000.
  6. Above 1,000 of them a second, `eventsSince` runs ahead of the clock.
  7. Tests and documentation lacked some cases of the second rule.
  8. Two words of Evidence numbered what Background no longer did. → Corrected.

  → The Agent took the second rule out, for the reasons under [Alternatives](#alternatives), which settles 1 to 3 and 5 to 7. An event that can't cross stays left out, as Connected racks has it, and the guide says that `eventsSince` doesn't tell of it.
- **The review of the implementation,** by a fresh agent on Claude Opus 5.6, reported on 2027-01-02 what 5,000 costs on a slow connection, and for a large copy. It held nothing against the bound, and found draft 2 inexact on a switch that is being replaced: with 5,000 kept, its uplinks do hear of a gap. → [Evidence](#evidence), [Decision](#decision), and [Impact](#impact) have it.
- **Draft 3,** by the Agent, on 2027-01-02, without the second rule, with what that review measured, and with a prototype of the whole change. Its new test passes with 5,000 events kept, as `sled` and as `chassis`, and fails with 10,000.
- **Round 3,** on 2027-01-02, by a third fresh agent on Claude Opus 5.6, which got draft 3, the two earlier drafts, the reports of their reviews and of the review of the implementation, the implementation in a worktree of its own, and the probes that [Evidence](#evidence) cites, with their outputs, and not the Agent's conclusions. It wrote probes of its own, and a prototype of the alternative that it found missing. Its verdict: 5,000 is right, since after a loss none of the events was dropped with it in 8 rounds, and 40 to 90 with 10,000 in each of 6; but the text needs findings 1 and 2 first. Not to Fable, for the same reasons as before. Of its six findings, it held 1 and 2 blocking, both on what the text promises, and not on the rule:
  1. (blocking) The draft still promised too much for a device that keeps up with a steady flow: events went missing without a word when a connection stood still and went on, and when several uplinks below one device came back together. So it should be promised for one connection alone, since racks in a row have several, too. An uplink that says which events it has taken was missing among the alternatives, and is to be decided on before a release, since it changes the protocol. → Draft 4 promised it for one uplink, after a loss; the decision and the guide name both cases; the alternative is there; and [Decision](#decision) has what is left decided before a version has connected racks.
  2. (blocking) The draft and the guide left out a switch that is being replaced, for which draft 2 had them right: only `dropped` tells of what its own rack drops, also where `eventsSince` has changed for another gap. → Both name it.
  3. The dated entry in Connected racks was missing, and so were the open questions, and what wasn't checked. → [Connected racks](261226_183908-connected-racks.md#decision-process) has the entry, the question comes next, and what wasn't checked is the last entry here.
  4. What a device hasn't taken within `drainTimeout` is in the log, and not in `dropped`, which the guide should name as the only sign of the losses above. → Both are so now.
  5. What counts is what comes until the uplinks are connected again, and not until the swap ends. → The decision and the guide say so.
  6. Others of the kind of an event that can't cross do cross, and the bridge of a switch in a child process drops only some of those that can't. → Corrected.
- **Left for the user,** on 2027-01-02. After its third round, a decision that needs more than wording is left for the user, and its count starts again when the user sends it back, by [The review](261210_204253-agents-accept-decisions.md#the-review). At 07:11 PST, the Agent asked the user, in Chinese, whether a switch keeps 10,000 events, or 5,000, as the Agent recommended, with what the documentation promises narrowed first. At 07:38 PST, it put the question in full, with three ways:
  1. a switch keeps 5,000, the guide names the cases in which events still go missing without a word, and a decision settles those before the next version. The Agent recommended this one;
  2. it keeps 10,000. An uplink can then be away for twice as many events, and the loss that [Background](#background) describes stays;
  3. every such loss is solved first, and connected racks are merged later.

  It said that without an answer before the merge it takes the first, and records that.
- **Draft 4,** by the Agent, on 2027-01-02, with the changes that round 3 asked for.
- **The check of draft 4,** on 2027-01-02, by the reviewer of round 3, which got the changes, and ran probes of racks in a row and of a slow connection. It held findings 2, 4, 5, and 6 settled, and the figures right. Its verdict: 5,000 is right, and the text will be once the first three of its four findings are made, of which it called 1 and 2 changes of substance:
  1. One uplink isn't one connection: a device in the last of four racks in a row, with one uplink below it, lost events without a word. → The promise is for one connection, and the decision and the guide name racks in a row.
  2. A connection that was slower than the events for a while, and never stood still, costs as many of them. → Both name it.
  3. The open question, and what wasn't checked, were still missing from the record, though it said that they were there. And Connected racks, like `AGENTS.md`, had the Agent accept this decision already. → Both are here now, and what those two say holds since the acceptance.
  4. Three places were inexact in their wording, such as `eventsSince` in the guide, which is about the events between the two racks. → Corrected.
- **Draft 5,** by the Agent, on 2027-01-02, with these changes, in the reviewer's words.
- **The check of draft 5,** on 2027-01-02, by the same reviewer. Its verdict: the text is right, and what is left is wording, which needs no further check. In its rounds with four racks in a row, the connections had broken about 4 s apart, which its report had left out. As it broke all three at once, in 4 more rounds, nothing went missing without a word. → [Evidence](#evidence) has both. Three details of this record were inexact. → Corrected.
- **Accepted by the Agent** (Claude Opus 5.6), on 2027-01-02, in the user's place. The user hadn't answered at 08:16 PST, when all else for the merge was done. So the Agent chose, by [When the user doesn't answer a question in time, the Agent chooses what it holds most suitable](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md): the first way, and the count of the rounds starts again with draft 4, as it would with an answer of the user's. The reasons:
  - All three reviews hold 5,000 right. What has changed since the third one only takes back what the text had promised, in the words of its reviewer, who has checked it.
  - With 10,000, each long loss costs a device that takes its time the newest events, and nothing says so. Where 5,000 is worse, on a connection that is too slow, `eventsSince` and the logs tell of each gap.
  - What is left concerns one rack as well, and needs more than a bound. Connected racks would wait for that without a need: the guide names each case, and no version has them yet, so the protocol can still change.
  - It can be undone. No version has either bound, and the user can change or reject this decision at any time.
- **Not checked:** a real network, since every probe ran on loopback, behind a proxy that cut, held, or slowed the connection; the probes of [Evidence](#evidence) on macOS and Windows, where only the tests ran; and several devices above an uplink that are replaced as one group.

## Implementation

- Built with [connected racks](261226_183908-connected-racks.md#implementation), on 2027-01-02. `EVENTS_MAX` in `src/racks/switch.ts` is the bound, beside `EVENT_BYTES_MAX`, and `EventRecord` there keeps the events.
- `MissedEvents` in `src/racks/session.ts` has each end log the first gap at once, and those of the next 10 s together, with their sum.
- **Tests:** `test/racks-bounds.test.ts` has the bound, and what the log says. `test/racks-loss.test.ts` has the loss of 12,000 events, with 4,000 more right after it, for a device that has work with each; it fails with 10,000 kept. `test/racks.test.ts` has an event that can't cross, and `test/racks-guide.test.ts` the guide's copy.
