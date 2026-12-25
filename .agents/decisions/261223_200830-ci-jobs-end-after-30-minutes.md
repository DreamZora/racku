# Decision: Each CI job ends after 30 minutes instead of 20, and macOS's chassis pass stays in its job

Status: superseded — replaced by [Each CI job ends after 45 minutes, a job whose time passes 35 on main gets a decision, and macOS's chassis pass stays in its job](261224_201424-ci-jobs-end-after-45-minutes.md)

## Background

- [The chassis passes run in CI jobs of their own](261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs) gives `check.yml` seven jobs, and ends each after 20 minutes. When macOS's job passes 15 minutes on `main`, its pass moves to a job of its own, and another job that passes them gets a decision.
- In the last two runs on `main`, 51539542630, at `e2b49ce`, and 51543427950, at `1c9d59a`, macOS's job took 18 min 54 s and 16 min 39 s, of which `bun test` took 12 min 20 s and 10 min 43 s, and the pass 6 min 18 s and 5 min 40 s. "Linux, chassis" took 14 min 11 s and 13 min 42 s, and "Linux" 16 min 10 s and 16 min 37 s.
- The next change to land, [contracts that move between devices](261223_033214-contracts-that-move-between-devices.md), brings more than 240 tests. On the Agent's workstation, they make the suite 15% longer, 752 s instead of 652 s, the chassis pass 44%, 494 s instead of 342 s, and the alternating pass 41%, 468 s instead of 332 s. By that, macOS's job takes 21 to 23 and a half minutes, so that GitHub ends it before its pass does. "Linux, chassis" takes 19 and a half to 20, and can be ended too, and "Linux" 18 and a half to 19.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since CI has to run every check to its end on each system; and maintainability, since a right change must not fail for the number of its tests.

## Decision

- **Each of the seven jobs ends after 30 minutes.** The jobs and their steps stay as they are, macOS's pass included.
- **A job whose time passes 25 minutes on `main` gets a decision**, macOS's too.

Why:

- The bound is there for a job that hangs. It has to lie well above the time of one that doesn't, on the slowest runner.
- One macOS job needs one runner. On 2026-12-23, it got none at first in four of the seven runs of `check.yml`, 51430539769, 51446205998, 51481415711, and 51487486926, and none the second time either in the first of them. GitHub cancelled it each time after 15 minutes. With two macOS jobs, a run fails when either gets none.

A job that hangs now ends 10 minutes later. A runner that never comes leaves its job as now.

`test/test-chassis.test.ts` holds the bound of each job.

### What this comes first over

- Over "ends after 20 minutes", and the point on 15 minutes, in [Jobs](261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs), "after 20 minutes" in [Failure modes and tests](261222_235446-chassis-passes-in-jobs-of-their-own.md#failure-modes-and-tests), and "When it no longer does, its pass moves" in [Alternatives](261222_235446-chassis-passes-in-jobs-of-their-own.md#alternatives) of the decision on the jobs of the passes.
- Over the last point of [Impact](261211_024803-chassis-parity-in-ci.md#impact) of [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md), "If a job's measured time passes 15 of its 20 minutes, a decision moves its passes to jobs of their own, or splits them": a job gets its decision at 25 of its 30 minutes, and that decision may do something else.

## Alternatives

- **Move macOS's pass to a job of its own**, as that decision has it. It needs a second macOS runner, and leaves "Linux, chassis" near the bound.
- **Split the suite, or a pass, over more jobs**, by `bun test --shard` or by lists of files. Each job then ends sooner. But the jobs no longer say what they check, and a split of macOS's job needs a second runner too.
- **Make the tests faster.** It is worth doing by itself. But each change adds tests, so a bound near the time of the longest job fails a right change sooner or later.
- **No bound but GitHub's**, 6 hours. A job that hangs would hold a macOS runner so long.

## Impact

- `check.yml`; its test; `AGENTS.md`, which names the decisions on CI; and the Implementation sections that name the bound, of that decision, of the one on the passes, and of those on [the systems that CI checks](261118_015210-ci-with-windows.md#implementation) and on [the Bun versions](261119_054816-versions-and-bun.md#implementation).
- A run on `main` takes 21 to 23 and a half minutes instead of 17 to 19, besides the wait for a macOS runner.
- Another change of that size would take macOS's job to 25 minutes or past them, and so to a decision, but not past 30.
- The repository is public, and GitHub billed none of its minutes, by [that decision's Impact](261222_235446-chassis-passes-in-jobs-of-their-own.md#impact).

## Decision process

- **Start**, 2026-12-23: before the landing of the build of the decision on contracts that move, the Agent, on Opus 5.6, read the times of the jobs of the last run on `main`, 51487486926, with `gh run view`, and compared the times of the suite and of the passes without that build, at `294fc92`, and with it, at `ed11d44`. Each time is the sum of those that `bun test` gave for its files, spread over six checkouts for the suite and three for each pass, which ran at once, with Bun 1.4.4 on Linux.
- **Draft**, 2026-12-23, by the Agent, with its change of `check.yml` and of the test in a scratch worktree, `b626055` on `9e9fb76`.
- **Round 1**, 2026-12-23, by a fresh agent on Opus 5.6, the drafter's model, which got the draft, its sources, the code, that change, and the logs of the runs on the workstation, and not the Agent's conclusions. It read the runs with `gh`, and in a copy of its own, with the draft marked accepted, ran the type check, the linter, both gates, and the 23 tests of `test/test-chassis.test.ts` and `test/bun-version.test.ts`, without a failure; with any one of the seven bounds set back to 20, or removed, the test failed. Its verdict: accept after changes of wording and of the build only, without a further round, since no rule, bound, or conclusion changes; not to Fable, and not left for the user. All eight findings were made:
  - 1, blocking: [What this comes first over](#what-this-comes-first-over) missed the last point of the parity decision's Impact, so that two accepted decisions would name different times at which a job gets a decision.
  - 2 and 3, statements against their sources: macOS's job took 18 min 14 s, not 18 min 11 s, which left out its last step; and in run 51430539769 it got no runner the second time either. The four runs of the day give the stronger ground. The Agent read all five again with `gh`.
  - 4: the figures of the workstation lacked their commits; one of the two passes had been given for both; and the record didn't say what wasn't checked. The times are now those of `b560533`, whose code and tests are `main`'s, and of `442c70e`, the build of the decision on contracts that move that goes to its last review, measured the same way.
  - 5: `--shard` needs no list to be kept.
  - 6: nothing said how soon the jobs reach the new bound. [Impact](#impact) says it.
  - 7: Impact didn't name the records that change.
  - 8: the draft links the decision on contracts that move, which wasn't committed. That one is committed first, and both reach `main` in one push.
- **Figures renewed**, 2026-12-24, by the Agent, since the build of the decision on contracts that move had changed in its last reviews, and two more runs of `main` had come: those of [Background](#background), and what [Impact](#impact) says by them. The runs were read with `gh`. The times of the workstation are those of `main` at `1c9d59a`, and of that build, `7c1a302`, measured as before. A job's time is projected by the growth of the suite and of the passes in it.
- **Round 2**, 2026-12-24, of the renewed figures, by a fresh agent on Opus 5.6, which reviewed the decision on contracts that move in the same session, and got the draft, its record and sources, the code, the change, and the logs of the runs on the workstation, and not the Agent's conclusions. It read the last two runs on `main` with `gh`, and the seven of 2026-12-23, and worked the projections out again. Its verdict: accept; not to Fable. Its two findings, neither blocking, were made: "229 tests" would go stale with the next test of that change, and so says "about" now; and the text that the Agent had prepared for the acceptance still counted four of five runs without a runner, where the draft counts four of seven.
- **Before the landing**, 2026-12-24, by the Agent: that change brings 273 tests by now, and two more runs on `main` had come, 51670332557, at `536cdc2`, and 51682398773, at `ad4eaf0`, in which macOS's job took 18 min 5 s and 18 min 22 s. Measured as before, one gate right after the other, the build of that change makes the suite 22% longer, 785 s instead of 643 s at `ad4eaf0`, the chassis pass 51%, 520 s instead of 345 s, and the alternating pass 47%, 494 s instead of 336 s. By that, macOS's job takes about 24 minutes, and "Linux, chassis" 20 to 23. Both stay below the 25 minutes at which a job gets a decision, so nothing of this one changes.
- **To Fable:** no, by the Agent's judgment as by the reviewers': a job that hangs ends 10 minutes later, against runs that fail for want of a second macOS runner; no security rule changes, and nothing that users see does.
- **Left for the user:** no. It doesn't change who accepts decisions, their review, or their record, and a run of `check.yml` on a branch waits for the user's word as before.
- **Open questions:** none.
- **Not checked:** the times of the jobs with the next change, which are a projection from the workstation's to GitHub's runners. Two gates of nearly the same build differed there by 8%, and the macOS job of the last two runs by 13%.
- **Accepted by the Agent, 2026-12-24**, by [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#who-accepts), after round 2, whose reviewer accepted it, with two findings on the wording. The grounds: the next change takes macOS's job past 20 minutes, and a second macOS job would fail more runs than it saves, since GitHub gave the one of today no runner at first in four of the seven runs of 2026-12-23.

## Implementation

- Built on 2026-12-24: `timeout-minutes: 30` in each of the seven jobs of `.github/workflows/check.yml`, and `test/test-chassis.test.ts`, whose `describe` "CI" holds each job to it.
