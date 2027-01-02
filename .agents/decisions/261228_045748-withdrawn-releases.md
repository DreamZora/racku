# Decision: The releases 1.0.0 and 1.1.0, whose listeners' ports other users of the machine can share, are withdrawn: their tags are deleted once 1.2.0 is out, without an advisory

Status: accepted

## Background

- 1.0.0 and 1.1.0 have a vulnerability that [Listeners across a hot swap](261226_221627-listener-handover.md) describes and fixes: on Windows, and on macOS for a listener at `0.0.0.0` or `::`, a program of another user of the machine can share the port of a rack's listener, and get its connections, with the credentials in them. The informal versions 0.4.0 to 0.7.0 have it too.
- 1.2.0 is the first version with the fix. By [After 1.0.0](261122_005312-first-formal-release.md#after-100), a fix for a vulnerability comes as a patch of the newest minor version. On 2026-12-27, the user decided against a 1.1.1: "No new publish".
- Both releases exist as tags of the repository only: racku isn't on npm yet, and no GitHub release was made from them. Nobody uses racku yet, as the user said on 2026-12-27.
- [What can go wrong](261122_005312-first-formal-release.md#what-can-go-wrong) of the first release says what happens to a version with a defect: npm shows it as deprecated, and a patch follows. It has nothing for a version that was never on npm.
- Goals, as [Design goals and principles](261117_062916-design-principles.md#goals) defines them: reliability, since nobody should start a new app on a version whose listeners can be taken.

## Decision

- **Once v1.2.0 is tagged, its tag is on the repository, and an app has installed racku from there at that tag,** the tags v1.0.0 and v1.1.0 are deleted, on the repository and in the Agent's clone. Not before: until then, v1.1.0 is the newest tag that installs, and the documentation has apps add racku at the newest tag.
- **The numbers 1.0.0 and 1.1.0 stay taken:** no later version gets one of them, and neither goes to npm: the first version there is 1.2.0 or later.
- **The commits stay** in the history of `main`, 5b4bcfd and 347037d. An app whose lockfile names one of them still installs it, with the vulnerability. One that names the tag in its `package.json`, and has no lockfile, gets an error, `no commit matching "v1.1.0" found`, and moves to `#v1.2.0`.
- **The Agent's clone keeps the tag objects,** with their messages, the release notes, under `refs/keep/tags/`, so that the deletion can be undone.
- **The release notes of 1.2.0** name the vulnerability and every version that has it: 1.0.0 and 1.1.0, which are withdrawn, and the informal 0.4.0 to 0.7.0, whose tags stay. They also tell what 1.1.0 brought, such as the dashboard, and the fix of `rack ctl`, which from 0.2.0 to 1.0.0 sent its token to the proxy that `HTTP_PROXY` names, since the notes of 1.1.0 go with its tag. Those of 1.0.0 tell of nothing that an app needs and the documentation lacks.
- **`SECURITY.md`** says which versions have known vulnerabilities, and that an app that has one moves to 1.2.0 or later, also one whose lockfile keeps it. `AGENTS.md` says that the two releases are withdrawn.
- **No security advisory** is published on GitHub, and no CVE is asked for.

### What this comes first over

- [The day of the release](261122_005312-first-formal-release.md#the-day-of-the-release) and [What can go wrong](261122_005312-first-formal-release.md#what-can-go-wrong) of the first release, by which its tag stays, and goes to npm and into a GitHub release later. These steps are never taken for 1.0.0.
- [After 1.0.0](261122_005312-first-formal-release.md#after-100), and [Versions that get fixes](../../SECURITY.md#versions-that-get-fixes), by which a fix for a vulnerability comes as a patch: this one comes with a minor version. Both rules stay for the next vulnerability.

## Alternatives

- **Keep the tags, and name the vulnerability in the release notes only.** The history of versions would stay whole. But whoever picks a tag from the list, or follows an older text, would get the weakness.
- **A patch, 1.1.1,** as the rule has it. The user decided against it, as the Agent had advised: a patch would have to be written and checked on three systems anew, as [the listeners' decision](261226_221627-listener-handover.md#decision-process) records.
- **An advisory on GitHub.** It tells the users of a version what to do, and tools that check dependencies read it. The user decided against it, since there are no users yet.
- **Delete the informal tags too,** v0.1.0 to v0.7.0: the last four have this vulnerability, and the first six lack the fixes that v0.7.0 brought, two of them for [findings of high severity](261122_011655-security-review-fixes.md). By earlier decisions, they [stay as history](261122_005312-first-formal-release.md#the-package), and [the user may delete them](261119_054816-versions-and-bun.md#informal-versions). [The decision process](#decision-process) has the question to the user, and why they stay until it's answered.

## Impact

- `git tag` and GitHub's list of tags go from v0.7.0 to v1.2.0. A link to one of the two tags fails, such as `/tree/v1.1.0`, and their release notes are gone from the repository.
- An app with a lockfile keeps the vulnerable code until somebody moves it to 1.2.0. Only the release notes of 1.2.0 and `SECURITY.md` say so.
- Records that name the tags stay as they are, since they tell what was done.

## Decision process

- **Start,** on 2026-12-27: the vulnerability, which [Listeners across a hot swap](261226_221627-listener-handover.md) records, and the Agent's questions about a patch, the tag v1.2.0, and an advisory, which the user answered with the deletion.
- **The user's words:**
  - "2. No new publish", 2026-12-27, on whether a patch 1.1.1 is to come.
  - "Trial workflow finished, the security release delete directly, no user in currently", 2026-12-27.
  - "嗯, 我的意思是有安全问题的发布直接删除, 当前暂时没有用户, 1.2.0允许打标签发布, 只是安全公告因为没用户可以不再发布" ("Yes, what I mean is: delete the releases with the security problem directly; there are no users at the moment. 1.2.0 may be tagged and released. Only, since there are no users, the security advisory needn't be published any more"), 2026-12-27.
- **The Agent's own,** beyond these words: that the deletion waits for 1.2.0; that the two numbers stay taken, and that neither goes to npm, which the user had only put off for 1.0.0; the kept tag objects; that no CVE is asked for; what the release notes and `SECURITY.md` say; and that the informal tags stay until the user answers.
- **Read:** the tags on the repository and in the clone, by `git ls-remote --tags origin`; that no GitHub release exists, by `gh release list`; each place that names one of the two versions, by `git grep`; and which tags' code shares a listener's port, `reusePort: true` in `src/listeners.ts`: v0.4.0 to v1.1.0. In v0.1.0 to v0.3.0, the rack's main thread held the panel, without that option.
- **Probed,** on 2026-12-28, with Bun 1.5.0 and a repository made for it: an app that had added a package at a tag of `git+file:`, before and after the tag was deleted, each time with an empty cache of Bun's. With its `bun.lock`, it installed the package of the tag's commit. Without, `bun install` failed with the error that [Decision](#decision) quotes.
- **Review, round 1,** on 2026-12-28, by a fresh agent (Claude Opus 5.6), which got the draft, its sources, the release notes, and the repository. Its verdict: accept with changes, without Fable, since the user decided both departures from the rules, the rules stay, no API breaks, and the deletion can be undone, which it tried in a repository of its own. Every finding is taken up:
  1. Blocking: 0.4.0 to 0.7.0 have the vulnerability, and the release notes named only 1.0.0 and 1.1.0, although [the listeners' decision](261226_221627-listener-handover.md) has them name the versions that have it. The decision and the notes now name all of them.
  2. Nobody had asked the user what becomes of the releases. **Start** says what was asked.
  3. The user had given no reason against a patch. The alternative names the Agent's, and where it is recorded.
  4. The user's words name no version, and the open question left out v0.1.0 to v0.3.0, which lack v0.7.0's fixes. Both are corrected, and the user is asked about all seven.
  5. By the first release's record, npm and a GitHub release still waited for 1.0.0. The decision ends that, and that record and the listeners' point here.
  6. **Impact** lacked two costs, the release notes that go with the tags, and apps whose lockfile keeps the vulnerable code. The notes of 1.2.0 and `SECURITY.md` meet them.
  7. The deletion waits until an app has installed v1.2.0 from the repository.
  8. The record lacked what wasn't checked, and which points are the Agent's own.
- **Review, round 2,** on 2026-12-28, by the same reviewer, which got the changed draft, the paragraph of `SECURITY.md`, and the release notes. Its verdict: accept, with nothing blocking left and no third round. Its six points are taken up: v0.7.0 fixed two findings of high severity, not one; `rack ctl` sent its token to the proxy from 0.2.0 on; the notes of 1.2.0 count breaking changes from 0.7.0, the newest older tag that stays; that 1.0.0 never goes to npm is the Agent's own; the question on all seven tags has its time, and the start its date; and v1.1.0 is the newest tag that installs until the deletion, while `main` names v1.2.0 from the version commit on.
- **Open question:** whether the informal tags go too. The Agent asked the user about v0.4.0 to v0.7.0, which have this vulnerability, on 2026-12-28, at 00:03 PST and again at about 02:10, recommended that they go, and said that without an answer it deletes only 1.0.0 and 1.1.0, of which it had told the user. After round 1 of the review, at 05:13 PST, it asked about all seven informal tags, and recommended that they go. No answer had come when this decision was accepted. So it leaves them, by [When the user doesn't answer a question in time, the Agent chooses what it holds most suitable](261216_235108-the-agent-chooses-when-the-user-doesnt-answer.md): they can go at any time later, and a deletion can't be taken back at those who look for them meanwhile. The user's answer replaces this choice.
- **Accepted by the user,** on 2026-12-27, in the words above: that the two releases are deleted, and that neither a patch nor an advisory comes. The Agent (Claude Opus 5.6) accepted what is its own on 2026-12-28, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md): the decision was drafted in the user's sessions, both rounds of its review are done and every finding is taken up, and what changed after round 2 is the wording that it asked for, and this record. The grounds: the deletion does what the user asked without a moment in which the documentation names a tag that is gone, it can be undone, and those who have one of the versions can read which ones have the vulnerability and what to do.
- **Not checked:** that nobody uses racku, which is the user's word: the repository has no forks and no stars, and its clones may be CI's; and what npm would say to the two numbers.
- **The user's answer to the open question,** on 2027-01-01: "非正式标签同意都删掉" ("I agree to delete all the informal tags"). It replaces the choice that the entry on the question records. So v0.1.0 to v0.7.0 go together with v1.0.0 and v1.1.0, as [Decision](#decision) has it for the two: after v1.2.0 is out and an app has installed it from the repository, with the tag objects kept in the Agent's clone under `refs/keep/tags/`. Each of their commits is in the history of `main`, as `git merge-base --is-ancestor` showed for all nine tags. The release notes of 1.2.0 say that the tags of all earlier versions are deleted, in place of what [Decision](#decision) has them say of the informal ones, and v1.2.0 is then the only tag. Added by the Agent (Claude Opus 5.6).
- **2027-01-01, added by the Agent: what an app that names an earlier version gets.** Tried after the deletion, with v1.1.0, Bun 1.5.0, and an empty cache each time. Bun gets a repository on GitHub as an archive, so two things differ from what [Decision](#decision) says, which the probe with `git+file:` showed:
  - Without a lockfile, `bun install` fails with `GET https://codeload.github.com/DreamZora/racku/legacy.tar.gz/refs/tags/v1.1.0 - 404`, and not with the error that is quoted there.
  - A `bun.lock` names the object of the tag, c0bd69d, and not the commit. It still installs 1.1.0, for as long as GitHub serves an object that no ref holds.
  - A `package.json` that names the commit, 347037d, installs it, as is said there.

## Implementation

- **v1.2.0** is tagged since 2027-01-01, at 0aec2ef, on which all nine jobs of `check.yml` passed, in run 53250604376. The tag was checked from the repository: an app of its own, with an empty cache of Bun's, added racku at `#v1.2.0`, followed [Getting started](../../docs/getting-started.md) to its end, ran a device in a child process, and loaded `racku/ai`.
- **All nine earlier tags** were deleted after that, on the same day, on the repository and in the Agent's clone, which keeps their objects as `refs/keep/tags/v0.1.0` to `refs/keep/tags/v1.1.0`. The commits that they named, all in the history of `main`:

  | Version | Commit | Tag object |
  |---|---|---|
  | 0.1.0 | 821473c | c9c2993 |
  | 0.2.0 | 00acd8c | ba1881c |
  | 0.3.0 | d1bb08c | bfaf1b3 |
  | 0.4.0 | 57ff5a4 | bd03c9c |
  | 0.5.0 | 6eaf309 | eed3da4 |
  | 0.6.0 | a2db60a | 0d88ece |
  | 0.7.0 | a3bb689 | 629d0f3 |
  | 1.0.0 | 5b4bcfd | 59c22db |
  | 1.1.0 | 347037d | c0bd69d |

- `AGENTS.md` names 1.2.0 as the newest version, and those before it as withdrawn. No GitHub release was made of v1.2.0 yet: as [the first release](261122_005312-first-formal-release.md#after-100) has it, one comes with npm.
