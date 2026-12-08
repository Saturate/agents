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

An arm can also be `name=case:<field>`, which answers every prompt with that field of the case instead of calling the model, for example the description a human actually shipped. It is graded blind with the rest.

## Rate them yourself

```bash
python3 -I evals/harness.py rate --results <results dir>
```

This starts a local page on `127.0.0.1` with one screen per prompt: the task notes and the diff on the left, the answers on the right as A, B, C, rendered as markdown. Rank them best first with their letter keys, flag one you'd have to rewrite with Shift and its letter, add a note, and press Enter to save and move on. Labels are shuffled separately from the model judge's, and the browser never learns which arm wrote what. It rates trial 1 only (`--trial` picks another), since one human pass per prompt is enough.

Ratings go to `human-scores.jsonl` in the results folder as you save, so you can stop and come back. `report` then adds each arm's mean rank, first places and rewrite flags, plus how often the model judge picked the same best answer and the same order for each pair. That agreement figure is how far to trust the model's scores.

The server binds to 127.0.0.1, checks the Host header, and needs the token from the URL fragment it prints. The page loads marked and DOMPurify from cdnjs; the diffs and answers never leave your machine, and images in answers show as `[image]` text instead of loading.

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

## Lessons from the PR description runs

These cost whole runs to learn; check a new suite against them before spending one.

- **The notes must not contain the answer.** For three runs the author notes were the original PR description itself, so every arm rewrote it and the `original` arm was a copy of its own prompt. A rule that came first on that setup (lists with headings) came last once the notes were neutral. Give facts, not prose: a flat list under fixed headings, no more than five words copied in a row, and a check that every number, path, `!id`, URL and command survived.
- **The notes must hold every fact an answer may use.** With condensed notes, the judge marked real facts in the human-written original (a Figma link, extra test runs) as invented, and the original drew 14 blockers.
- **The model judge is not the person who reads the PRs.** On 15 DCC PRs it picked the same best answer as a blind human ranking 6 times and agreed on 57% of pairwise orderings. Writing the human's rating notes into the rubric raised that to 69%, measured on the same answers, so it still needs a check on new ones. Rate a run with `rate` before a format decision rests on it.
- **Score what the reader sees.** Azure DevOps expands `!id` and `AB#id` into titles, so a short paragraph holding two references reads as a block of text. A suite's `refs.json` makes the judge and the rating page see the expanded form.
- **Wording that leaves a slot gets it filled.** "Each with its reason" produced invented reasons, "Cause: X. Fix: Y." invented causes, "say what's missing" produced notes addressed to the author, and a required screenshot table produced placeholder image links. When an eval shows invented content, look for the instruction that asked for something the notes didn't have.
