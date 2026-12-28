# Decision: The chassis passes run in CI jobs of their own on Linux and Windows, and a test whose title names a form states it as its rack starts

Status: accepted

## Background

- [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md#ci) adds the passes to the four jobs of `.github/workflows/check.yml`, as steps after `bun run check` or `bun test`, and bounds three of the jobs at 20 minutes and the one on the latest Bun at 15. [Its Impact](261211_024803-chassis-parity-in-ci.md#impact) ends: "If a job's measured time passes 15 of its 20 minutes, a decision moves its passes to jobs of their own, or splits them with `bun test --shard`".
- They passed it. In the runs of a probe workflow with those steps, as [its Implementation](261211_024803-chassis-parity-in-ci.md#implementation) lists them, the Linux job took 18 min 45 s to 20 min 14 s in the three runs in which its `bun run check` ran to its end, the one on the latest Bun 15 min 2 s to 15 min 55 s, above its bound in each of the four, and the Windows job up to 15 min 11 s. The macOS job took 11 min 58 s to 12 min 38 s. So the passes were built without their steps, and CI runs none of them.
- The parts of a job, in the same runs: `bun run check` or `bun test` took 8 min 26 s to 11 min 49 s, a chassis pass 3 min 11 s to 4 min 46 s, and an alternating pass 3 min 42 s to 4 min 26 s. So the suite alone leaves about 3 of the 15 minutes that each job has now on the Linux runners, and about 5 to 6.5 on Windows and macOS. The runs lacked the tests that the `chassis` form's work added since, and more are to come: in probe run 50178509515, the suite with the first commits on executables took 485.80 s on macOS, 33 s more than the suite of their base commit on another runner, 9 s of it in `test/executable.test.ts`.
- [The tests left out](261211_024803-chassis-parity-in-ci.md#the-tests-left-out) of the passes start with nine entries, each a test that `chassis` devices make differ, with a counterpart that checks what `chassis` does instead. The list as built holds 22. The thirteen more are tests whose titles name a form, or a change of one, and which don't state it as their racks start:
  - eleven of a change of form, in `test/changes.test.ts`, `test/safety.test.ts`, and `test/listeners.test.ts`, which start a rack whose spec gives no form, and expect a `sled` instance before a reload gives the device `chassis`. Each is listed as its own counterpart, which the list's rule doesn't allow for;
  - two of a `sled` device: "a sled device that posts the notices of a chassis bridge on its control port…" of `test/control-channel.test.ts`, and one case of "in a test's own process, a sled device's crash by %s names exit code %d", its title at `f8478a0`, of `test/reset.test.ts`.
- Others of that kind pass there without testing what their titles say. "a contract change replaces the provider and its consumer as a group, each in the form that the edited manifest changes it to" of `test/changes.test.ts` gives its slots no form at the start, so in the chassis pass they start `chassis`, and the edited manifest changes no form. The two other cases of the test of `test/reset.test.ts` pass there with a `chassis` device's crash.
- Three of the thirteen are cases of `test.each`, whose titles their files don't write out, where [The script](261211_024803-chassis-parity-in-ci.md#the-script) has the check of the list find each title in its file once. For them, the script gained a second way to write an entry, `each`, with functions that read the placeholders and the tables of `test.each`, `fillsOf()`, `isCaseOf()`, `tableBefore()`, and `writesFill()`.
- [The switch](261211_024803-chassis-parity-in-ci.md#the-switch) already has what such a test needs: "A rack that states a form, in the options of a spec or with `chassis` paths, tests forms itself. It stays as its test wrote it, and isn't checked." A rack that states its form only later, in a `plug()` or an edited manifest, as the tests of a change of form do, gets the pass's form at its start, and the switch then stops checking it, without a word, `#leave()` in `test/fixtures/forms.ts`.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since CI holds the `chassis` form on every system; and maintainability, since a job's bound leaves room, and the list holds only what `chassis` makes differ.

## Decision

### Jobs

- `check.yml` has seven jobs: the four that it has now, and one of the passes for each of them but macOS's, which runs its pass itself. Each job installs its Bun, runs `bun install --frozen-lockfile`, then its steps, and ends after 20 minutes:

  | Job | Runner | Bun | Steps after the install |
  |---|---|---|---|
  | Linux | `ubuntu-latest` | the minimum | `bun run check` |
  | Linux, chassis | `ubuntu-latest` | the minimum | `bun run test:chassis`, `bun run test:chassis --alternate` |
  | macOS | `macos-latest` | the minimum | `bun test`, `bun run test:chassis` |
  | Windows | `windows-latest` | the minimum | `bun test` |
  | Windows, chassis | `windows-latest` | the minimum | `bun run test:chassis` |
  | Linux, latest Bun | `ubuntu-latest` | the latest release | `bun test` |
  | Linux, latest Bun, chassis | `ubuntu-latest` | the latest release | `bun run test:chassis` |

- A job's second step runs when its first failed too, so that one run shows both: its `if` is `${{ !cancelled() }}`. No other step has a condition. After an install that fails, the second step runs too, and its result says nothing: the job has failed.
- Each job fails the run when it fails, as [the CI decision](261118_015210-ci-with-windows.md#decision) has it.
- One bound for every job, so that none needs a figure of its own. By the times above, the longest job, macOS's, takes about 13 of its 20 minutes. A job that hangs ends 5 minutes later than now.
- When the macOS job's time passes 15 minutes on `main`, its pass moves to a job of its own, "macOS, chassis", as those of the others, by this decision. Another job whose time passes 15 minutes gets a decision, as the parity decision has it.
- When runs start doesn't change, nor that a manual run of `check.yml` on a branch waits for the user's word.

### A test whose title names a form states it

- A test that the passes run, whose title names a form, or a change of one, and whose racks `useRacks()` starts, states a form as each of them starts: in the slots' specs, such as `form: "sled"`, or in a scanned rack, with `chassis` paths, or with `chassis: []` for `sled`, since the specs in its `devices` can't state it for the files that it scans. The switch leaves the rack as its test wrote it, in every pass.
- No other test that they run states `sled`. When one fails in a pass, it is a defect; or, when an accepted decision makes what it checks differ for `chassis`, it joins the list with its counterpart, as [The tests left out](261211_024803-chassis-parity-in-ci.md#the-tests-left-out) has it. So a test states a form for what its title says, not so that a pass succeeds.
- A rack that states no form as it starts, and states one later, in a `plug()` or in a manifest that it reloads, fails its test in a pass: the switch throws there, and says to state the form at the start. Its `#leave()`, which stopped checking such a rack, goes.
- `chassis: []`, an empty list, states the form of a scanned rack for the switch, as a list with paths does. racku reads it as it reads no `chassis` at all, so on `sled` nothing changes. A manifest that `rack()` made holds `[]` for both, so the switch can tell them apart only in the spec that starts a rack, which is where a test states its form.
- The tests of the thirteen entries get such a form where their racks start, all three cases of the one of `test/reset.test.ts` with it, and so does the test of a contract change above. It changes nothing that they check, since `sled` is the form of a device whose spec gives none. In a pass they then run as `bun test` runs them. The two of a `sled` device name, in a comment, the test that checks what a `chassis` device does, which their entries gave as the counterpart; the script no longer checks that it is there.
- The list goes back to the nine entries of the parity decision, and to its rule: only a test that `chassis` makes differ, with a counterpart that is another test. The script's `each`, and what reads it, go.

### What this comes first over

- Of [CI runs the suites again with chassis devices](261211_024803-chassis-parity-in-ci.md):
  - [CI](261211_024803-chassis-parity-in-ci.md#ci), for the jobs, their steps, their conditions, and their bounds;
  - the rows of [Failure modes](261211_024803-chassis-parity-in-ci.md#failure-modes) on a step that fails before a pass, and on a job that runs long, the lines of [Bounds](261211_024803-chassis-parity-in-ci.md#bounds) and [Observation](261211_024803-chassis-parity-in-ci.md#observation) that give each job a pass, each pass a step, and each job its bound, and the line of its [Tests](261211_024803-chassis-parity-in-ci.md#tests) on `check.yml`: they follow [Jobs](#jobs) and [Failure modes and tests](#failure-modes-and-tests);
  - "with `chassis` paths" in [The switch](261211_024803-chassis-parity-in-ci.md#the-switch): an empty list states a form too, in the spec that starts a rack; and "isn't checked" there, for a rack that states a form only after its start, which fails its test;
  - "its 15 minutes", which the job on the latest Bun keeps by its [Impact](261211_024803-chassis-parity-in-ci.md#impact).
- "Each run runs three jobs", "Each job ends after 15 minutes", and the table's `bun test` alone for macOS in [Continuous integration with Windows checked](261118_015210-ci-with-windows.md#decision), and the 15 minutes of the job on the latest Bun in [What CI tests](261119_054816-versions-and-bun.md#what-ci-tests).
- Everything else of the three stays, such as when the workflow runs, the pinned actions, and what runs locally before a commit.
- "The `sled` tests stay as they are", in [Tests](261210_082430-chassis-form.md#tests) of the `chassis` form's decision, holds: every test that gets a form came with that form's work. Where a decision has a test run in every job of `check.yml`, as those on [log data](261212_043208-chassis-log-data.md#tests), [strings](261212_081412-strings-across-a-process.md#tests), and [keys](261215_024251-keys-across-a-process.md#tests) across a process do, it means the four jobs that run the suite; and by "the Linux jobs", where the one on strings has a test run in them, "Linux" and "Linux, latest Bun".

### Failure modes and tests

- A pass that hangs ends with its job, after 20 minutes. A runner that never comes, as macOS's sometimes doesn't, leaves its job queued until GitHub ends it or a newer run of the branch cancels it, as now.
- A test whose title names a form, and which doesn't state it as its rack starts, fails in a pass when its rack states a form later, which the switch refuses, or when its checks tell the forms apart. One that does neither, such as a test of a `sled` device's crash that a `chassis` device's passes too, runs in a pass without testing its title, and only reading finds it. Only reading finds the reverse too: a test that states `sled` though its title names no form, or whose title names one for that alone, which runs `sled` in every pass.
- `test/bun-version.test.ts` holds the jobs to the names, the runners, and the Bun versions of the table, and `test/test-chassis.test.ts` holds each to its steps after the checkout, their conditions, and its bound, and names `README.md#development` with `@doc`, which says what CI runs.
- `test/forms.test.ts` holds that the switch leaves a scanned rack that starts with `chassis: []` as its test wrote it, in both passes, and that a rack which states a form only in a `plug()` or a reload fails there, with an error that says what to do.
- Observation: a job of the passes has the form in its name, and each step has its pass in its own. So the list of a run's jobs says what failed where, but for macOS's job, whose steps say it.

## Alternatives

- **A job of the passes for macOS too**, so that every pass has its own: eight jobs, in one shape. But a second macOS runner can wait 7 to 14 minutes, as the parity decision weighed, and in the four probe runs one macOS job waited 10 minutes, and another got no runner until GitHub cancelled it. A run fails when either macOS job gets none, for a job that fits its bound with its pass. When it no longer does, its pass moves, by [Jobs](#jobs).
- **Only the Linux passes in a job of their own**, and 20 minutes for the other jobs with their pass as a last step: five jobs. The Windows job and the one on the latest Bun took up to 15 min 11 s and 15 min 55 s so, past the 15 minutes that already call for a decision, before the work still to come adds its tests.
- **`bun test --shard`**: it splits a suite's files over jobs, by their count or, with `--timings`, by recorded times. What a job checks then depends on the number of files or on a file of times to keep, and the alternating pass would still be a step after another. Jobs by form say what they check.
- **One matrix over systems and forms**: fewer lines, but each combination differs in its runner, its Bun, or its steps, so the matrix would list the seven anyway, and the tests and a reader would have to expand it.
- **Keep the thirteen entries**, with tests that are their own counterparts and entries for the cases of `test.each`: it needs a second kind of entry, a second kind of counterpart, and the code that reads titles with placeholders. Stating the form takes one option in each test, uses a rule that the switch has, and says to a reader what the test is about.
- **State a form in each test whose subject is a form**, as the first drafts had it. A new test that a device stuck in native code fails, whose subject is the watchdog, could so state `sled` as a test of what a `sled` device does, and escape a pass without an entry in the list. A title says plainly whether a test is about a form.
- **Leave a rack that states its form later unchecked**, as now. Only reading would find a test of a change of form that starts in the pass's form, while the switch sees the moment when the rack states one.
- **A stated form in all 22 tests, and no list**: the script would lose the list, its check, and its patterns. But the nine are tests from before the `chassis` form, whose titles name no form, and which stay as they are, by its decision; and the list names, in the log of each pass, each test whose behavior `chassis` makes differ, and its check holds that the test which checks that behavior instead is there. A stated form does neither, so a counterpart could go unnoticed.

## Impact

- A run on `main` starts seven jobs instead of four, one of them on macOS, as now. The repository is public, and run 47670256554 was billed for none of its minutes. [GitHub's limits](https://docs.github.com/en/actions/reference/limits) for the Free plan, read on 2026-12-22, are 20 jobs at once and 5 on macOS, so one run fits with one of `net-tool.yml` beside it.
- A run takes about 13 minutes, besides the wait for a macOS runner, instead of up to 20 with the passes as steps.
- `check.yml`; `test/bun-version.test.ts`, `test/test-chassis.test.ts`, and `test/forms.test.ts`; `test/fixtures/forms.ts`, where an empty `chassis` states a form, and a form stated only after the start fails the test; the tests that get a form; a comment of `test/chassis.test.ts`, which cites the entry of a test that leaves the list; `scripts/test-chassis.ts` and its tests, which lose `each`; `README.md`'s Development section, on what CI runs; `AGENTS.md`; and the Implementation sections of the three decisions above and of [the chassis form's](261210_082430-chassis-form.md#implementation), which says that the passes' steps wait for a decision.
- The passes run the tests of the thirteen entries again, which take 24 to 28 s on the Linux runners and 4 to 5 s on macOS and Windows, by the suite's times in runs 50179975733 and 50184041775: once in each job of the passes, and twice in "Linux, chassis".

## Decision process

- **Start**, 2026-12-17: the runs of a probe workflow for P4 of the `chassis` form, 50137607270, 50142712937, 50179975733, and 50184041775, measured the jobs above, and P4's review found that the commit that added the steps to `check.yml` couldn't land, since `check.yml` would end the jobs before their last pass. It also found that eleven of the list's entries are their own counterparts, and that the entries for cases of `test.each` depart from the script's rule, and left both to this decision, as [the Implementation of the parity decision](261211_024803-chassis-parity-in-ci.md#implementation) records.
- **Read**, 2026-12-22, by the Agent, at `f8478a0` of `chassis-form`: `check.yml`; `scripts/test-chassis.ts`; `test/test-chassis.test.ts`; `test/bun-version.test.ts`; `test/fixtures/forms.ts`, where `scanStatesForm()` takes an empty `chassis` as none; the thirteen tests; `src/manifest.ts`, which reads an absent `chassis` as `[]`, line 351; and GitHub's page of limits.
- **Draft**, 2026-12-22, by the Agent, on Opus 5.6: eight jobs, one of the suite and one of the passes for each of the four that exist, and a form stated by the thirteen tests.
- **Round 1**, 2026-12-23, by a fresh agent on Opus 5.6, the drafter's model, which got the draft, its sources, the code, and the probe runs, and neither the Agent's conclusions nor its session. It summed the tests' times in the logs of runs 50179975733 and 50184041775, and ran the switch's functions with `bun -e`. Its verdict: accept after changes, not to Fable. Three findings were blocking, and all were made:
  - 1, blocking: "Everything else of the three stays" left lines of the parity decision's Failure modes, Bounds, Observation, and The switch that contradict this one, and didn't say why "The `sled` tests stay as they are" still holds. [What this comes first over](#what-this-comes-first-over) names them, and gives the reason. The Agent checked that the commits that brought those tests, `e2826fe`, `e46eace`, and `2868143`, are of 2026-12-15 and 16.
  - 2, blocking: the condition of the alternating pass read `steps.install.outcome`, and nothing held the `id` that it needs, without which GitHub skips the step in a job that passes. The condition is `${{ !cancelled() }}`, which needs no `id`, and the test holds the conditions.
  - 3, blocking: nothing said when a test states its form and when it joins the list, so a test that fails a pass could state `sled` and escape. [The rule](#a-test-whose-title-names-a-form-states-it) says it, then of a test whose subject is a form, and [Alternatives](#alternatives) weighs a stated form in all 22 tests, which it proposed to weigh.
  - 4: the passes take more than "some seconds" more. Made, with its times.
  - 5: a test whose subject is a form can pass a pass without testing its title. Made: it's named, the test of a contract change and all three cases of the one of `test/reset.test.ts` state their form, and only reading finds others.
  - 6: the draft didn't weigh the second macOS runner. The Agent took the other shape: macOS's pass stays a step of its job.
  - 7: Impact missed `test/forms.test.ts` and the Implementation of the chassis form's decision. Made.
  - 8: four statements differed from their sources: the Linux job's three runs, the minutes that the suite leaves on each system, how `--shard` splits, and "unfit to land". Made.
  - 9: two tests would hold each job's runner and Bun. Made: `test/bun-version.test.ts` holds those, and `test/test-chassis.test.ts` the steps, the conditions, and the bound.
- **Round 2**, 2026-12-23, by a fresh agent on Opus 5.6, which got the same without the Agent's conclusions, and round 1's entry. It read the logs of the probe runs, the set's titles, and the switch, and tried an install that fails; it ran no test, pass, or CI. Its verdict: another round, since findings 1, 2, and 9 change the rule, and not to Fable. All ten findings were made:
  - 1, blocking: "a test whose subject is a form" fits the nine entries of the list too, so a new test of a stuck thread could state `sled` and escape a pass. The rule goes by the title, as it proposed, and no other test states `sled`; the two tests of a `sled` device name their counterparts in a comment.
  - 2: the switch sees a form that a rack states after its start, and then stops checking the rack, so not only reading finds such a test. Made: that fails the test, and the parity decision's "isn't checked" is named.
  - 3, 4, 5, 6, and 7, statements against their sources: the Linux job reached its passes in a fourth run, after `bun run check` had failed; the 33 s were the whole suite's, against another runner's, 9 s of them in the tests of executables; the parity decision's "its 15 minutes" and the CI decision's table for macOS change too; no log or check of the list names a decision; and macOS's job doesn't say its form. Made, as the logs of run 50178509515 give the times.
  - 8: whether a pass fails at once after an install that failed isn't known, since Bun installs what a script imports. The claim went.
  - 9: a test of `test/reset.test.ts` names a form and runs its rack under `rack start`, beyond the switch. The rule is for the racks that `useRacks()` starts.
  - 10: the test of `check.yml` names `README.md#development`, as the one that it takes the place of did; and the entries below were missing.
- **Prototype**, 2026-12-23, by the Agent, before round 3, so that no change of substance comes after it: the switch, the stated forms, the script, `check.yml`, and their tests, as this decision has them, in a scratch worktree on `chassis-form` with the fixes that land before it, with Bun 1.4.4 on the Linux workstation.
  - `bun run test:chassis` gave 468 pass in 192.6 s, then 3 in 3.7 s, and `bun run test:chassis --alternate` 468 in 186.5 s, then 3 in 3.8 s, with no failure: every test of the thirteen entries ran in both, and the switch refused no rack, so no other test of the set states a form only after its start.
  - `bun test` of the nine test files that it changes gave 317 pass, 7 skip, and no failure, and the type check, the linter, and the documentation gate found no problems.
- **Round 3**, 2026-12-23, by a fresh agent on Opus 5.6, which got the decision, its record, its sources, the code, and the prototype, and not the Agent's conclusions. It checked the text against the prototype, every time and wait taken from the probe runs, the quotes, and the links; in a copy of its own, on Linux with Bun 1.4.4, it ran the type check, the linter, both gates with the decision marked accepted, the tests of the switch, the script, and the workflow, and both passes on five files, without a failure; and with one stated form removed, or a bound, a condition, a step, or a runner of `check.yml` changed, a test failed each time. Its verdict: accept after finding 1 is made. All six findings are of wording, by its judgment as by the Agent's, and all were made:
  - 1, blocking: the rule of the titles didn't say that it binds only the tests that the passes run. Nine tests outside their set would break it, eight that name a form and state none, and one that states `sled` under a title that names none.
  - 2: "So no test states a form so that a pass succeeds" didn't follow from the rule, since an author picks a test's title. [Failure modes](#failure-modes-and-tests) names the two cases that only reading finds. The switch can't: Bun 1.4.4 gives a running test no way to read its title, as the reviewer probed.
  - 3: the text didn't say what happens after an install that fails.
  - 4: Impact missed the comment of `test/chassis.test.ts`, and nothing said that the script no longer checks the counterparts of the two tests of a `sled` device.
  - 5: a quoted title of `test/reset.test.ts` is another since `7088b9a`, which landed first.
  - 6: the decision on strings has a test run "in the Linux jobs", and four jobs have Linux in their names now.
  - It also saw that a job-level `if: false` leaves both tests of the workflow green; the build has them compare the keys of each job.
- **To Fable:** no, by the Agent's judgment as by the three reviewers': the measured times settle the jobs, no security rule changes, and nothing that users see does.
- **Left for the user:** no. It doesn't change who accepts decisions, their review, or their record; it has no Agent tag, publish, or report anything outside the repository; and a run of `check.yml` on a branch waits for the user's word as before.
- **Open questions:** none.
- **Not checked:** the jobs in a run of `check.yml`, which the first run on `chassis-form` measures; the passes with the stated forms on macOS and Windows; the times under Bun 1.5.0, which came on 2026-12-18 and which the jobs on the latest Bun now take; and what a pass does after an install that failed.
- **Accepted by the Agent, 2026-12-23**, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md), after round 3, whose reviewer held that its findings change no rule, bound, or test, so that no further round is needed.
  - Grounds: with the passes as steps, three of the four jobs passed the 15 minutes at which the parity decision calls for this one, before the tests to come. In jobs of their own, no job takes more than about 13 of its 20 minutes, and a failure names its form in the list of a run's jobs. And the list of the tests left out holds only what `chassis` makes differ, so that a pass runs every other test of the set.

## Implementation

- Built on 2026-12-23 on `chassis-form`, as the entry "Prototype" has it, with the comparison of each job's keys that round 3 proposed.
- `.github/workflows/check.yml`: the seven jobs, `linux`, `linux-chassis`, `macos`, `windows`, `windows-chassis`, `linux-latest`, and `linux-latest-chassis`.
- Since 2026-12-28, [Each CI job runs the suite or one pass, macOS's chassis pass and Linux's alternating pass included, and still ends after 45 minutes](261228_064558-one-run-of-tests-per-ci-job.md) comes first on the jobs: there are nine, of which each runs the suite or one pass, `linux-alternating` and `macos-chassis` being the new ones. Each ends after 45 minutes, and one whose time passes 35 on `main` gets a decision, as since 2026-12-24.
- `test/fixtures/forms.ts`: `convertRack()` leaves a rack whose spec has `chassis`, empty or not, as its test wrote it, and `CheckedRack` throws in `plug()` and `reload()` for a rack that states a form only there, through `#statedLate()`, in place of its `#leave()`.
- `scripts/test-chassis.ts`: `LEFT_OUT` holds the nine entries, and `each`, `fillsOf()`, `isCaseOf()`, `tableBefore()`, and `writesFill()` are gone.
- The tests that state a form where their racks start: seven of a change of form and the one of a contract change in `test/changes.test.ts`, three in `test/safety.test.ts`, and one in `test/listeners.test.ts`, each `form: "sled"`, or `chassis: []` in a scanned rack; and of a `sled` device, the one of `test/control-channel.test.ts` and the three cases of the one of `test/reset.test.ts`, whose comments name their counterparts in `test/chassis.test.ts`.
- Tests: `test/bun-version.test.ts` holds the jobs' names, runners, and Bun versions; the `describe` "CI" of `test/test-chassis.test.ts` their keys, steps, conditions, and bounds, under `@doc README.md#development`; and `test/forms.test.ts` the empty `chassis` and the refusal of a form stated late.
- The first run of `check.yml` with the seven jobs, 51430539769, at `9159710` on 2026-12-23. The six jobs that got a runner passed:

  | Job | Time | Tests |
  |---|---|---|
  | Linux | 12 min 39 s | 2,269 pass, 13 skip, after the type check, the lint, and both gates |
  | Linux, chassis | 9 min 33 s | each pass 507 pass |
  | Windows | 10 min 18 s | 2,241 pass, 42 skip |
  | Windows, chassis | 5 min 49 s | 506 pass, 1 skip |
  | Linux, latest Bun, 1.5.0 | 12 min | 2,269 pass, 13 skip |
  | Linux, latest Bun, chassis | 5 min 11 s | 507 pass |

  - The macOS job got no runner, and GitHub cancelled it after 15 minutes.
  - So no job came near its bound of 20 minutes, or took the 15 at which [Jobs](#jobs) calls for another decision.
- Since 2026-12-27, the Linux job runs a step after `bun run check`, by [Tests](261226_221627-listener-handover.md#tests) of the decision on the ports of listeners: the tests that need settings of the system, with these.
