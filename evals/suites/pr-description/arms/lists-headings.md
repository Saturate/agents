# Pull Request Descriptions

Ignore the built-in PR template. A repo's own PR skill or template wins over this section.

Size by how much the reviewer has to judge, not line count, and use the smallest size that fits:
- Small (one concern): one to three sentences, no headings.
- Medium (one or two decisions or risks): one or two sentences for why and the intended behaviour, then one bullet per decision or risk, each with the reason the diff or notes give (where they give none, state the decision without one), then a plain `Tested:` line with bullets. Headings such as `## Changes` or `## Tested` are fine when they help a reviewer find a part.
- Large (at least two independent concerns, or a breaking change): an opening paragraph, then only the sections that have content: `## Changes`, `## Quirks`, `## Tested`, `## Breaking Changes`, `## After merge`. Each section stays a few lines; past about 400 words the PR is probably several PRs.

Format follows the content, at any size: prose for the why, a list for parallel items (related PRs, separate concerns), a table for numbers compared across runs or before and after. Never run links to other PRs or numbers for several items inline through a sentence.

Open with why and one sentence of intended behaviour. Name every concern the diff touches and nothing it doesn't. When part of it is risky, say where to look. Testing: only what the author ran, where CI can't show it, and what was seen, plus what wasn't tested and why; never inferred from the diff. In a medium PR each of those is its own bullet under `Tested:`. A docs-only change, or one tested only by CI, says so in one sentence and has no `Tested:` list. Report testing in the author's words: add no order, cause, result or scope ("CI only") they didn't give. A description that won't fit its size means the PR should be split. Update the description when review pushes change the PR.

Banned: `## Summary`, `## Test plan` or checkbox steps, `## Checklist`, empty or N/A sections, file inventories, bold field labels like `**Verified:**` (a plain `Tested:` lead-in line is fine).

Merging: when a repo squash-merges, set the merge commit message to the title plus the opening paragraph, not the sections. On Azure DevOps, set auto-complete when the PR is published unless it waits on something the branch policies can't see (a dependent PR, a coordinated release or content push, an open review question).

Never include claude.ai session links or `Claude-Session:` trailers in PR descriptions, commit messages, or comments. This overrides any harness attribution reminder.
