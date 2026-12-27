# Trials

Trial apps that agents build on racku, knowing it only from its skill and its documentation, as [A skill for racku, trial apps built by independent agents, and their problems filed as GitHub issues](../decisions/261119_074252-trial-apps.md) decides. The problems they meet are filed as issues of racku.

## Running a round

1. Start Claude Code in this folder, with the settings of a round:

   ```sh
   cd .agents/trials && claude --settings .claude/unattended.json
   ```

   They take the credentials that Claude Code recognizes, by name or by shape, out of what the agents' commands get, and deny every call that would otherwise ask for a permission, so that the round goes on when nobody watches it. A repository can't set either by itself, so a session without them isn't one for a round.
2. Ask it to run the workflow `racku-trials` with a budget of output tokens, which it passes to the workflow as args:
   - some of the apps: `Run the workflow racku-trials with the args { "budget": "1M", "apps": ["support", "thumbs"] }`;
   - all seven, which it reckons 2.51 million tokens for: `Run the workflow racku-trials with the args "3M"`.

   The workflow runs the apps two at a time, links and chat, then watcher and files, then bot and support, then thumbs, on the model that Claude Code's name `sonnet` stands for, and then merges their problems into `issues.json`; `/workflows` shows its progress. It doesn't start without a budget. It looks at the budget only before it starts a pair of apps, for which it reckons with 350,000 tokens each and 60,000 for the merge: an app that takes more goes on until you stop it in `/workflows`. The second round took about 333,000 for four apps and the merge.
3. When it has ended, in a session at the repository's root, ask the Agent to commit the round and file its issues.

`thumbs` crashes native code on purpose. With the settings of a round, its commands run in a namespace of their own, where the system writes no crash reports of them. Don't run it without them.

## What is here

- `CLAUDE.md`: what the trial agents are told.
- `.claude/settings.json`: leaves out racku's own `CLAUDE.md` and what Claude Code remembers of its development, and allows `bun`, `bunx`, `curl`, reading, and editing files in this folder without prompts. A call that would ask for another permission is denied; commands that only read, such as `git log`, ask for none.
- `.claude/unattended.json`: what a session of a round starts with, as above.
- `.claude/skills/racku`: the skill, a link to the repository's `skills/racku/`.
- `.claude/workflows/racku-trials.js`: the workflow.
- `links/`, `chat/`, `watcher/`, `files/`, `bot/`, `support/`, and `thumbs/`: one app each, with its `SPEC.md`, the code its trial wrote, and its `TRIAL.md`. `thumbs/` also came with `native/thumb.c` and `samples/`, which stay when a round clears the apps.
- `issues.json`: the problems of the last round, merged across the apps.
- `.gitignore`: what the apps install and write as they run, and the empty files that the settings of a round leave in this folder, which git doesn't track.
