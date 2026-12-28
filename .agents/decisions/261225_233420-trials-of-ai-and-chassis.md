# Decision: Trials of racku/ai and of devices in child processes: a shop's assistant, and thumbnails from a library that crashes

Status: accepted

## Background

- Trial apps show where racku's skill and documentation fall short, and where its API is hard to use, as [A skill for racku, trial apps built by independent agents, and their problems filed as GitHub issues](261119_074252-trial-apps.md) decides. [Trials of the features since the second round](261122_005441-trials-of-the-newer-features.md) made them five. The third and last round, on 2026-11-22, was on racku before 1.0.0.
- Two parts of racku came after it, and reach no trial app:
  - `racku/ai`, whose API the documentation describes in [a guide](../../docs/guides/ai.md) and [a reference](../../docs/reference/ai.md) of their own;
  - the `chassis` form, which runs a device in a child process of its own.
- Neither is in a release. From the next one on, only a major version may break what `docs/reference/` documents, by [the version and what it promises](261122_005312-first-formal-release.md#the-version-and-what-it-promises), so what a trial finds wrong in their API is cheaper to change before it.
- On 2026-12-25 the Agent proposed to the user a plan of three steps: a round of trials on these two parts, with two apps, an assistant with stand-ins of its vendors and an app that keeps crashing native code in a child process; then version 1.2.0; then connected racks. The user answered: "1. 按你的顺序来" ("1. Go in your order").
- A spec says what its app does and how to check it, and never how to use racku. An app reaches a feature when what it must do calls for one.

### Evidence

**The specs can be met.** The Agent built a prototype of each app in `.scratch/`, with what the documentation describes. Each passes its own `bun test` and a check that goes through the spec's list, on the Agent's machine while other agents worked on it:

- **`thumbs`**, on `fa163f3`, with the library in a `chassis` device that has a watchdog of 3 s. Its check, in two parts side by side, took 3.6 s:
  - A bad image that ends the process, sent four times at the same time, got 422 each time, and counted once. One with which the library never returns got 422 after 3.0 s; a good image sent meanwhile got its thumbnail after 2.6 s, and `/stats` answered at once. Three different ones of that kind at once got 422 after 3.0, 6.0, and 9.1 s, and a good one behind them its thumbnail after 9.0 s.
  - An image of 57.9 MiB worked, and a body of more than 64 MiB got 413.
  - No request of 4,173 failed while the device that calls the library changed. A bad image right after the change got 422, and the thumbnails after it still had the border, with a start script of the app's own that turns [probation](../../docs/guides/updates.md#fallback) off. With racku's default, that image took the device back to its old firmware, and the border was gone.
- **`support`**, with stand-ins of the two APIs written by hand, on the prototypes of [the events decision](261226_001038-events-across-swaps.md) and [the agent host's](261225_232340-agent-host-while-it-stops.md). Its check, in six parts side by side, took 22 s:
  - An answer of 20.0 s arrived whole, and so did another one, while the assistant was changed 3 s after it began. Three other chats sent messages meanwhile, each the next once it had the last one's answer, and got every answer, after 17.0 s at the longest in one run, and 18.9 s in another.
  - An API that went silent ended the message with `error` after 10.0 s. One that repeated the key in its error got it into no answer and into no line of the log.
  - A chat whose app was killed in the middle of an answer took the next message after the restart.

**Building them, and reviewing this decision, found six defects** before any trial did:

- calls that kept a device busy, two at a time, had its event-loop watchdog reset it: fixed in `7af4ac3`;
- a run that was paused in a turn that the model hadn't ended ended when it resumed: fixed in `6dd6858`;
- the guide and the reference said too little of what `racku/ai` sends, and left it out of the entry points: fixed in `a2e9b65`;
- while an agent's device was swapped, the host of its runs refused what callers sent until the old instance had stopped: [the agent host's decision](261225_232340-agent-host-while-it-stops.md);
- subscribers missed events of a device that was replaced: [the events decision](261226_001038-events-across-swaps.md);
- the guide's example of an agent gives a tool a Valibot schema that has no JSON Schema, so the model isn't told what the tool takes, and nothing says so.

The round waits for the last three.

**What a session of a round does,** tried on 2026-12-26 with Claude Code 2.1.357, in interactive sessions that a script drove, with the folder's settings and a workflow whose agent made a list of calls:

- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` takes the credentials that Claude Code recognizes, by a variable's name or by the shape of its value, out of what commands get. In the `env` of the folder's own settings it has no effect. It also turns the folder's mode, `dontAsk`, off, so that a call outside the allowed ones stopped the session at a prompt.
- With `permissions.denyInsteadOfPrompting` too, which a repository can't set by itself either, and both in one file that `--settings` names, the commands got no variable whose name looks like a key's, other than ones of X11 and of git that hold none, and no call prompted:
  - `python3`, `touch`, `PORT=0 bun …`, `cat /etc/hostname`, racku's own `AGENTS.md`, a file written outside the folder, and a page of the web were denied, each with a message that says so;
  - `bun`, a file written in the folder, and `timeout -k 5 3 bun …` on a program that never returns worked, and the last ended after 3 s;
  - `rack start` ran in the background, and `rack ctl status` and `rack ctl reload`, from other commands, reached it;
  - `git log` ran too: Claude Code asks for no permission for commands that only read, such as `cat` on the folder's files and the forms of `git` that change nothing. So it is `CLAUDE.md` alone that keeps an agent from racku's records in git.
- A library that crashed in a `chassis` device of that session left no crash report of the system's: Ubuntu's `apport` logged that the process "crashed in a container", since the scrub runs commands in a PID namespace of their own, with bubblewrap. Outside of one, a crash under `timeout` got a report with a core dump, which holds the environment.
- The scrub leaves 16 empty files in the session's folder, such as `.npmrc` and `bunfig.toml`.
- Claude Code gives each agent of a workflow the user's request to run it, above the task that the workflow computed. In a first try, an agent on Haiku 5.5 took that request for its task, looked for a tool to run workflows, and stopped.
- The agents also got what Claude Code remembers of racku's development, since it keeps that by repository. With `autoMemoryEnabled: false` in the folder's settings, they didn't.
- A rehearsal of the round, with the workflow, the settings, and the instructions below, and one small app, a greeting over HTTP, went through: the agent, on Sonnet 5.6, built it, its checks passed, and the merge wrote `issues.json`, in 2 minutes, for 12,000 output tokens, without a denied call.

## Decision

### Two more apps

| App | What it is | What it reaches |
|---|---|---|
| `support` | An assistant over HTTP that answers a shop's customers: a language model behind a vendor's API, which looks up orders, and refunds one once the shop agrees | `racku/ai`: a vendor as a setting, the chat client, streaming, the agent loop with tools and approvals, the agent host with a store and a swap in mid-answer, and the converters between the vendors' formats |
| `thumbs` | An HTTP API that makes thumbnails with a library in C, which some images crash and some never return from | The `chassis` form, in a rack and on the bench; a device watchdog; crashes and resets of a device that others use; probation; and bodies of up to 64 MiB, which cross a process |

**`support/SPEC.md`** asks for:

- **Chats:** `POST /chats` opens one; `POST /chats/<id>/messages` answers with server-sent events, `text` for each piece of the answer, `tool` when the assistant looks up or refunds an order, and one last `done`, `approval`, or `error`; `POST /chats/<id>/approvals/<approval>` is the shop's answer to an approval; and `GET /chats/<id>` is what was said. The spec gives the statuses of what fails.
- **Long answers:** the model can write one for up to 20 s, and it arrives whole.
- **Orders:** ten of them, in `orders.json`, each refunded once at most, whatever is sent twice.
- **The model:** `model.json` names Anthropic's Messages API or OpenAI's Chat Completions API, its server's address, a key, and a model. A change takes effect with the next message, also in the middle of a chat.
- **For other programs:** `POST /v1/chat/completions` in OpenAI's format, streamed and not, whichever API `model.json` names, with errors in that format for a body that isn't a request and for an API that fails or goes silent.
- **Failures:** an API that answers with an error, or sends nothing for 10 s, ends the message with `error` within 15 s.
- **The key** appears in no answer and in no line of the log, also when the API repeats it in an error.
- **A restart** loses no chat and no refund, and a chat whose answer it cut off takes the next message within 30 s.
- **Its devices:** the HTTP API, the assistant, and the orders are separate, and the assistant can change while it answers: that answer arrives whole, also a long one, and what a few other chats send meanwhile is answered too, if need be after it.
- **Checks:** `bun test`, and `bun check.ts` with stand-ins of both APIs on the machine, which the agent writes without racku, and which know of the shop's tools only what each request says. The app sends nothing to a vendor, and uses only keys that the agent makes up. The `model.json` that it leaves names an address on the machine.

**`thumbs/SPEC.md`** asks for:

- **Thumbnails:** `POST /thumbnails?size=<n>` takes a binary PPM image of up to 64 MiB, and answers with the thumbnail that the library makes of it.
- **The library** comes with the spec, as `native/thumb.c`, and `cc` of `bun:ffi` compiles and calls it. It is written for the trial, as somebody else's would be, with faults that are common in C. What they are stays out of this record, of which each app's `node_modules/` holds a copy. The agent doesn't change the library, and neither looks in it for what makes an image bad nor checks images for that.
- **Bad images:** at most three different ones come within a minute, which is as many crashes as the rack resets a device after. `samples/` holds two that end the process, one with which the library never returns, and a good one. A bad image gets 422 within 15 s. The library sees it once, however often it is sent, also at the same time, and other requests go on meanwhile.
- **Counts:** `GET /stats` answers how many thumbnails were made, how many images turned out to be bad, and how many wait, which no crash resets.
- **Its devices:** the HTTP API, the counts, and the calls of the library are separate, and the last can change while the app runs, to draw a border into every thumbnail, without failing a request. A bad image right after the change doesn't undo it.
- **Checks:** `bun test`, bad samples of both kinds included, and `bun check.ts`.

Both checks stop what they started and put back what they changed, also when one of them fails.

### The round

- **Two apps only.** The user starts it from a session in `.agents/trials/`, with the args `{ "budget": "1M", "apps": ["support", "thumbs"] }`. The other five apps stay as the third round left them: a run on them would cost more than twice what these two do, and nothing that they reach waits for this release. They aren't cleared either.
- **It starts** once the two decisions that [Evidence](#evidence) names are implemented on `main`, and the guide's example is corrected there.
- **The session of a round** starts with `claude --settings .claude/unattended.json`, in `.agents/trials/`. That file holds what a repository can't set by itself: the scrub, which takes the credentials that Claude Code recognizes out of what the agents' commands get, and `denyInsteadOfPrompting`, which denies a call that would ask for a permission, as `dontAsk` did, which the scrub turns off.
- **Budget:** the workflow reckons with 350,000 output tokens for each trial and 60,000 for the merge, 760,000 together, which "1M" covers. It looks at the budget only before it starts a pair of trials, and nothing stops one that takes more but the user, in `/workflows`. The second round took about 333,000 for its four trials and the merge.
- **The model** stays the one that Claude Code's name `sonnet` stands for, which is Sonnet 5.6 by now; the round's record says which it was.
- **After it**, the Agent commits the round and files its issues, as [How the trials run](261119_074252-trial-apps.md#how-the-trials-run) and [Filing the issues](261119_074252-trial-apps.md#filing-the-issues) say.

### The trials folder

- **The apps:** `support/SPEC.md`; and `thumbs/` with `SPEC.md`, `native/thumb.c`, and the four images of `samples/`. A later round that clears the apps keeps what came with a spec.
- **`.claude/unattended.json`**, as above, and in `.claude/settings.json` `autoMemoryEnabled: false`, so that the agents know racku only from the skill and the documentation.
- **`CLAUDE.md`:**
  - names the two folders;
  - says: send nothing to a real vendor of AI models, and use no key that the environment, or a file outside the app's folder, holds;
  - says: never read `node_modules/racku/.agents/`, which holds this record and others that tell how such an app is built;
  - says to put `timeout -k 5 <seconds>` before a command that may never end, in place of its present advice to give the Bash tool a timeout. That timeout only moves the command to the background, where it runs on until `TaskStop` ends it.
- **The workflow** runs seven apps, and tells each agent first that it is an agent of the workflow that the user asks for, which is running. Its comment no longer names a model.
- **`README.md`** gives the new way to start, how to run some of the apps, and what the budget does, and says that `thumbs` isn't to run without the settings of a round. All seven need "3M", since the workflow reckons with 2.51 million for them.
- **`.gitignore`** gains the empty files that the scrub leaves.

### Bounds and failures

- One agent for each app, both at the same time; and the rest as [before](261119_074252-trial-apps.md#bounds-and-failures).
- **The library's crashes** stay on the machine: it crashes the child process of a device, or, where the agent runs it without one, that program, such as a `bun test`. It touches no file and no network. One that never returns takes a core until its process ends: a device's watchdog ends it, and `timeout` a command's.
- **What the agents' commands can still reach:** the network, the files that the user can read, and what the scrub leaves in the environment: GitHub's tokens, the addresses of proxies with their passwords, what `GIT_CONFIG_VALUE_<n>` holds, and a secret that doesn't look like one. The instructions forbid their use. An agent of a trial has worked under this since the first round; what is new is a spec that is about vendors and keys.
- **A session without the settings of a round** gets the folder's `dontAsk`, as before, with the environment's keys within the commands' reach, and crash reports of what the library crashed under `timeout`. Nothing checks for them, so `README.md` names them first.
- **What the round doesn't reach**, and the release notes don't claim that a trial covered:
  - of `racku/ai`: the generation and decision APIs, OpenAI's Responses API, images and files in chats, reasoning, structured output, the container, and an answer of a real vendor, which would need a key of the user's;
  - of `chassis`: executables, streams, programs that a device starts, and state across a swap;
  - what else came since the third round and no spec calls for, such as `rack dashboard`, `events()`, and the bound on what a device logs;
  - macOS and Windows.

### Where this decision changes others

Those decisions stay, and this one comes first where they differ:

- [The trial apps](261119_074252-trial-apps.md#the-trial-apps) and [A fifth app](261122_005441-trials-of-the-newer-features.md#a-fifth-app-bot): the five apps become seven.
- [The trials folder](261119_074252-trial-apps.md#the-trials-folder): a session of a round denies calls through `denyInsteadOfPrompting` in place of `dontAsk`, and the agents' model is the one that `sonnet` stands for.
- [How the trials run](261119_074252-trial-apps.md#how-the-trials-run): the user starts Claude Code with the settings of a round, and names the apps and a budget that fits them.

## Alternatives

- **All seven apps, cleared, as in the third round.** It would also show whether the changes since then broke what the older apps do, but the suite, the example apps, and the guides' own app hold those behaviors already, and it would take about three times the tokens. A round before a later release can run them. Not chosen.
- **New demands on an app that exists**, as the third round made on `links`, such as an assistant in `chat`. The agent would first have to learn an app that another one wrote, and what it then fell over would be that app's as often as racku's. These two parts fill an app each. Not chosen.
- **A third new app, a gateway that serves each vendor's API and talks to the others**, for the converters alone. `support` gets one such endpoint instead, which reaches the same functions, and the user agreed to two apps. Not chosen.
- **An app that makes images or videos**, for the generation APIs. Their formats are many, and what a stand-in answers would be as the documentation has it, so a trial would show how the client is used but not whether a vendor's API is met. The chat APIs are what most apps start with. Not chosen for this round.
- **Live vendors in `support`.** It would check what no stand-in can, but it needs a key, which the user hasn't given, and an agent that runs without prompts shouldn't hold one. Not chosen.
- **A library in WebAssembly**, or a package from npm, in place of C. WebAssembly can't end its process, and a package that crashes at a given input would have to be found, pinned, and trusted. Not chosen.
- **A spec that asks for many bad images in a minute.** The rack leaves a device that crashes more than three times within 60 s `faulted`, and the limit isn't an option, so the spec would ask for what a `chassis` device can't do. The spec says how rare bad images are instead, as the owner of such an app would know. Not chosen.
- **A spec that leaves out the bad image right after the change.** An app that passes its check would then lose its change in its first minute, whenever a bad image came, and only its log and `status()` would tell. Not chosen.
- **`dontAsk`, without the scrub**, as in the earlier rounds. The agents' commands would get every key of the environment, in a round whose spec is about keys, and crash reports would hold them. Not chosen.
- **A script that `CLAUDE_ENV_FILE` names**, which runs before each command and could unset the keys. It might keep `dontAsk`, but it would have to name each key, and it gives commands no namespace of their own. Not tried, and not chosen.
- **Claude Code's sandbox for the agents' commands**, which its settings can turn on, and which can close the network and files to them. By its documentation, each sandboxed command on Linux has a localhost of its own, so no command could reach the app that another one runs in the background, and hosts that aren't allowed are blocked, which `bun add` needs for the app's packages. Not chosen.

## Impact

- **In `.agents/trials/`:** the two new folders, `.claude/unattended.json`, `.claude/settings.json`, the workflow, `CLAUDE.md`, `README.md`, and `.gitignore`.
- **racku itself:** nothing changes. The guide's example of an agent is corrected in a commit of its own.
- **`AGENTS.md`:** "Current state" names seven app specs and this decision.
- **For the user:** starting the round, with one more argument than before.
- **Spend:** the workflow reckons with 760,000 output tokens; it will take about 200,000 going by the earlier rounds, as the user was told.

## Decision process

1. **What started it,** on 2026-12-25. The user asked for the plan after the `chassis` form had landed. The Agent proposed a round of trials first, with these two apps, and the user agreed to the order: "1. 按你的顺序来" ("1. Go in your order").
2. **What was read and measured,** on 2026-12-25. The Agent read the two decisions on trials, the five specs, the workflow, and the settings of `.agents/trials/`, and built a prototype of each app in `.scratch/thumbs/` and `.scratch/support/`.
3. **Draft 1,** by the Agent (Claude Opus 5.6), on 2026-12-25, with drafts of both specs, the library, and three images in `.scratch/trials/`.
4. **Review, round 1,** on 2026-12-25, by a fresh agent (Claude Opus 5.6), which got the draft, its sources, both specs, and the prototypes. It ran the prototypes' scripts from copies, and probes of its own, without a network. Nine findings, the first five blocking:
   1. (blocking) "which the agent's own time limits bound" is wrong of a library that never returns: Claude Code moves a command past its timeout to the background, where it runs on, and a test's own timeout doesn't end it. → `CLAUDE.md` asks for `timeout`, and Bounds says what ends such a process.
   2. (blocking) "the settings can't prevent it", of what the commands can reach, is wrong: Claude Code has a sandbox, and can take keys out of the environment. → The session starts with the scrub of keys, tried as [Evidence](#evidence) has it. The sandbox is an alternative now, with what rules it out. The spec says that the app's own `model.json` names an address on the machine.
   3. (blocking) The prototype of `support` hadn't gone through an API that went silent for 10 s: its panel ended the response first. And it lost the refund at a restart. → The prototype waits longer in its panel, and keeps refunds in the database. Its check was written anew, by the spec's list, and passes.
   4. (blocking) "arrives whole, with nothing said twice" fails for an answer of 20 s: the agent host interrupts it after its `stopTimeout`, 10 s by default, and the prototype's limit on a model's whole answer ended it too. → The spec names 20 s, and asks for a check of it, steady and across the change. The prototype meets both.
   5. (blocking) "at most" 350,000 tokens for each trial, and 1 million in all, though nothing enforces either. → "reckons with", and who can stop a trial.
   6. One bad image within 60 s of the change takes the device back to its old firmware, and the border goes. → The spec asks that it stays. The prototype meets that with probation turned off.
   7. The list of what the round doesn't reach lacks parts of `racku/ai` and of `chassis`. → Completed.
   8. Unclear in the specs: that the check stops the app when it fails; what `failed` counts; whether `url` has a path; and what the endpoint for other programs answers when the model's API fails. → Said in the specs.
   9. The workflow and `README.md` still say Sonnet 5.5, and extending an app that exists isn't among the alternatives. → Both are now.
   - It doesn't go to Fable, the reviewer said: the tradeoffs are clear, nothing breaks, and no security rule changes. The Agent agreed.
   - Not checked by the reviewer: which model `sonnet` names, and macOS and Windows.
5. **Measured for draft 2,** on 2026-12-26: `bun check.ts` of both prototypes, as [Evidence](#evidence) has it, and the trial session's environment, with six short sessions of Claude Code on Haiku 5.5 in a scratch folder. The Agent added the third bad image, and how rare they are, since a fourth crash within a minute would leave the device `faulted`.
6. **Draft 2,** by the Agent (Claude Opus 5.6), on 2026-12-26.
7. **Review, round 2,** on 2026-12-26, by another fresh agent (Claude Opus 5.6), which got draft 2, its sources, both specs, the prototypes, and the transcripts of the Agent's sessions. It ran checks of its own, with stand-ins that it wrote by hand. Nine findings, the first blocking:
   1. (blocking) The scrub turns `dontAsk` off, so a call outside the allowed ones would stop the round at a prompt. The Agent's probe had missed it, since its sessions weren't interactive and none of their calls lay outside the list. → The round starts with `denyInsteadOfPrompting` too, both in one file. Tried in interactive sessions, with denied calls, and with `rack start` and `rack ctl reload` from separate commands, as [Evidence](#evidence) has it. "Where this decision changes others" names the two further sections, and `CLAUDE_ENV_FILE` is among the alternatives.
   2. "Both can", of the prototypes, was wrong. In `thumbs`, one bad image sent four times at once reached the library four times and left the device `faulted`, an empty body got 422, and its test called a function that the bench doesn't have. `support` had no `bun test`, and gave out the key when the API repeated it in an error. → Both prototypes were corrected, and both specs and their lists of checks now ask for this.
   3. A stand-in can hide that the model isn't told what a tool takes: the prototype's tools reached it without a schema, as those of the guide's own example do. Its stand-ins also used racku's converters, so that a fault of theirs would sit on both sides. → The spec has stand-ins written without racku, which know of the tools only what a request says. The prototype's are the ones that the reviewer wrote, and its tools give a JSON Schema. The guide's example is corrected before the round.
   4. The scrub leaves empty files, which the round's commit would take. → `.gitignore` names them.
   5. The bounds on crashes left out the system's crash reports, which hold the environment. → Bounds, Evidence, and `README.md` say so.
   6. Statements that differed from their sources: which command ended the program that never returns, and that `timeout -k 5` wasn't tried; six sessions, not five; "none of the environment's keys", though the probe listed only names that look like keys; that "nobody would hear of" a lost change; and "two faults". → Tried anew, or reworded.
   7. The times of `support` hold for a quiet disk only: with other agents busy, a message of another chat waited 36 s, among 40 such messages. → The spec names three other chats, and so does the prototype's check; Evidence says under what conditions it ran.
   8. The record gives solutions away, since each app's `node_modules/` holds it. → `CLAUDE.md` forbids that folder by name.
   9. Gaps in the specs: what a request that isn't one, and a silent API, get from `/v1/chat/completions`; what becomes of an answer that a killed app cut off; and that three images at once with which the library never returns take nearly the 10 s allowed. → The specs say so, and allow 15 s.
   - It doesn't go to Fable, the reviewer said, as long as a call outside the allowed ones is still denied without a prompt, which it is. The Agent agreed.
   - Not checked by the reviewer: an interactive session under the scrub, `denyInsteadOfPrompting` itself, which model `sonnet` names, and macOS, Windows, and real vendors.
   - Early on, the reviewer ran the library outside a namespace of its own, and the system wrote two crash reports, which it removed.
8. **Measured for draft 3,** on 2026-12-26: both prototypes, corrected, with their checks and tests; four interactive sessions of Claude Code in a scratch folder, on Haiku 5.5, the first and the last with the scrub alone, the last of which stopped at a prompt, and two with the settings of a round; and the rehearsal, with the agents on Sonnet 5.6. The first session showed that agents get the user's request and what Claude Code remembers of the repository, which no review had found: the workflow and the folder's settings now see to both.
9. **Draft 3,** by the Agent (Claude Opus 5.6), on 2026-12-26.
10. **Review, round 3,** on 2026-12-26, by a third fresh agent (Claude Opus 5.6), which got draft 3, its record, its sources, both specs, the staged files of the trials folder, the prototypes, and the transcripts of the Agent's sessions. It ran both prototypes' checks and tests, probes of its own, and the gates. Its verdict: accept after changes of wording. Six findings, none of them blocking:
    1. The scrub is stated too absolutely: it recognizes a credential by its name or its shape, and leaves more than GitHub's tokens. → Reworded in Evidence, in "The round", and in `README.md`; Bounds lists what stays.
    2. That the other five apps would cost "as much again" is wrong: by the workflow's own reckoning, they take 1.81 million tokens, and these two 760,000. → "more than twice what these two do".
    3. "Five short sessions", in the entry on what was measured for draft 2, were six. → Corrected there.
    4. That the round waits for the two decisions and for the guide's example stood under Background only. → "The round" says so.
    5. Not every call outside the allowed ones is denied: `git log` ran, since commands that only read ask for no permission. → Evidence, "The round", and `README.md` say so.
    6. "Either" could be read, in the spec of `support`, as covering an answer that ends early. → The spec names the two that come with an error as the body.
    - Of round 2's findings, it held all resolved but for the guide's example, which is corrected before the round, and the sixth, whose rest its own first and third findings name.
    - It doesn't go to Fable, the reviewer said: the tradeoffs are clear, nothing breaks, and no security rule is weakened. The Agent agreed.
    - Not checked by the reviewer: macOS, Windows, and real vendors; a real round, and whether the agents finish each app within 350,000 tokens; the two decisions that the round waits for, and `support` on `main` without them; and the user's quoted answer.
11. **Open questions:** there was none.
12. **Accepted by the Agent** (Claude Opus 5.6), on 2026-12-26, under [Agents accept decisions on their own](261210_204253-agents-accept-decisions.md). The changes after round 3 are of wording, as its findings asked.
13. **What wasn't checked:** what round 3 names; and both apps' prototypes on anything but the Agent's machine, with Linux.

## Implementation

- Built on 2026-12-26, once [the events decision](261226_001038-events-across-swaps.md) and [the agent host's](261225_232340-agent-host-while-it-stops.md) were, and the guide's example was corrected:
  - `.agents/trials/support/SPEC.md`, and `.agents/trials/thumbs/` with `SPEC.md`, `native/thumb.c`, and the four images of `samples/`;
  - `.agents/trials/.claude/unattended.json`; `ROUNDS` in `.agents/trials/.claude/workflows/racku-trials.js`; and `CLAUDE.md`, `README.md`, `.gitignore`, and `.claude/settings.json` in `.agents/trials/`.
- The Agent's prototypes of both apps passed their tests and their checks on racku as the round gets it: `support` 4 tests and 30 checks, and `thumbs` 5 tests and every check.
- The fourth round ran on 2026-12-27: the user started it from a session in `.agents/trials/`, with the settings of a round. It is recorded in its own commit, `a285374`. On racku `95157f4`, both apps were built and passed their tests, their checks, and their changes while running, in 12 minutes, for about 114 000 output tokens. `support` read racku's source for three problems, and `thumbs` for none. The merge gave eleven problems, issues #31 to #41, and left out two denials of shell commands as the agents' own mistakes.
  - #31 is fixed in the code (`440e0f4`), and so are the defects of the chat formats that it led to (`e53570c`, `d2142d5`); #32 to #34, #38, and #39 in the documentation of `racku/ai` (`56b8c5c`); and #37, #40, and #41 in the guide to faults and its neighbors (`4acee9c`).
  - #35 led to [A manifest can give the start options that tune its rack](261227_205737-start-options-in-the-manifest.md), and #36 to [A hot swap goes on with the new instance when the old one hangs or dies](261227_210334-hot-swaps-of-hung-devices.md). Both are implemented. #35 stays open for a `probation` of a single device's own.
