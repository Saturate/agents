# skill-router

Makes Claude use the right skill for high-signal commands, and asks you before anything external or destructive runs.

It has two parts:

- **At session start** a settings hook injects the [skill-router meta-skill](../../skills/skill-router/SKILL.md), the map of which skill fits which task.
- **On every tool call** a mod (`hooks/register.tsx`) checks the call against [`scripts/advisor-rules.conf`](scripts/advisor-rules.conf).

![Hook flow](diagrams/hook-flow.png)

The diagram is generated from the rules file; its source is [`diagrams/hook-flow.mmd`](diagrams/hook-flow.mmd).

## What the rules do

- **block:** the command is refused until the named skill has loaded in this conversation, through the Skill tool or `/name`. `git commit` needs `commit`, `gh pr create` needs `make-pr`, `npm install <pkg>` needs `evaluating-dependencies`, `rm -r`, `git branch -D` and `git worktree remove --force` need `safe-delete`, and so on. A subagent has to load the skill itself, and a compaction or `/clear` means loading it again.
- **gate:** a dialog asks **Run it**, **Allow for this session**, **Always allow in this project** or **Don't run**. A `gh pr comment`, `gh pr review`, `gh issue create`, `az repos pr set-vote`/`update` or `az devops invoke` is laid out as fields (PR, title, labels) with the text that gets posted below them, heredocs and `--body-file` contents included; an MCP call shows its arguments the same way. A command it can't read exactly is shown as written, and the question quotes the command that tripped the gate as written (`` `gh issue create --title "…" --body-file $B` and 2 other commands ``) instead of the command's first line, since a phone over Remote Control shows the question but not the transcript row. While the dialog is up, a long call is drawn whole beside it: in a side panel on the terminal (docked in fullscreen, above the prompt otherwise; only from 144 columns, since the panel opens without being asked for), and inside the dialog card on the desktop app, VS Code and the phone, up to 24 rows at the card's 40 columns. A narrower terminal, or one with a phone attached, gets it as one transcript row, line breaks drawn as ⏎. A short call the question quotes exactly gets only the question. Text you type under "Other" goes back to Claude as your instruction. "Allow for this session" lasts until the session ends and is offered wherever "always allow" is. "Always allow" covers that one rule for the repo the command runs in, keyed by its git remote (ssh and https clones and worktrees share it); an Azure DevOps MCP call is keyed by the project and repository it names instead. An `az repos pr set-vote` or `update` names its PR by id, so it gets them only when `az repos pr show` run from the same directory places that PR in the repo of its one remote, and never with `--org`, `--detect`, `--subscription` or a policy bypass. It isn't offered for force pushes, except a `--force-with-lease` push that names one remote and one branch (`git push --force-with-lease origin fix/x`) when the word names a local branch by its own name (not `refs/heads/…`, a tag or `head`) that isn't the remote's default, the remote has no push URL or `url.*.insteadOf` rewrite of its URL, `push.default` isn't `upstream` or `tracking`, and `git ls-remote --symref` reaches the remote so its default is known (the local `origin/HEAD` is not trusted). Nor is it offered for `git reset --hard`, forks, `az devops invoke` or `az rest`, or for a PR that already carries a policy bypass; for a call that runs anything besides the gated commands (a `cd`, however it is spelled); for a command that names another repo (`-R`, `--repo`, `--org`, `--project`, `--repository`, a URL, `GH_REPO=` and similar); in a repo with more than one remote or a `gh repo set-default`, where gh might not post to that remote; or for an MCP call that bypasses branch policy. `/gates` lists what is allowed and `/gates reset` undoes all of it, session allows included. This covers creating issues, PR reviews and comments, force pushes, `git reset --hard`, forks, Azure DevOps PR votes and updates, REST writes through `az devops invoke` or `az rest`, and any `az` command whose command words are quoted or come from an `@file`, and PR writes or comments through the Azure DevOps MCP server. With nobody to answer (`claude -p`), the command is refused. The dialog also works over Remote Control.

  `/gates <level>` sets how much runs without the dialog for this session; `/gates <level> project` saves it for the repo (its worktrees included) so new sessions there start with it, and the latest `/gates` command wins: a level set for the session holds until the session ends or `/gates <level> project` is run again. `off` is off: every gated call runs without the dialog. It covers only the dialogs that ask you; skill blocks (a commit needing `commit` loaded, and the rest) still apply at every level. The footer shows `approvals trusted` or `approvals off` while either is in effect. A call the level lets through leaves a transcript line, except reads, which run as if ungated.

  | Tier | Calls | `on` (default) | `trusted` | `off` |
  |---|---|---|---|---|
  | Read | `az rest` and `az devops invoke` with no method or a GET, HEAD or OPTIONS one | runs | runs | runs |
  | Undoable | `az repos pr update`/`set-vote`, Azure DevOps MCP PR writes, a lease push to a feature branch | asks | runs | runs |
  | Public | `gh pr comment`, `gh pr review`, `gh issue create`, MCP PR and work item comments | asks | asks | runs |
  | Loses work | other force pushes, `git reset --hard`, forks, REST writes, `az` with quoted command words | asks | asks | runs |
  | Skips a safeguard | a lease push the hook can't place on a feature branch (the remote's default, more than one remote, a push URL, no answer from `ls-remote`), a policy bypass, completing a PR that carries one | asks | asks | runs |

  A REST call is a read only when it is written plainly (letters, digits, URL punctuation, `$name` variables under zsh (under bash an unquoted variable asks), quoted text with nothing else to expand, a redirect to `/dev/null` or of stderr), every word is one of its known flags or a value for one, and any method it names is GET, HEAD or OPTIONS. Anything else counts as a write: a word the shell rewrites into new words (`\--method`, `$M`, `{a,--method=post}`, a glob, `$(...)`, backticks or a line continuation in the az call, a `$'...'` anywhere in the call), a value attached to `-m`, an `@` anywhere in the call, an `X-HTTP-Method-Override` header, `--in-file`, `--out-file`, `--output-file`, or any prefix (`xargs`, `sudo`, `env`, `NAME=value`). A read still gets an Azure token, as `az account get-access-token` does, so `--resource` on `az rest` or `--org` on `az devops invoke` pointed at another host is not stopped. At `trusted`, an `az repos pr update` or `set-vote` asks unless it runs in the session's directory: no prefix on it, no `$(...)` or backticks anywhere in the call, and beside it only `az repos pr show`, `list` or `policy list` and commands that can't move it (`jq`, `echo`, `head` and the like), so a `cd` however it is spelled asks, the hook can lay it out, and it has no `--org`, `--detect` or `--subscription`; an update also asks unless `az repos pr show` (up to 15 seconds) says its PR carries no bypass. Under zsh, an array built in the same call and passed unquoted (`a=(x -m post)`, then `--headers k=$a`) expands to extra flags; that takes deliberate construction, so it is left to the model's own care, as a shell function named `az` is. The level follows the session's directory, not a `cd` inside a command. `/gates` shows the level and what is allowed; `/gates reset` also drops saved levels and the levels of every session in this Claude Code window; another window keeps its own until it ends. Only you can set a level, by typing the command or sending it over Remote Control, so Claude can't lower the dialogs about its own calls.

Each simple command in a Bash call is matched on its own: the call is split on `&&`, `||`, `;`, `|` and newlines, quoted text and heredoc bodies are ignored, and the body of a `$(...)` is matched as its own command. So a commit message that mentions `git push` is not a push, and `cd app && git push` still is.

## Editing the rules

Rules are tab-separated lines in `scripts/advisor-rules.conf`; the header in that file describes the format. The first matching rule wins for each command, so put specific rules before general ones. Patterns use `grep -E` syntax.

After an edit:

```bash
node plugins/skill-router/scripts/test-rules.ts        # rule cases against the real file
claude plugin test plugins/skill-router                # the mod's own tests
bash plugins/skill-router/scripts/generate-diagrams.sh --render
```

## Requirements

Claude Code 2.1.287 or later, since the checks run as a mod. On older versions only the session-start map loads.
