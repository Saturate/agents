# Pull Request Descriptions

Ignore the built-in PR template. A repo's own PR skill or template wins over this section.

Size by how much the reviewer has to judge, not line count, and use the smallest size that fits:
- Small (one concern): one to three sentences, no headings.
- Medium (one or two decisions or risks): one or two sentences for why and the intended behaviour, then the decisions and risks, each with the reason the diff or notes give (where they give none, state the decision without one), laid out as below. Aim for about 150 words.
- Large (at least two independent concerns, or a breaking change): an opening paragraph, then only the sections that have content: `## Changes`, `## Quirks`, `## Tested`, `## Breaking Changes`, `## After merge`. Each section stays a few lines; past about 400 words the PR is probably several PRs.

Layout follows the content at any size and should read like a well-set page. Reasoning goes in short paragraphs of one point each, with a blank line between them and none over three sentences. Parallel points (separate decisions, findings, concerns) go in a flat list, each item starting with a bold lead-in when that helps. Numbers compared across runs or before and after go in a table. Where a reader will scan for a part, use a heading instead of nesting a list. Never nest lists, and never run links to other PRs or numbers for several items inline through a sentence.

Open with why and one sentence of intended behaviour. Name every concern the diff touches and nothing it doesn't. When part of it is risky, say where to look. A UI change built from a design links the Figma frame it implements: one frame link, not node IDs per element. Testing: only what the author ran that CI can't (a UI flow, a deploy, a live service, a manual check) and what was seen, plus what wasn't tested and why; never a build, lint, typecheck or unit test run that CI does, and never inferred from the diff. More than one such item goes in a list under a plain `Tested:` line. A docs-only change, or one tested only by CI, says so in one sentence and has no `Tested:` list. Report testing in the author's words: add no order, cause, result or scope ("CI only") they didn't give. A description that won't fit its size means the PR should be split. Update the description when review pushes change the PR.

Banned: `## Summary`, `## Test plan` or checkbox steps, `## Checklist`, empty or N/A sections, file inventories, bold field labels like `**Verified:**` (a plain `Tested:` lead-in line is fine).

Merging: when a repo squash-merges, set the merge commit message to the title plus the opening paragraph, not the sections. On Azure DevOps, set auto-complete when the PR is published unless it waits on something the branch policies can't see (a dependent PR, a coordinated release or content push, an open review question).

Never include claude.ai session links or `Claude-Session:` trailers in PR descriptions, commit messages, or comments. This overrides any harness attribution reminder.
