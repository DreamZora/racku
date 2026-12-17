# Decision: When the user doesn't answer a question in time, the Agent chooses what it holds most suitable

Status: accepted

## Background

- [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md) leaves some decisions to the user, by [Left for the user](261210_204253-agents-accept-decisions.md#left-for-the-user), and work that depends on one stops until the user answers. Decisions and the user's instructions also have the Agent ask the user before some acts, such as a run of `check.yml` on a branch, by `AGENTS.md`'s development workflow.
- Such questions waited for days. [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md) was left for the user on 2026-12-11, and its work waited until the user accepted it on 2026-12-16. In its reports of 2026-12-16, the Agent asked whether to push `chassis-form` and run `check.yml` on it; the user's answer that day named the push and a merge into `main`, but not `check.yml`.
- On 2026-12-16 the user wrote: "后面如果你提出需要我决定的没有及时回复的话, 你可选择自己认为最合适的, Write this rule into AGENTS.md with English." ("From now on, if something that you raise for me to decide gets no timely answer from me, you may choose what you consider most suitable. Write this rule into AGENTS.md, in English.")

## Decision

- When the Agent has put a question to the user, such as a decision left for the user or an act that waits for the user's word, and the user hasn't answered it in time, by the time the work needs the answer, the Agent may choose the answer that it holds most suitable, and go on.
- A decision drafted outside the user's sessions, such as in a pull request from outside, isn't a question that the Agent raised. It stays the user's, as [Who accepts](261210_204253-agents-accept-decisions.md#who-accepts) has it.
- The Agent records each such choice in full, as the user's words of 2026-12-10, which [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#background) quotes, require: the question and when it was put, that no answer came by the time the work needed it, the options, the choice, and the reasons.
  - For a decision, the record is an entry of its `## Decision process` that cites this decision, and that starts "Accepted by the Agent" or "Rejected by the Agent" when the choice decides it.
  - For an act, it is the commit, or the record that the act leaves, and the Agent's report.
- The Agent's next report to the user names each such choice, with a line on what it chose and why.
- The user's word still comes first: an answer that comes later replaces the Agent's choice, as [Who accepts](261210_204253-agents-accept-decisions.md#who-accepts) has it for any decision.
- [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md) stays accepted, and this decision comes first where they differ, in [Left for the user](261210_204253-agents-accept-decisions.md#left-for-the-user): its point that neither an Agent nor its reviews decide a decision marked so, and its point that work that depends on one stops until the user answers. Both now hold until the answer is late.

## Alternatives

- **Keep the wait.** Work that depends on a question would stop until the user answers, which took five days for [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md). The user asked to end it.
- **A fixed wait, such as a day.** The user named none. The work, not the clock, shows when an answer is late: a question whose work can go on elsewhere can wait longer than one that stops all of it.
- **Leave out the acts that [Left for the user](261210_204253-agents-accept-decisions.md#left-for-the-user) names**, such as a tag, a published package, or a report outside the repository. The user's words name no exception, so this decision makes none. The most suitable choice weighs what can't be undone, and the record and the report say how.

## Impact

- Work no longer stops for days at a question. The user reads the Agent's choices afterwards, in the records and the reports, and can change any of them.
- The rule reaches every question that the Agent puts to the user, the acts of [Left for the user](261210_204253-agents-accept-decisions.md#left-for-the-user) included: a tag, a published package, the repository's visibility, the license, a report outside the repository, and a run of `check.yml` on a branch. The Agent still asks first; only the wait ends.
- `AGENTS.md` changes: the point "Left for the user" under "Decision records", step 2 of "Development workflow", and "Prohibitions".
- The gate doesn't change. A decision that the Agent decides under this rule loses its line "Left for the user:" in `## Open questions`, as any decided decision does.
- No code, test, or user documentation changes.

## Decision process

- **2026-12-16, the start.** In a message that also accepted [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md), "Agree for P4.", the user wrote the rule that [Background](#background) quotes, and asked for it in `AGENTS.md`, in English.
- **What the user's words settle, and what they leave.** They settle that the Agent, when the user doesn't answer in time a question that the Agent raised, may choose what it holds most suitable, and that the rule goes into `AGENTS.md`. The rest is the Agent's reading, which its report lists for the user to strike:
  - "In time" is read as by the time the work needs the answer, since the user named no length of time.
  - The record and the report of each choice come from the user's words of 2026-12-10, which require the decision process, its reasons, and its grounds in full, and from [Reports](261210_204253-agents-accept-decisions.md#reports).
  - A decision drafted outside the user's sessions stays the user's: the Agent didn't raise it, and [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#alternatives) kept it from Agents because the repository is public.
  - This decision comes first over [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md) where they differ, and doesn't replace it, although [Who accepts](261210_204253-agents-accept-decisions.md#who-accepts) has a decision that the user changes replaced, and the old one superseded. The user's words change two points of one section; that decision took the same way with [Decision records](261112_035939-decision-records.md#lifecycle), which it changed in several points and left accepted. The rest of it, and the references to it in the gate, its tests, and `AGENTS.md`, stay as they are.
- **The draft, 2026-12-16.** The Agent, on Opus 5.5, read [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md), [Decision records](261112_035939-decision-records.md#lifecycle), and the sections of `AGENTS.md` that it changes, and wrote this decision and those changes.
- **No review.** The user decided the rule, in their own words. The rest restates rules in force, or reads the user's words, as the entry above says. No reviewer read it.
- **Open questions:** none.
- **Not checked:** whether each choice is recorded and reported rests on the Agent. The gate checks headings and one line only.
- **Accepted by the user, 2026-12-16**, in the words that [Background](#background) quotes, which state the rule and ask for it in `AGENTS.md`.

## Implementation

- `AGENTS.md`: the point "When the user doesn't answer in time" under "Decision records", step 2 of "Development workflow", and "Prohibitions".
