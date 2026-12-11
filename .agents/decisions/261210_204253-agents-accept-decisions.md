# Decision: Agents accept decisions on their own, and record how they reached each one

Status: accepted

## Background

- [Decision records](261112_035939-decision-records.md#lifecycle) has an Agent, an AI agent working in the user's sessions, draft a decision as `proposed`, and only the user accept it, with one exception. When the user authorizes an Agent to decide on its own for a piece of work, the Agent may accept the decisions that it drafted for that work, and states the source of the authorization and its date in `## Confirmation`. During such a period, it refers a hard decision, one with no clear tradeoff, to the review model that the user designates, currently Fable, for a conclusion, finalizes the decision according to that conclusion, and records the review in `## Confirmation`. An authorization covers its work only, and doesn't carry over to later sessions.
- So outside an authorization, work stops at every decision until the user answers. On 2026-12-10 the chassis form stopped twice: for [the chassis form](261210_082430-chassis-form.md) itself, and for [the decision that its probes called for](261210_142909-chassis-processes.md).
- On 2026-12-10 the user wrote: "决策不再要求必须我同意，可以自行决定，但必须完整记录决策过程和原因依据" ("decisions no longer need my consent; you may decide on your own, but you must record the decision process, and its reasons and grounds, in full").
- A record holds a decision's reasons and grounds in `## Background`, in `## Evidence` or in `### Evidence` within `## Background`, in `## Alternatives`, and in `## Impact`. How it was accepted appears in `## Confirmation`, which the format requires only when the user didn't confirm the decision directly: who accepted it and on what, and in some records what was put to the user, or what a review asked for. Nothing requires the rest of the process: what was read or measured to decide, what each review found, and what became of each finding.
- The goal is the one that [Decision records](261112_035939-decision-records.md#background) serves: a later contributor, an Agent or a person, can tell from a decision's file why it was decided, how, and by whom, and whether it can be bent. Now also the user, who no longer confirms decisions beforehand, reviews them afterwards from their files.

## Decision

### Who accepts

- An Agent may accept or reject a decision on its own, without the user's confirmation, when:
  - the decision was drafted in the user's sessions, by the user or by an Agent;
  - it isn't left for the user, as [Left for the user](#left-for-the-user) has it;
  - it has every section that the format requires, and no open question;
  - its reviews have ended, as [The review](#the-review) has it;
  - its `## Decision process` is complete, as [The record](#the-record) has it.

  This holds for every piece of work, and in every session, until the user changes it.
- A decision drafted by anyone else, such as in a pull request from outside, stays `proposed` until the user accepts or rejects it.
- The user can still accept, change, or reject any decision, before or after an Agent decided it, and the user's word comes first. A decision that the user changes or rejects after it was accepted is replaced by a new decision, which quotes the user's words, and the old one becomes `superseded`, as [Lifecycle](261112_035939-decision-records.md#lifecycle) has it.
- A committed proposal that is rejected is kept, as `rejected`, with its `## Decision process`.

### Left for the user

- An Agent neither accepts nor rejects a decision that:
  - changes [Who accepts](#who-accepts), [Left for the user](#left-for-the-user), [The review](#the-review), or [The record](#the-record) of this decision, or of a decision that replaces them, other than by adding to what they require, or that adds to what an Agent may accept or reject;
  - has an Agent tag a version, publish a package, change the repository's visibility, or change the license without the user's word, or changes that these wait for the user's word. By [After 1.0.0](261122_005312-first-formal-release.md#after-100), tags wait for the user's word and the user publishes; by [The day of the release](261122_005312-first-formal-release.md#the-day-of-the-release), the user makes the repository public. The license is this decision's own bound: a change of license changes the terms on which everyone may use the user's code, which is for the user to decide;
  - has an Agent report to a third party, anyone outside the repository `DreamZora/racku`, such as with an issue or a comment in Bun's tracker, which [Watching two Bun bugs before reporting them](261119_031624-watching-bun-bugs.md) leaves to the user's word, or changes that reports wait for the user's word;
  - removes a step at which a decision or the user's instructions have an Agent ask the user, such as before starting a run of `check.yml` on a branch.
- The acts that accepted decisions leave to an Agent, such as the GitHub release of a tag, the issues of a trial round in this repository, and runs of `net-tool.yml`, stay with it.
- Such a decision is reviewed as any other is. It stays `proposed`, with the line "Left for the user: <reason>" in its `## Open questions`, and with its `## Decision process` so far. So does a decision that its reviews leave for the user, as [The review](#the-review) has it. Neither an Agent nor its reviews decide a decision marked so.
- Work that depends on a decision left for the user stops until the user answers, and no code is written for the decision. Work that doesn't depend on it goes on.

### The review

- Before an Agent accepts or rejects a decision, a reviewer reads it: a fresh agent, not a fork of the drafter's session, or a person, that didn't draft it. An agent reviews on the drafter's model or on the review model that the user designates. The reviewer gets the decision, its record so far, the sources that it cites, and the code that it concerns, and not the drafter's conclusions beyond what the decision and its record say.
- The reviewer looks for what is wrong or missing: statements against their sources, failure modes, bounds, tests, conflicts with accepted decisions, and whether the record so far is complete. It marks the findings that it holds blocking, and says whether the decision is one that goes to Fable, below.
- The Agent resolves every finding: it changes the decision, or it declines the finding and says why.
  - A finding that a statement contradicts its source can't be declined: the statement changes, unless the Agent shows that the source says otherwise.
  - A blocking finding that the Agent declines goes to Fable, with the Agent's reason, and Fable's conclusion binds.
- Every change other than to wording or links is reviewed again, in a new round, so only wording and links change after the last round. Every round counts, whoever the reviewer is: a decision that still needs such a change after the third round stays `proposed`, left for the user. When the user sends such a decision back for more work, its rounds count from one again.
- A decision with no clear tradeoff, one that changes a security rule, and a breaking change go to the review model that the user designates, currently Fable. One goes when the drafter or a reviewer says that it is of such a kind, and the record says who said so and why.
  - Fable's conclusion binds, as before: the Agent makes every change that it asks for, or puts its reasons to Fable in a further round. A finding that Fable keeps is made, or the decision stays `proposed`, left for the user.
  - Once a decision goes to Fable, each of its later rounds is Fable's.
  - When Fable can't be reached, the decision waits for Fable, or for the user.

### The record

- Every decision whose file name's time is this decision's or later has a section `## Decision process`, after `## Impact` and before `## Implementation`, once it is accepted, superseded, or rejected, and while it is left for the user. It records, in the order they happened, with their dates:
  - what started the decision: the request, the finding, or the decision that called for it;
  - what was done to decide it: what was read, measured, or probed, with the commands, files, and runs, pointing at the evidence that holds the results;
  - each draft and its reviews: who reviewed it, on which model, what the reviewer was given, whether the decision goes to Fable and who said so, every finding, which ones were blocking, and what became of each, as the change that it made or the reason that it was declined;
  - every open question, the answer chosen, and why, or that there was none;
  - the acceptance or the rejection, in an entry that starts with "Accepted by the user", "Accepted by the Agent", "Rejected by the user", or "Rejected by the Agent", with its date, and that says on what: the user's words, quoted, with a translation when they aren't in English, or this decision;
  - what wasn't checked, or rests on a guess, and would change the decision if it turned out otherwise.
- A decision that the user accepts or rejects records its process too, with the user's words.
- A decision written before this one and accepted or rejected after it records its process too, in the same section. The gate can't tell such a decision, so it doesn't require the section there.
- The reasons and the grounds stay where the format puts them: the problem in `## Background`, measurements and sources in `## Evidence` or in `### Evidence` within `## Background`, the options and why they lost in `## Alternatives`, and the gains and costs in `## Impact`. `## Decision process` points at them instead of repeating them.
- Once a decision is accepted or rejected, dated entries may be added at the end of its `## Decision process`, each naming who added it, such as a later check of something that wasn't checked, without changing the entries before them. An entry that shows a recorded statement to be wrong is reported to the user, as an acceptance is. A finding that changes what the decision decides takes a new decision.
- `## Confirmation` stays in the decisions written before this one. Decisions from this one on have no `## Confirmation`.
- The last round's outcomes and the acceptance are written after the last review, so no reviewer reads them. Only wording and links change after that round, as [The review](#the-review) has it.

### Reports

- A commit that accepts or rejects a decision says so in its subject, and its body repeats the first words of the decision's acceptance or rejection entry, such as "Accepted by the Agent".
- The Agent's report to the user names:
  - each decision that it accepted or rejected, with a line on what it decides;
  - each decision left for the user, with the reason, and the work that waits on it.
- `grep -l "Accepted by the Agent" .agents/decisions/*.md` lists the decisions that Agents accepted under this decision.

### Statuses

- `proposed` means drafted and neither accepted nor rejected yet, or left for the user. `accepted` means accepted by the user, by an Agent under an earlier authorization, or by an Agent under this decision. Code is still written only for accepted decisions.

### The gate

- `bun run check:decisions` takes `## Decision process` as a section, which comes after `## Impact` and before `## Implementation` wherever it is.
- In every decision whose file name's time is this decision's or later, it:
  - requires the section once the decision is `accepted`, `superseded`, or `rejected`, and in a `proposed` one whose `## Open questions` holds "Left for the user:";
  - refuses `## Confirmation`, whatever the status.
- It checks the headings, and that line, only. Whether the record is complete is for the review.

### What this replaces

[Decision records](261112_035939-decision-records.md) stays accepted, and this decision comes first where they differ:

- in [File format](261112_035939-decision-records.md#file-format): the meanings of `proposed` and `accepted`, what it says of `## Confirmation`, and its list of sections, to which `## Decision process` is added;
- in [Lifecycle](261112_035939-decision-records.md#lifecycle): its first three points, on who accepts, on authorizations for a piece of work, and on the review of hard decisions during one; its point on what may change in an accepted decision, to which the dated entries of `## Decision process` are added; and its point that a rejected proposal may be deleted, which no longer holds for a committed one.

## Alternatives

- **Keep the user's confirmation, with an authorization for each piece of work.** The user asked to end it, and work would still stop at every decision outside an authorization.
- **Accept without a record of the process.** The user asked for the record. A later reader couldn't tell how a decision was reached, whether anyone but its drafter read it, or what a review found and what became of it.
- **Keep the record in `## Confirmation`.** Its name names one step, the acceptance, and the user asked for the whole process. The older records keep theirs.
- **Keep the record in commit messages, or in a log apart from the decisions.** A reader of a decision would find neither, and a commit message can't take a later entry. Code references the decision's file, so the record belongs in it.
- **Review only the hard decisions, as authorizations had it.** A decision would then be accepted with only its drafter having read it. The review stands in for the reading that the user's confirmation gave.
- **Let an Agent decline Fable's findings, or a reviewer's blocking ones, or take another reviewer when Fable can't be reached.** Each would widen what an Agent decides without the user: the earlier rule bound the Agent to Fable's conclusion, a declined blocking finding would get no second reading, and the one substitute reviewer so far was taken at the user's choice.
- **Let the drafter alone decide which decisions go to Fable.** A drafter that misjudged its own decision would keep it from Fable.
- **Leave the reviewer's model open.** The record would name it, but a reviewer on a lesser model could stand in for the user's reading.
- **Let an Agent decide every decision, this one and those on releases included.** An Agent could widen its own authority, and act in the user's name outside the repository, which the user's words don't grant.
- **Let an Agent decide a decision drafted by anyone.** The repository is public, so a decision drafted in a pull request from outside could be decided without the user.

## Impact

- Work no longer stops at decisions. The user reads them afterwards, in their records and in the Agent's reports, and can change any of them.
- The cost: [Decision records](261112_035939-decision-records.md#impact) accepted slower work so that "the architecture cannot be quietly changed by a single session". Under this decision, a session can change it, the hard constraints of `AGENTS.md` included, with a review and a record, and the user learns of it afterwards. Security rules and breaking changes go to Fable.
- The Agent added restrictions that the user's words don't name: the bounds of [Left for the user](#left-for-the-user), the three rounds, the review of every decision, and the waits for Fable. Each can make work stop for the user again. The Agent's report lists them, so that the user can strike any of them.
- Each decision costs a review, often more than one, and a longer record. The record's last entries go unreviewed.
- `AGENTS.md` changes with this decision: its section on decision records, step 2 of its development workflow, and its prohibitions. The gate and its tests change, as [The gate](#the-gate) says.
- The rules that leave an act to the user stay as they are, and so do those that leave an act to an Agent.
- The decisions written before this one keep their records as they are. [The decision on a chassis device's processes](261210_142909-chassis-processes.md), written before this one and accepted by the user after it, records its process in `## Decision process`.

## Decision process

- **2026-12-10, the start.** The user wrote the rule quoted in [Background](#background), in a message that also accepted [the decision on a chassis device's processes](261210_142909-chassis-processes.md), with its recommended answers, and asked for the defects that the Agent had reported to be fixed.
- **What the user's words settle, and what they leave.** They decide that an Agent may decide on its own, and that the record holds the process, the reasons, and the grounds. Everything else here is the Agent's reading, which this decision settles under its own rule: the review, which stands in for the user's reading; the bounds in [Left for the user](#left-for-the-user), so that an Agent can't widen its own authority; what the record holds; the reports; the section's name; and the gate.
- **The draft, 2026-12-10.** The Agent read [Decision records](261112_035939-decision-records.md), the `## Confirmation` sections of the decisions accepted under authorizations, `AGENTS.md`, and the gate, `scripts/check-decisions.ts`. It drafted this decision, the gate's change and its tests, and a summary for `AGENTS.md`. These were written while the decision was `proposed`, against step 2 of the workflow in `AGENTS.md`, and land only in the commit that accepts the decision. While the Agent worked, the user asked: "我那个允许自行决策的说明是不是也应该加到AGENTS.md当中?" ("shouldn't my statement allowing you to decide on your own go into AGENTS.md too?"). The summary went into the decision records, the workflow, and the prohibitions of `AGENTS.md`.
- **Round 1, 2026-12-10.** A fresh agent on Opus 5.5, the drafter's model, which didn't draft the decision, reviewed it. It was given the draft, the user's words, [Decision records](261112_035939-decision-records.md), the sections of `AGENTS.md` that the draft changes, the decisions that the draft links, and the gate. It found 14 points, three of them blocking:
  1. Blocking: "What this replaces" named three points of Lifecycle as two, and left out the list of sections. Corrected.
  2. Blocking: the review let the Agent decline Fable's findings, and take another reviewer when Fable can't be reached. That widened what an Agent decides without the user. Fable's conclusion binds again, and a decision waits for Fable or for the user. The Background now quotes the earlier rule in full.
  3. Blocking: the draft said `accepted` before its review and its record were complete. It went back to `proposed` until its rounds end, and this record lists them. The bound on changing this decision now lets a stricter rule pass without the user.
  4. The text went by the time of acceptance, and the gate by the time in the file name. Both now go by the file name, and a decision written earlier and decided later records its process too, unchecked.
  5. The bound on acts outside the repository was wider than its sources, which leave some acts to an Agent. It became a closed list with its sources, and the acts left to an Agent stay with it.
  6. The Background said that only the decisions accepted under authorizations recorded how they were accepted, and named only `### Evidence`. Corrected, with "outside an authorization".
  7. Nothing said what happens after acceptance. Dated entries may now be added, and a decision that the user changes or rejects is replaced.
  8. A decision left for the user looked like any draft. It now carries the line "Left for the user".
  9. Rejections left no record. A rejection is now reviewed and recorded as an acceptance is, kept as `rejected`, and the gate requires its record.
  10. Any decision could be accepted, also one from outside. Only those drafted in the user's sessions can be.
  11. The review had loose ends. The reviewer is now a fresh agent or a person, the record so far is reviewed, every change but wording and links is reviewed again, and a contradiction of a source can't be declined.
  12. The Impact left out the main cost. It now states it, and commits and reports name each decision that an Agent accepts or rejects.
  13. The gate's checks were unstated, and `## Confirmation` was allowed beside the new section. Both are now stated, with the section's place before `## Implementation`, and `## Confirmation` refused.
  14. Wording: "may accept", "Agent" defined, "grounds" for 依据, and the goal cited from Decision records.
- **To Fable.** The Agent sent the decision to Fable from round 2 on: it governs how every later decision is decided, and round 1 found that it had weakened the rule on Fable's reviews.
- **Round 2, 2026-12-10.** Fable, a fresh agent, was given the draft of round 1's outcome with its record, the user's words, [Decision records](261112_035939-decision-records.md), the sections of `AGENTS.md` as revised, the gate and its tests, and the decisions that the draft links. It ran the gate's tests, 23 passing, and the gate, which failed only because code referenced this decision while it was `proposed`. It found the grant faithful, and 16 points, four of them binding, with the verdict "accept with the required changes":
  1. Binding: the bound on releases misread its sources. They leave the word to the user, not the act; the Agent tags at the user's word, and the license decision says nothing of who changes it. The bound now forbids doing these "without the user's word", cites [After 1.0.0](261122_005312-first-formal-release.md#after-100) and [The day of the release](261122_005312-first-formal-release.md#the-day-of-the-release), and states the license bound as this decision's own, with its reason.
  2. Binding: "otherwise widens what an Agent may do" had no edge. The bound now names the sections of this decision that only the user loosens, and adding to what an Agent may decide.
  3. Binding: five gaps. An Agent neither accepts nor rejects a decision left for the user or drafted outside. A blocking finding that the Agent declines goes to Fable. The reviewer, as well as the drafter, can send a decision to Fable, and the record says who did. A decision's rounds after Fable's first are Fable's. Every round counts toward the three, and the count starts again when the user sends a decision back.
  4. Binding: the user wasn't told of the decisions left for them, and nothing said what happens to the work. The report now names them, with the work that waits. Work that depends on one stops, and other work goes on. The acceptance entry starts with fixed words that tell the user's acceptance from an Agent's, which `grep` finds.
  5. The final record is never reviewed. Stated, and only wording and links change after the last round.
  6. Statuses left out the decisions accepted under authorizations. Added.
  7. A decision written earlier and rejected later needs its record too. Added.
  8. A decision left for the user wasn't required to be reviewed, or to carry its record. Both are now required, and the gate checks the record.
  9. The summary in `AGENTS.md` differed from the decision in six places. It now follows the decision.
  10. The decision lacked `## Implementation`. Added at acceptance, with the gate's entry in the Implementation of [Decision records](261112_035939-decision-records.md#implementation).
  11. This record owed entries: the gate written while `proposed`, why the decision went to Fable, this round, the open questions, the acceptance, and what wasn't checked. The first four were added; the acceptance and what wasn't checked are written with the last round's outcomes.
  12. The gate fails in the working tree while the decision is `proposed`. The status, the gate, its tests, and `AGENTS.md` land in one commit, checked with `bun run check`.
  13. Two behaviors of the gate had no test: `## Confirmation` in a `proposed` decision, and `## Decision process` in one. Tests added.
  14. The reviewer's model had no floor. A reviewer agent now runs on the drafter's model or on Fable.
  15. Dated entries after acceptance didn't name who added them, and one that shows a statement wrong wasn't reported. Both are now required.
  16. "Third party" was undefined. It now means anyone outside `DreamZora/racku`.
- **Round 3, 2026-12-10.** Fable, a fresh agent, was given the draft of round 2's outcome with its record, the user's words, [Decision records](261112_035939-decision-records.md) with its updated Implementation, the sections of `AGENTS.md`, the gate and its tests, which it ran, 24 passing, and [the decision on a chassis device's processes](261210_142909-chassis-processes.md). It found round 2's findings satisfied, but for parts of 9 and 11, and six findings, none substantive, with the verdict "accept after the wording changes above":
  1. The sentence that cites the sources of the bound on releases still said that publishing and the repository's visibility wait for the user's word, where the user does both. Reworded as the sources have it.
  2. `AGENTS.md` left out "or of a decision that replaces them" from the first bound. Added.
  3. The prohibition in `AGENTS.md` read three ways. Split in two, as Fable worded it.
  4. This record lacked the entry on what wasn't checked, and said "Added" of entries still to come. The entry is below, and item 11 of round 2 says what was added when.
  5. Round 1's blocking findings weren't marked. Marked, from that reviewer's report.
  6. The acceptance can't rest on this decision alone, since Decision records' Lifecycle is the rule in force until it is accepted. The entry below rests on the user's words.
- **Open questions:** none.
- **Not checked:**
  - Nothing checks that a record is complete, that a reviewer was fresh, or which model it ran on. The gate checks headings and one line only, so these rest on the review and on the record's own statements.
  - No test holds the summary in `AGENTS.md` to this decision.
  - The user hasn't seen the restrictions that the Agent added: the bounds of [Left for the user](#left-for-the-user), the three rounds, the review of every decision, and the waits for Fable. Each can make work stop for the user again. The decision rests on the user's words for the grant and the record only, and the Agent's report lists the rest, for the user to strike.
- **Accepted by the Agent, 2026-12-10**, on the user's words of that day, quoted in [Background](#background), which grant that an Agent decides on its own and require the record in full, after round 3, whose verdict was "accept after the wording changes above"; the Agent made those changes. The rest of the decision is the Agent's reading, which the Agent's report lists for the user.

## Implementation

- `scripts/check-decisions.ts`: `PROCESS_RECORDED_FROM` holds this decision's time. `checkRecord()` places `## Decision process` after `## Impact` and before `## Implementation`, and in the decisions from that time on requires it once they are decided, or while `leftForTheUser()` finds "Left for the user:" in their `## Open questions`, and refuses `## Confirmation`.
- `test/check-decisions.test.ts`: the tests that cite [The gate](#the-gate).
- `AGENTS.md`: under "Decision records", the format, who accepts with its points, the editing rules, and the check; step 2 of "Development workflow"; and "Prohibitions".
- [Decision records](261112_035939-decision-records.md#implementation) lists what the gate checks, this decision's rules included.
