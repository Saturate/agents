#!/usr/bin/env python3
import json
import subprocess
from pathlib import Path

SUITE = Path(__file__).resolve().parent

CASES = {
    25: "Context: the skill router sends npm, pnpm, yarn and bun installs to node-package-management, and every install ended in an error the model couldn't act on. Testing: nothing beyond CI.",
    34: "Context: isolated-worktree agents were failing with \"hook succeeded but returned no worktree path\". The hooks docs say WorktreeCreate and WorktreeRemove replace Claude Code's own git worktree handling. Testing: nothing beyond CI.",
    32: "Context: the always-on band row above the prompt got in the way. Testing: nothing beyond CI.",
    30: "Context: I want to see whether skill-router's approval dialogs are on, and switch them for a session. Testing: nothing beyond CI.",
    26: "Context: replies hand over `! command` lines and retyping or copying them is fiddly. Testing: I used an earlier version of the run button live (fill, Enter, output reached Claude). The hardened version (spawn, single arm, empty-box check) has only run through the 24 tests. Esc stopping a running command hasn't been tried.",
    16: "Context: found while testing the approval dialog live; `PATH=$(pwd)/bin:$PATH git push` ran without the push skill. Testing: only the added tests.",
    20: "Context: \"Always allow in this project\" was the only way past repeated prompts, and it outlives the session. Testing: nothing beyond the tests.",
    31: "Context: comments drift and nothing checks them. Team repos with their own comment rule, like DCC.Frontends, keep theirs. Testing: none, it's a docs change.",
    29: "Context: Claude Code now has a built-in `/ship` (commit, push, PR, watch until merge), so the pre-launch review skill with the same name made `/ship` ambiguous. Anyone who installed skills with install.sh has a ~/.claude/skills/ship link that will break. Testing: nothing beyond CI.",
    10: "Context: Claude Code never fires PostToolUse for MCP tools, so MCP tools showed a 100% failure rate in the logs. Consumers should treat the new event as a successful call with unknown duration. Testing: nothing beyond CI.",
    14: "Context: Claude only found out about the secret-mask mod by running into a placeholder. The built-in sec-default guard keeps user mods out of prompt.compose. Testing: nothing beyond CI.",
    24: "Context: selecting text in the terminal picks up bullets, wrapping and intro lines, so pasting from a reply needed cleanup. The mod needs `/tui fullscreen` because the classic renderer never reports the mouse. Testing: I used copy all, copy code and copy quote live in a fullscreen terminal. The scanner changed after three review rounds, and that version has only run through the 21 tests, not live. Wrapping of a long row of buttons hasn't been checked on screen.",
    23: "Context: amending and pushing a feature branch is the normal loop, but every --force-with-lease asked with no allow buttons, and the question named commands like `python3 - <<'PY'` instead of the push that tripped the gate. Review fuzzed main against this branch through real bash and zsh; the last two findings (zsh `<->&`, no-break spaces) were fixed after round 5 and not re-reviewed. Testing: `claude plugin test` (82) and test-rules.ts (120). Not tried live: the new dialog and ls-remote against GitHub from a real session, since this session runs the old plugin.",
}


def gh(*args):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True).stdout


def main():
    for number, notes in CASES.items():
        pr = json.loads(gh("pr", "view", str(number), "--json", "title,commits"))
        commits = "\n".join(f"- {c['messageHeadline']}" for c in pr["commits"])
        diff = gh("pr", "diff", str(number))
        prompt = (
            "Write the pull request description for this branch. Return only the description body, "
            "ready to paste.\n\n"
            f"Title: {pr['title']}\n\nCommits:\n{commits}\n\nAuthor notes:\n{notes}\n\n"
            f"Diff:\n```diff\n{diff}```\n"
        )
        (SUITE / "prompts" / f"pr-{number}.md").write_text(prompt, encoding="utf-8")
        print(f"pr-{number}: {len(prompt)} chars")


if __name__ == "__main__":
    main()
