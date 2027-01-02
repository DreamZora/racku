# Decision: Each CI job runs the suite or one pass, macOS's chassis pass and Linux's alternating pass included, and still ends after 45 minutes

Status: accepted

## Background

- By [Each CI job ends after 45 minutes, a job whose time passes 35 on main gets a decision, and macOS's chassis pass stays in its job](261224_201424-ci-jobs-end-after-45-minutes.md), a job whose time passes 35 minutes on `main` gets a decision. macOS's did in run 52295711929, at `9c2a4bf`: it took 35 min 31 s, 18.5 minutes of it for `bun test`, and 16.6 for the chassis pass.
- Two of the seven jobs run more than one of the suite and the passes. They grew the most in four days, by 17 and 15 minutes. Windows's two grew by 10 and 9, and the other three by 1 to 6:

  | Run | On | macOS, both | Linux, chassis, both passes | The longest of the other five |
  |---|---|---|---|---|
  | 51682398773 | 2026-12-24 | 18.4 min | 15.5 min | 15.3 min, Linux with the latest Bun |
  | 51814543203 | 2026-12-25 | 26.6 | 26.2 | 18.6, Windows |
  | 52117653493 | 2026-12-27 | 32.8 | 31.4 | 20.5, Windows |
  | 52295711929 | 2026-12-28 | 35.5 | 30.2 | 22.3, Windows |

- A job whose tests fail can take longer than one whose tests pass, when they fail after long waits: 1.65 times as long in a case on Windows, by [that decision](261224_201424-ci-jobs-end-after-45-minutes.md#background). macOS's would then take 59 minutes, and its bound of 45 would end it before its last tests ran.
- [Connected racks](261226_183908-connected-racks.md) come next, with tests in both forms.
- Three decisions kept macOS's pass in its job, that one the last of them, since a run fails when a macOS job gets no runner, and two jobs need two. That still happens: GitHub cancels such a job after 15 minutes, and its notice names "capacity constraints" on "macOS arm64 runners". Of the 28 runs from 2026-12-24 on, by GitHub's clock, that had ended when this was written, the job got none at first in 13. A second attempt runs again only the jobs that failed. Of 11 of them, 10 got a runner.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since CI has to run every check to its end on each system; and maintainability, since a change waits for the longest job.

## Decision

- **`check.yml` has nine jobs, each with one run of tests:** the suite, or one pass. macOS's chassis pass and Linux's alternating pass get jobs of their own:

  | Job | Runner | Bun | Steps after the install |
  |---|---|---|---|
  | Linux | `ubuntu-latest` | the minimum | `bun run check`, then [the tests that need settings of the system](261226_221627-listener-handover.md#tests) |
  | Linux, chassis | `ubuntu-latest` | the minimum | `bun run test:chassis` |
  | **Linux, alternating** | `ubuntu-latest` | the minimum | `bun run test:chassis --alternate` |
  | macOS | `macos-latest` | the minimum | `bun test` |
  | **macOS, chassis** | `macos-latest` | the minimum | `bun run test:chassis` |
  | Windows | `windows-latest` | the minimum | `bun test` |
  | Windows, chassis | `windows-latest` | the minimum | `bun run test:chassis` |
  | Linux, latest Bun | `ubuntu-latest` | the latest release | `bun test` |
  | Linux, latest Bun, chassis | `ubuntu-latest` | the latest release | `bun run test:chassis` |

- **Each job still ends after 45 minutes, and one whose time passes 35 on `main` gets a decision.** By the last run, the longest one is Windows's, with 22 minutes. At 1.65 times its time, a job of up to 27 minutes ends within the bound. A longer one whose tests fail so can end before its last tests ran, and its log then has the failures up to there.
- **A macOS job that got no runner runs again** with the others that failed, as so far: `gh run rerun <run> --failed`.

Why two macOS jobs now:

- Of the runs, 46% need a second attempt now. With two jobs, as many will when the two of a run always share their luck, and 71% when each has its own.
- But each attempt is shorter. By the times of the last run, waits for runners aside, a run that needs no second one ends after 22 minutes instead of 36, and one that does after 41 instead of 66, since that one repeats 19 minutes at most, not 36. By these shares, that makes 31 to 36 minutes on average, instead of 50.
- When the earlier decisions were made, macOS's job lay well within the bound that they gave it. Now a second job keeps it there, with room.

### What this replaces, and what it comes first over

- It replaces [the decision of 2026-12-24](261224_201424-ci-jobs-end-after-45-minutes.md): it keeps both of its times, and moves macOS's pass, which that one kept.
- It comes first over these statements of [the decision on the jobs of the passes](261222_235446-chassis-passes-in-jobs-of-their-own.md):
  - "seven jobs", the table, and the points on a second step and on macOS's pass in [Jobs](261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs). The Linux job alone still has a second step, with the same condition;
  - as the replaced decision did, "ends after 20 minutes" and the points on 15 minutes there, and "after 20 minutes" in [Failure modes and tests](261222_235446-chassis-passes-in-jobs-of-their-own.md#failure-modes-and-tests);
  - "a job of the passes has the form in its name" and "but for macOS's job, whose steps say it" there: now the name of each job says what it runs, and "Linux, alternating" names its pass.
- As the replaced decision did, it comes first over the last point of [Impact](261211_024803-chassis-parity-in-ci.md#impact) of [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md), on 15 of 20 minutes: a job gets its decision at 35 of its 45, and that decision may do something else.

## Alternatives

- **Raise the bound to 60 minutes, and the line to 50.** It changes two numbers. But each run on `main` then takes 36 minutes and more, once it has its runner, and a release waits for it. And a third time within a week the answer would be a longer job.
- **Move macOS's pass alone.** "Linux, chassis" took up to 32 minutes, and would get the next decision within a few changes.
- **Run a job's two steps at once.** The decision of 2026-12-24 declined it: macOS's runner has three cores, and a test can run out of time beside others.
- **Split the suite, or a pass, over jobs,** by `bun test --shard`. No single run needs it yet. It is what is left once one passes 35 minutes by itself.
- **Give one of macOS's jobs an Intel runner,** such as `macos-26-intel`. The arm64 ones are those that GitHub is short of, so it may give these sooner. But [racku supports macOS on Apple silicon only](../../README.md#requirements), so that job would check a system that racku doesn't promise. And nobody has measured how soon those runners come, nor how long the tests take there.
- **Run the chassis pass on Linux and Windows only.** macOS starts, groups, and ends child processes in ways of its own, and nothing else in CI runs the rack's suites with `chassis` devices there.
- **Shorten the tests.** `test/changes.test.ts` alone takes 6 of the 16.6 minutes of macOS's pass. That is worth a change of its own, which this decision doesn't need.

## Impact

- `check.yml`, its two tests, `AGENTS.md`, and the Implementation sections that name the jobs or the bound.
- A run on `main` ends after about 22 minutes instead of 36, once its macOS jobs have their runners. More runs can need a second attempt, which repeats only the jobs that got no runner.
- This holds for a while only. Windows's suite is the longest now, and grew from 12 to 22 minutes in these four days, in which the builds of many decisions came. After five more such days it would pass 35, and the decision that is due then has the suite to split.
- Two more jobs set up, check out, and install, which took 4 to 6 seconds on Linux and 12 to 20 on macOS in the four runs above. The repository is public, and GitHub bills none of its minutes. Of the 20 jobs that it runs at once for a free account, and the 5 on macOS, a run takes nine and two, and one of `net-tool.yml` beside it three and one.

## Decision process

- **Start,** 2026-12-28: run 52295711929 on `main`, whose macOS job passed 35 minutes. It also failed, by a test that expected one of two starts that run side by side to fail first; the test is corrected in `1e6ba37`, and has nothing to do with the job's time.
- **Read and measured,** that day, by the Agent, on Opus 5.6: with `gh api`, the macOS job of each attempt of the 28 runs of `check.yml` from 2026-12-24 on that had ended, its wait, its time, and its steps' times, and the longest other job of each; with `gh run view`, every test step of the last five runs; and the log of that macOS job, for the time of each test file.
- **Draft,** that day, by the Agent, with its change of `check.yml`, of the two tests, and of the records in a scratch worktree on `1e6ba37`.
- **Round 1,** that day, by a fresh agent on Opus 5.6, the drafter's model, which got the draft, its record and sources, the change, and the data read from GitHub, and not the Agent's conclusions. It worked every figure out again, ran the two test files and both gates in a copy marked accepted, without a failure, and broke the jobs in 14 ways, each of which a test noticed. Its verdict: accept with changes, and not to Fable. Two of its twelve findings were blocking, and all were made:
  - 1, blocking: the draft left out what the replaced decision came first over, so that accepted decisions would have named 15 of 20 minutes again. [What this replaces](#what-this-replaces-and-what-it-comes-first-over) has that list, and the statement on macOS's job in the failure modes besides.
  - 2, blocking: it didn't answer why the earlier decisions had declined a second macOS job, took it for new that a second attempt repeats only what failed, which it did before, and didn't say how many runs will need one. "Why two macOS jobs now" weighs it, with the times of the last run.
  - 3 to 8, statements against their sources: which runs the 28 are; the times of Windows's job, 22.3 minutes and not 21.8, and those of the other runs, which were missing; how much each job grew; that a job whose tests fail can take longer, and doesn't always, and that 45 minutes hold jobs of up to 27 at that rate; what connected racks say of their tests; and the seconds that an install takes.
  - 9: the Intel runners, which the replaced decision had left open, weren't weighed. They are.
  - 10: it didn't say how long this holds. [Impact](#impact) does.
  - 11: three more records and `AGENTS.md` named the old jobs, or the replaced decision, where they mean the one in force. They name this one now.
  - 12: the record lacked its later entries.
- **Round 2,** that day, by the same agent, on the changes and their sources, with the question whether any statement of an accepted decision on the jobs, their steps, or their bounds was left without an owner. It searched the 105 accepted decisions for them, held each figure and each quote to its source, and ran both gates and the two test files in a copy marked accepted, without a failure. Its verdict: accept, with nothing blocking, no third round, and not to Fable. Its eight findings were of wording, and all were made:
  - 1: one statement was left without an owner, that a job of the passes has the form in its name.
  - 2 to 5, against their sources: the seconds are those of every step beside the tests; the draft had given no share of the runs with two jobs; 46% is as many as now, and not more; and the 28 runs are those that had ended.
  - 6 and 7, clearer: that a second job isn't the only way, and which jobs a second attempt repeats.
  - 8: racku supports macOS on Apple silicon only, the better reason against an Intel runner.
- **To Fable:** no, by the Agent's judgment as by the reviewer's in both rounds: the tradeoff is measured, no security rule changes, and nothing that users see does.
- **Left for the user:** no. It doesn't change who accepts decisions, their review, or their record, and a run of `check.yml` on a branch waits for the user's word as before.
- **Open questions:** none.
- **Not checked:** a run with the nine jobs, the first of which comes with the push that brings them to `main`; whether two macOS jobs that ask at once get their runners together, or one without the other; and how soon and how fast the Intel runners are.
- **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-28, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). It was drafted in the user's sessions, and nothing in it is left for the user. It follows round 2, whose reviewer accepted it with changes of wording, which were made. The grounds: macOS's job passed the 35 minutes from which a job gets a decision, and its bound would end it before its last tests ran if they failed after long waits; connected racks add to both forms; and by the times of the last run, two macOS jobs end a run sooner, with a second attempt as without one, though more runs can need one.

## Implementation

- Built on 2026-12-28: the jobs `linux-alternating` and `macos-chassis` in `.github/workflows/check.yml`, whose passes ran as second steps of `linux-chassis` and `macos` before. The step of `linux` for the tests that need settings of the system keeps its condition.
- `test/bun-version.test.ts` holds the nine jobs to their names, runners, and Bun versions, and the `describe` "CI" of `test/test-chassis.test.ts` to their steps, conditions, and bounds.
- The first run on `main` in which all nine jobs passed is 53250604376, on `0aec2ef`, on 2027-01-01, at its first attempt. Windows took 22.6 minutes, macOS 18.5, Linux 16.1, and 16.8 with the latest Bun, and the five passes took 11.2 to 14.8. So no job comes near the 35 minutes past which one gets a decision. Of the two runs with nine jobs before it, 52324096191 got no runner for macOS, and 52342306731 found a test wrong there, which `8418880` corrects.
