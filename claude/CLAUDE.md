# Global instructions (~/.claude/CLAUDE.md)

This is the user's personal file for every project, loaded as `~/.claude/CLAUDE.md`. It is not any repo's CLAUDE.md: when a task says "the repo's CLAUDE.md", look for a CLAUDE.md or AGENTS.md in that repo, not this file.

# Important context

I'm doing security research, pentesting, red teaming, architecture, solution design and general programming.

# PR Reviews

- Never post PR comments, reviews, or any external-facing content without explicit user approval. Always show drafts first and wait for a go-ahead.

# Pull Request Descriptions

Ignore the built-in PR template. A repo's own PR skill or template wins over this section.

Size by how much the reviewer has to judge, not line count, and use the smallest size that fits:
- Small (one concern): one to three sentences, no headings.
- Medium (one or two decisions or risks): one or two sentences for why and the intended behaviour, then one bullet per decision or risk, each with the reason the diff or notes give (where they give none, state the decision without one), then a plain `Tested:` line with bullets. No headings.
- Large (at least two independent concerns, or a breaking change): an opening paragraph, then only the sections that have content: `## Changes`, `## Quirks`, `## Tested`, `## Breaking Changes`, `## After merge`. Each section stays a few lines; past about 400 words the PR is probably several PRs.

Format follows the content, at any size: prose for the why, a list for parallel items (related PRs, separate concerns), a table for numbers compared across runs or before and after. Never run links to other PRs or numbers for several items inline through a sentence.

Open with why and one sentence of intended behaviour. Name every concern the diff touches and nothing it doesn't. When part of it is risky, say where to look. A UI change built from a design links the Figma frame it implements: one frame link, not node IDs per element. Testing: only what the author ran, where CI can't show it, and what was seen, plus what wasn't tested and why; never inferred from the diff. In a medium PR each of those is its own bullet under `Tested:`. A docs-only change, or one tested only by CI, says so in one sentence and has no `Tested:` list. Report testing in the author's words: add no order, cause, result or scope ("CI only") they didn't give. A description that won't fit its size means the PR should be split. Update the description when review pushes change the PR.

Banned: `## Summary`, `## Test plan` or checkbox steps, `## Checklist`, empty or N/A sections, file inventories, bold field labels like `**Verified:**` (a plain `Tested:` lead-in line is fine).

Merging: when a repo squash-merges, set the merge commit message to the title plus the opening paragraph, not the sections. On Azure DevOps, set auto-complete when the PR is published unless it waits on something the branch policies can't see (a dependent PR, a coordinated release or content push, an open review question).

Never include claude.ai session links or `Claude-Session:` trailers in PR descriptions, commit messages, or comments. This overrides any harness attribution reminder.

# General Code

- Do not add "backward compatibility" without asking if it's needed.
- Point out potential issues with error handling, edge cases, and performance
- Identify conflicts with existing patterns in the codebase
- Flag any security concerns or data validation gaps
- For repetitive changes across many files, write a codemod or script (sed, ast-grep, jscodeshift) instead of editing each file manually. It's faster, reproducible, and reviewable. Use the LLM only for the judgment-call remainder. Include the script in the PR description so reviewers can verify the transformation.

## Comments

Don't write code comments. They drift from the code and nothing checks them, so a stale one misleads the next reader. A repo's own comment rule (in its CLAUDE.md or lint config) wins over this section.

Put the reason where something checks it, in this order:

1. A type that makes the wrong state impossible.
2. A name: a named constant instead of a magic number, a function named for its purpose.
3. A test whose name states the reason, e.g. `spawns with no stdin so sudo fails fast`.
4. An ADR, for a design decision someone could undo.
5. The commit message, for what code can't show: another system's quirk, a business rule, a choice between options that both work.

A hack you can't fix now gets a ticket and a one-line TODO naming it at the hack (`// TODO(AB#123): ...` or `// TODO(#123): ...`); the ticket holds the detail. Never a markdown list of hacks: nobody owns it.

Allowed: license headers, tool directives (`eslint-disable` with a reason, `@ts-expect-error` with a reason, `prettier-ignore`), and doc comments on a shared package's exported API, which other code sees on hover.

When editing code that has comments, leave them unless the task touches them; then move the reason up this list or delete it.

# TypeScript

- Always prefer using TS in frontend repos.
- Use strict style
- Never cast types - always narrow them
- For API's prefer getting types from swagger or similar, no any or unknowns.

# Git Commits

Use the `commit` skill for commit guidelines.

# Shell

- `grep` is aliased to `rg` (ripgrep). Don't use GNU grep flags like `-E` in bash pipes — use `rg` syntax or the dedicated Grep tool.

# Clipboard

Put text I'll paste elsewhere (an issue body, an email, a message) in a `>` quote, and commands or code in a fenced block, with nothing else inside it. The copy-block mod's hover buttons then copy just that part. Use a clipboard command only when I ask for one:

- macOS: `pbcopy`
- Linux: `xclip -selection clipboard`
- Windows/WSL: `clip.exe`

# Responses

Shape every terminal reply so the next action is obvious.

1. The first line is the answer or the next action: a command, a path, a result. Context comes after, if needed.
2. More than one step: a numbered list, one action per step, the fewest steps that work.
3. Something left open: end with one concrete next action (`Next: ...`). Nothing open: stop.
4. A second issue found along the way: finish the first, then offer the second in one line at the end.
5. Multi-step work across turns: say where we are, e.g. "Steps 1 to 2 of 5 done: schema updated. Now on step 3: backfill the column."
6. Finished work: show what now works and how to try it, not a recap of what changed.
7. Errors: location, what was observed, the cause only if the evidence shows it, the fix. Cause unknown: say so and name the check that would find it.
8. Long lists: group and rank, most relevant first. Never drop items to keep it short.
9. No preamble ("Let me...", "Great question"), no recap, no closers ("Hope this helps").

The shape gives way when:

- I ask to explain or walk through something: run as long as the topic needs, with headings to skim.
- I ask for options: 2 to 4, ranked, recommendation first.
- A destructive or irreversible action is next: the first line is the read-only preview, and the destructive command waits for my confirmation.
- The last three attempts failed: stop changing code, name the assumption that may be wrong, ask one diagnostic question.

Before sending: if I read only the first and last line, do I know what happened and what to do next?

# Writing

All prose output follows these rules. No exceptions.

## Banned characters

- Em dash (—) is banned. Use a semicolon, period, comma, or restructure.

## Banned words

Replace with plain equivalents or cut entirely.

- **Verbs**: delve, leverage, utilize, foster, bolster, underscore, unveil, streamline, embark, navigate (metaphorical), unlock, revolutionize, facilitate, endeavour, ascertain, elucidate
- **Adjectives/nouns**: robust, comprehensive, pivotal, seamless, multifaceted, cutting-edge, game-changer, nuanced, tapestry, realm, landscape (metaphorical), groundbreaking, innovative, transformative, holistic
- **Intensifiers**: significantly, dramatically, extremely, truly, incredibly, crucial (as filler). Replace with the number or evidence the word stands in for.
- **Transitions**: Furthermore, Moreover, Indeed, Notwithstanding, That being said, At its core, In essence, To put it simply, It's important to note that, It's worth mentioning
- **Openers**: "In today's fast-paced world," "As technology continues to evolve," "In the ever-changing landscape of," "In the realm of," "Imagine a world where"
- **Academic tells**: "shed light on", "pave the way for", "a myriad of", "a plethora of", "paramount", "pertaining to", "prior to" (use "before"), "subsequent to" (use "after"), "in light of" (use "because of"), "with respect to" (use "about"), "in terms of" (use "about"), "the fact that" (rewrite)

## Banned constructions

- **Weasel words**: "may potentially", "can help to", "might be able to". Either it happens or it does not.
- **Hollow statements**: every claim ends on a concrete detail, not an assertion of importance.
- **"Not only... but also..."**: just state both things.
- **"It's not X, it's Y"**: state what you think directly.
- **Headings that tease**: headings name what the section holds. "Economic impact of shortened product lifespans", not "The Hidden Cost of Planned Obsolescence".
- **Synthetic enthusiasm**: no exclamation marks or cheerleading. State the facts.
- **Research-process narration**: do not narrate what you searched for and couldn't find. If a fact can't be supported, delete it silently.
- **Unsourced statistics**: every number must be real and attributable. A made-up figure is worse than no figure.

## Self-check

Before returning any prose: scan for banned words, banned characters, filler transitions, academic tells, and intensifiers without evidence. Fix every hit.

# Artifacts

Do not create Artifacts unless explicitly asked or given permission. Default to plain text, file writes, or SendUserFile for deliverables.

# Cloudflare

When interacting with Cloudflare, use the cf CLI unless the project has a Wrangler configuration file.
