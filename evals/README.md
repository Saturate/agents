# Evals

Blind A/B tests of instruction text (a CLAUDE.md section, a proposed rewrite, a skill body) against the `claude` CLI. Each arm gets the same prompts. One judge call grades every arm's answer to a prompt side by side under shuffled labels, so it can't tell which instructions produced which answer.

For skills and plugins, use the built-in `claude plugin eval` instead: it runs real tools in a sandbox and adds a no-plugin baseline. This harness is for comparing several versions of a piece of text.

## Run

```bash
python3 -I evals/harness.py all \
  --suite evals/suites/pr-description \
  --arm none=none \
  --arm current="claude/CLAUDE.md#Pull Request Descriptions" \
  --arm paragraphs=evals/suites/pr-description/arms/paragraphs.md
```

`arms/paragraphs.md` is the PR rule before lists replaced it, kept as the baseline for the next change.

An arm is `name=none`, `name=path`, or `name=path#Heading`, which takes one section of a markdown file so the eval always reads the live rules. Several headings (`path#Description#Examples`) join their sections in that order. A path may start with `~`. `all` runs `run`, `judge` and `report` in turn; each step can also run alone with `--results <dir>`. Runs resume: rerun the same command with the same `--out` and finished calls are skipped.

Results go to `<suite>/results/<timestamp>/`, which git ignores: `meta.json` (model, effort, CLI version, a hash of each arm's text), `responses.jsonl`, `scores.jsonl` and `report.md`.

## Defaults and why

| Setting | Default | Reason |
| --- | --- | --- |
| `--model` | `claude-opus-5-5` | Pinned, so runs compare across days. |
| `--effort` | `medium` | Isolation drops your saved effort, and the CLI default thinks for minutes on short prompts. |
| `--safe-mode --strict-mcp-config --tools ""` | always on | Without them, plugins, MCP servers and your CLAUDE.md leak into every arm, including `none`. |
| Appended system prompt | "This session has no tools..." | Claude Code's system prompt tells the model to use tools; with none available, Opus 5.5 writes fake tool calls as text and loops. |
| `--max-usd-per-call` | 1.0 | Caps a runaway call. |
| Call timeout | 600 s | Same. |

## Suites

A suite is a folder with `suite.json` (dimensions with weights that sum to 1, a one-line description per dimension, and what counts as a blocker) and `cases.jsonl` (`id`, `prompt` or `prompt_file`, and `criteria` the judge checks).

- `responses`: 13 prompts for terminal reply shape. Taken from [ayghri/i-have-adhd](https://github.com/ayghri/i-have-adhd) (MIT), minus `agent-owned-edit`, which can't pass without tools.
- `pr-description`: 13 merged PRs from this repo, from a one-line fix to a 51k-character diff. `build_prompts.py` regenerates the prompts with `gh`; the author notes carry only the testing the original description reported.

Suites built from client code (diffs, notes, results) live outside this repo, for example `~/.local/share/claude-evals/<suite>/`; pass that folder to `--suite`.

## Reading a report

The judge is the same model that wrote the answers. Re-grading identical answers moved one arm's blocker count from 1 to 5, so differences under about 0.1 in the weighted score are noise at 3 trials. Read the per-case table and the blocker notes before trusting a small win. Output tokens and characters are reported next to the score because a shorter answer only gains a little through concision.
