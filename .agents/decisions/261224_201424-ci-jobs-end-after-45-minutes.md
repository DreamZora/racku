# Decision: Each CI job ends after 45 minutes, a job whose time passes 35 on main gets a decision, and macOS's chassis pass stays in its job

Status: superseded — replaced by [Each CI job runs the suite or one pass, macOS's chassis pass and Linux's alternating pass included, and still ends after 45 minutes](261228_064558-one-run-of-tests-per-ci-job.md)

## Background

- By [Each CI job ends after 30 minutes instead of 20, and macOS's chassis pass stays in its job](261223_200830-ci-jobs-end-after-30-minutes.md), a job whose time passes 25 minutes on `main` gets a decision. macOS's job did in run 51718145207, at `d87d066`, the first on `main` in which it ran to its end with the tests of [contracts that move between devices](261223_033214-contracts-that-move-between-devices.md): it took 26 min 4 s, 14 min 57 s of it for `bun test` and 10 min 50 s for the pass.
- That run had Bun 1.4.4. `main` requires Bun 1.5.0 since `43201b7`. With it, macOS's job took 21 min 31 s in run 51718207722, on the branch of that change, and 24 min 41 s in run 51722367271, on `main`: `bun test` took 13 min 8 s and 13 min 18 s of these, and the pass 8 min 8 s and 11 min 9 s. On the Agent's workstation, the suite and both passes take 9% less time with Bun 1.5.0 than with 1.4.4.
- The next build, by which a device whose provider is down starts again once that provider runs, still waits for its decision. It makes the suite 6% longer there, the chassis pass 11%, and the alternating pass 10%. By that and by the two runs with Bun 1.5.0, macOS's job will take 23 to 27 minutes, and "Linux, chassis", which took 22 min 7 s and 22 min 12 s in them, about 24 and a half. The other five jobs took 10 to 17.
- The last 40 runs of `check.yml`, back to 2026-11-21, ran 205 jobs, and the bound ended one of them, 15 minutes then: Windows's in run 49995357311. It didn't hang. 17 of its tests failed, some of them only after long waits, and its last test files never ran. Nearly the same suite took 15 min 40 s with 15 failures, in the probe run 50015103905, and 9 min 28 s once they passed, in 50053102439: 1.65 times as long.
- No few tests hold the time. In run 51718207722, 151 of the 2,761 tests that passed in macOS's suite made up half of its time, and 137 of the 880 of its pass half of that one's. The slowest three, of 10 s each, wait for time limits that they test.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since CI has to run every check to its end on each system; and maintainability, since a right change must not fail for the number of its tests.

## Decision

- **Each of the seven jobs of `check.yml` ends after 45 minutes.** The jobs and their steps stay as they are, macOS's pass included.
- **A job whose time passes 35 minutes on `main` gets a decision**, macOS's too.

Why:

- The bound is there for a job that hangs. It has to lie well above the time of one that doesn't, on the slowest runner. 30 minutes were 1.15 times the longest time so far, and 45 are 1.7 times.
- It has to hold a job whose tests fail, too, so that a run shows every failure. At 1.65 times its time, as on Windows, a macOS job of 27 minutes takes 44.
- One bound holds for all seven, so that none needs a figure of its own, as in [Jobs](261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs).
- With the same tests and the same Bun, macOS's job took 3 minutes longer in one run than in another, almost all of it in the pass. So far, 5 minutes lay between the time from which a job gets a decision and the bound, which leaves too little for that and for the tests of the next change. Now 10 do.
- One macOS job needs one runner. Of the fourteen runs of `check.yml` that began from 2026-12-23 on, and had ended when this was written, GitHub gave macOS's job none at first in six, and cancelled it after 15 minutes; of the 26 runs before them, back to 2026-11-21, in one. With two macOS jobs, a run fails when either gets none.

A job that hangs now ends 15 minutes later. A runner that never comes leaves its job as now.

`test/test-chassis.test.ts` holds the bound of each job.

### What this replaces, and what it comes first over

- It replaces [the decision of 2026-12-23](261223_200830-ci-jobs-end-after-30-minutes.md): it changes both of its times, and keeps the jobs as they are, as that one did.
- So it comes first, as that one did, over "ends after 20 minutes", and the point on 15 minutes, in [Jobs](261222_235446-chassis-passes-in-jobs-of-their-own.md#jobs), "after 20 minutes" in [Failure modes and tests](261222_235446-chassis-passes-in-jobs-of-their-own.md#failure-modes-and-tests), and "When it no longer does, its pass moves" in [Alternatives](261222_235446-chassis-passes-in-jobs-of-their-own.md#alternatives) of the decision on the jobs of the passes; and over the last point of [Impact](261211_024803-chassis-parity-in-ci.md#impact) of [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md), "If a job's measured time passes 15 of its 20 minutes, a decision moves its passes to jobs of their own, or splits them": a job gets its decision at 35 of its 45 minutes, and that decision may do something else.

## Alternatives

- **Move macOS's pass to a job of its own.** It needs a second macOS runner, and lately GitHub often hasn't given one. Its Intel runners, such as `macos-26-intel`, are other machines, with [four cores](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), and whether it gives those sooner isn't known.
- **Run the two steps of macOS's job at once, in two checkouts of one job.** It needs no second runner, and the job could take little longer than its suite alone, which nobody measured. But that runner has three cores, and a test can run out of time beside others. One did even alone, on Windows, in run 51712674450: it took 5.19 s, and bun:test allowed it 5, until `baddbad` gave it 15. A run that fails for that costs more than a longer one. `bun test --parallel` isn't a way either, by [the Alternatives](261211_024803-chassis-parity-in-ci.md#alternatives) of the decision on the passes: its workers would remove `test/fixtures/.rack` under each other.
- **Split the suite, or a pass, over more jobs**, by `bun test --shard` or by lists of files. The jobs would no longer say what they check, and a split of macOS's job needs a second runner too.
- **A bound on each step**, by a step's `timeout-minutes`, which ends that step only. When macOS's suite hung, its pass would still run. But no job hung in those 40 runs, and nine steps would each need the figure.
- **Shorten the tests.** It is worth doing by itself, but it would take many of them, as [Background](#background) says, and each change adds more.
- **Leave out of macOS's pass the tests whose subject no system changes**, such as those of `test/changes.test.ts`, which took 37 to 45% of it in the last three runs. The pass is there to show where `chassis` devices behave otherwise than the tests expect, and which of that comes from the system isn't known before.
- **60 minutes**, twice the bound of now, or **no bound but GitHub's**, 6 hours. A job that hangs would hold a macOS runner so long, and nothing needs it yet.

## Impact

- `check.yml`; its test; `AGENTS.md`, which names the decisions on CI; and the Implementation sections that name the bound, of the decisions on [the passes](261211_024803-chassis-parity-in-ci.md#implementation), on [their jobs](261222_235446-chassis-passes-in-jobs-of-their-own.md#implementation), on [the systems that CI checks](261118_015210-ci-with-windows.md#implementation), and on [the Bun versions](261119_054816-versions-and-bun.md#implementation).
- [The decision of 2026-12-23](261223_200830-ci-jobs-end-after-30-minutes.md) becomes superseded, and what names it as the one in force names this one.
- A run on `main` takes as long as before. Only one that hangs takes longer. But a job can now grow to 35 minutes, 10 more than before, until it gets a decision.
- The repository is public, and GitHub bills none of its minutes, by [the Impact of the decision on the jobs of the passes](261222_235446-chassis-passes-in-jobs-of-their-own.md#impact).

## Decision process

- **Start**, 2026-12-24: run 51718145207 on `main`, whose macOS job passed the 25 minutes from which [the decision of 2026-12-23](261223_200830-ci-jobs-end-after-30-minutes.md) has a job get one.
- **What was read and measured**, that day, by the Agent, on Opus 5.6:
  - with `gh run view`, the times of the jobs and of their steps in the last six runs on `main`, and in run 51718207722, by hand on the branch of the change to Bun 1.5.0;
  - in the logs of macOS's job of runs 51718145207 and 51718207722, the time of each test. In that of run 51722367271, a test of the watch failed by a race in its own timing, which has a change of its own; both steps ran to their ends, so the times hold;
  - macOS's job in the runs of `check.yml` since 2026-12-23, both attempts where there were two. It got no runner at first in 51430539769, 51446205998, 51481415711, 51487486926, 51670332557, and 51712674450, and got one in 51462461036, 51529423969, 51539542630, 51543427950, 51682398773, 51718145207, 51718207722, and 51722367271;
  - on the workstation, with the suite spread over six checkouts and each pass over three, all at once, the sum of the times that `bun test` gave for its files: 764 s for the suite, 505 s for the chassis pass, and 480 s for the alternating one, with Bun 1.4.4 at `9cfa033`, whose code and tests are `d87d066`'s; 693, 458, and 436 s with Bun 1.5.0 at `2d6eea5`, whose are `43201b7`'s; and 734, 508, and 478 s with the next build on that, at `4a53461`, a commit of the workstation.
- **Draft**, 2026-12-24, by the Agent, with its change of `check.yml`, of the test, and of the records in a scratch worktree, `a8569c9` on `4a53461`.
- **Round 1**, 2026-12-24, by a fresh agent on Opus 5.6, the drafter's model, which got the draft, its record and sources, the change, and the logs of the local gates, and not the Agent's conclusions. It read the last 40 runs with `gh`, worked every figure out again, and in a clone of its own, with Bun 1.5.0, ran both gates and the 23 tests of `test/test-chassis.test.ts` and `test/bun-version.test.ts`, without a failure; with any one of the seven bounds set back to 30, or removed, the test failed. Its verdict: accept after changes of wording and of the build only, not to Fable, and nothing for the user to decide. None of its nine findings was blocking, no change that they ask for touches a rule, a bound, or a conclusion, and all were made:
  - 1, statements against their sources: the alternating pass grows by 10%, not 9; the sums of the passes left out their last file; 151 tests are of the 2,761 that passed, not of the 2,710 lines with a time; and `test/changes.test.ts` took 45% of the pass in the third run.
  - 2: the difference between the two runs with Bun 1.5.0 lay in the pass, so "a fast or a slow runner" didn't say what the logs show.
  - 3: nothing said why the other six jobs get the bound too. "Linux, chassis" comes close to 25 minutes as well, and one bound holds for all.
  - 4: the best ground was missing, a job whose tests fail, with the runs on Windows. The Agent read those three runs and the reviewer's list of jobs again, and found the same.
  - 5: the runners that GitHub didn't give are of two days. The 26 runs before are named now.
  - 6: a bound on each step, `--parallel`, `--shard`, no bound but GitHub's, and the Intel runners were missing among the alternatives. They are weighed now, and declined.
  - 7: that both steps at once would take little longer than one was no measurement, and "with nothing beside it" stood against "beside others".
  - 8: the record lacked a commit and its last entries.
  - 9: on the landing: the decision that this one links has to be committed first, and the entry of the acceptance was still a placeholder. That decision came to wait for the user later that day, so this one now says what its build does, without a link.
- **To Fable:** no, by the Agent's judgment as by the reviewer's: a job that hangs ends 15 minutes later, against right changes that fail; no security rule changes, and nothing that users see does.
- **Left for the user:** no. It doesn't change who accepts decisions, their review, or their record, and a run of `check.yml` on a branch waits for the user's word as before.
- **Open questions:** none.
- **Not checked:** the times of the jobs with the next build, a projection from the workstation's to GitHub's runners. The last one by this method fell short: it gave macOS's job about 24 minutes, and the job took 26 min 4 s.
- **Accepted by the Agent, 2026-12-24**, by [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md#who-accepts). It follows round 1, whose reviewer accepted the decision after changes of wording, which were made. The grounds: macOS's job took 26 of its 30 minutes, and the next build adds to it; the bound also has to hold a job whose tests fail after long waits, and such a job took 1.65 times as long on Windows; and a second macOS job would fail more runs than it saves, since GitHub gave the one of today no runner at first in six of fourteen runs.

## Implementation

- Built on 2026-12-24: `timeout-minutes: 45` in each of the seven jobs of `.github/workflows/check.yml`, and `test/test-chassis.test.ts`, whose `describe` "CI" holds each job to it.
