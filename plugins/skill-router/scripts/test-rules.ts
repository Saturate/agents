// Runs commands through the hooks module's rule engine with the real
// advisor-rules.conf, which `claude plugin test` can't read.
// Run: node plugins/skill-router/scripts/test-rules.ts
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { commandSegments, judge, parseRules } from '../hooks/rules.ts'

const here = dirname(fileURLToPath(import.meta.url))
const rules = parseRules(readFileSync(join(here, 'advisor-rules.conf'), 'utf8'))
const none = new Set<string>()

// Expected verdicts: 'allow', 'gate', 'gate:<gate names>' or 'block:<skills, comma-separated>'.
const commands: Array<[string, string]> = [
  ['gh issue create --title x --body y', 'gate'],
  ['gh pr review 12 --approve', 'gate'],
  ['gh pr comment 12 --body hi', 'gate'],
  ['az repos pr set-vote --id 12 --vote approve', 'gate'],
  ['az repos pr update --id 12 --status completed', 'gate'],
  ['az devops invoke --area git --resource pullRequestThreads --http-method POST', 'gate'],
  ['az repos pr show --id 12', 'allow'],
  ['az REPOS PR UPDATE --id 5 --status completed', 'gate'],
  ['az repos pr Set-Vote --id 5 --vote approve', 'gate'],
  ['az Devops invoke --area git', 'gate'],
  ['az @r pr @u --id 5 --status completed', 'gate'],
  ['az repos pr Create --title x', 'block:make-pr'],
  ['GIT push --force', 'gate'],
  ['GIT -C . push --force', 'gate'],
  ['GIT --no-pager push --force', 'gate'],
  ['ENV git push --force', 'gate'],
  ['NOHUP GIT push --force', 'gate'],
  ['SUDO git push --force', 'gate'],
  ['GIT -C . commit -m x', 'block:commit'],
  ['az "@r" pr "@u" --id 5 --status completed', 'gate'],
  ["az '@r'", 'gate'],
  ['az "repos" pr update --id 5 --status completed', 'gate'],
  ['az repos pr list --query "[].id"', 'allow'],
  ['az rest --method post --url https://dev.azure.com/o/p/_apis/x', 'gate'],
  ['az repos pr update --id 5 --description me@example.com', 'gate'],
  ['az repos pr list --creator me@example.com', 'allow'],
  ['git push --force origin main', 'gate'],
  ['git push --force-with-lease', 'gate:confirm-destructive'],
  ['az --debug repos pr update --id 1 --status completed', 'gate:confirm-external'],
  ['az --subscription x --only-show-errors rest --method post --url u', 'gate:confirm-write'],
  ['git push -q --force-with-lease origin fix/atomic-release-push', 'gate:confirm-lease'],
  ['git push origin fix/x --force-with-lease -u', 'gate:confirm-lease'],
  ['git push --quiet origin --force-with-lease fix/x', 'gate:confirm-lease'],
  ['git add tests && git commit --amend --no-edit && git push --force-with-lease origin fix/x && echo pushed', 'block:commit'],
  ['git push --force-with-lease --force origin fix/x', 'gate:confirm-destructive'],
  ['git push --force-w origin fix/x', 'gate:confirm-destructive'],
  ['git push --forc origin main', 'gate:confirm-destructive'],
  ['git push --follow-tags origin main', 'block:push'],
  ['git push --force origin main 2>&1 | tail -1', 'gate:confirm-destructive'],
  ['echo \\>& git push --force origin main', 'gate:confirm-destructive'],
  ['echo \\<& git push --force origin main', 'gate:confirm-destructive'],
  ['git push -o x\\\\>&1 --force origin main', 'gate:confirm-destructive'],
  ['true; >&2 git push --force origin main', 'gate:confirm-destructive'],
  ['>&2>&1 git push --force origin main', 'gate:confirm-destructive'],
  ['true <->&git push --force origin main', 'gate:confirm-destructive'],
  ['ls <1-9>&git reset --hard', 'gate:confirm-destructive'],
  ['2>&2>&- git reset --hard', 'gate:confirm-destructive'],
  ['>&2&>x git push --force origin main', 'gate:confirm-destructive'],
  ['2>/dev/null git push --force origin main', 'gate:confirm-destructive'],
  ['cat <<\r\nEOF\ngit push --force origin main\nEOF', 'gate:confirm-destructive'],
  ['git push --force-with-lease -f origin fix/x', 'gate:confirm-destructive'],
  ['git push --force-with-lease origin +fix/x', 'gate:confirm-destructive'],
  ['git push --force-with-lease origin fix/x:main', 'gate:confirm-destructive'],
  ['git push --force-with-lease origin fix/x other', 'gate:confirm-destructive'],
  ['git push --force-with-lease=fix/x:abc origin fix/x', 'gate:confirm-destructive'],
  ['git push --force-with-lease origin "fix/x"', 'gate:confirm-destructive'],
  ['git push --force-with-lease git@github.com:me/repo.git fix/x', 'gate:confirm-destructive'],
  ['git push --force-with-lease --repo=other origin fix/x', 'gate:confirm-destructive'],
  ['git push origin fix/x', 'block:push'],
  ['git push -f', 'gate'],
  ['git push origin +main', 'gate'],
  ['git reset --hard HEAD~1', 'gate'],
  ['git reset --hard', 'gate'],
  ['gh repo fork owner/repo', 'gate'],
  ['git reset --soft HEAD~1 && git push --force', 'gate'],
  ['git push -fu origin main', 'gate'],
  ['PATH=$(pwd)/bin:$PATH git push', 'block:push'],
  ['TAG=`date +%s`-x git push', 'block:push'],
  ['X=$(cat f):y git reset --hard', 'gate'],
  ['echo $(git push)', 'block:push'],
  ['echo `git commit -m x`', 'block:commit'],
  ['git push \\\n  --force origin main', 'gate'],
  ['rm \\\n  -rf build', 'block:safe-delete'],
  ['echo C:\\\\\ngit push --force origin main', 'gate'],
  ['echo done \\\\\nrm -rf build', 'block:safe-delete'],
  ['git push -uf origin main', 'gate'],
  ['git push --follow-tags', 'block:push'],
  ['cat <<EOF > msg.txt && git commit -F msg.txt\nfix: thing\nEOF', 'block:commit'],
  ["cat > notes.md <<'EOF' && git add notes.md && git commit -m notes\nhello\nEOF", 'block:commit'],
  ["cat <<'EOF' | git commit -F -\nfix: thing\nEOF", 'block:commit'],
  ['git push origin my-feature', 'block:push'],
  ['git push origin feature-fix', 'block:push'],
  ['git push', 'block:push'],
  ['git push origin main > /dev/null 2>&1', 'block:push'],
  ['git commit -m "x"', 'block:commit'],
  ["git commit -m \"$(cat <<'EOF'\nfix: a\n\ngit push later\nEOF\n)\"", 'block:commit'],
  ['git add . && git commit -m x', 'block:commit'],
  ['git status; git commit', 'block:commit'],
  ["git commit -m \"it's done\" && git push && echo 'ok'", 'block:commit,push'],
  ['gh pr create --title t --body b', 'block:make-pr'],
  ['az repos pr create --title t', 'block:make-pr'],
  ['npm install left-pad', 'block:evaluating-dependencies'],
  ['pnpm add zod', 'block:evaluating-dependencies'],
  ['yarn add zod', 'block:evaluating-dependencies'],
  ['bun add zod', 'block:evaluating-dependencies'],
  ['cargo add serde', 'block:evaluating-dependencies'],
  ['pip install requests', 'block:evaluating-dependencies'],
  ['uv add requests', 'block:evaluating-dependencies'],
  ['go get example.com/x@v1', 'block:evaluating-dependencies'],
  ['dotnet add package Foo', 'block:evaluating-dependencies,nuget-package-management'],
  ['cd app && npm install zod', 'block:evaluating-dependencies'],
  ['rm -rf build', 'block:safe-delete'],
  ['rm --recursive build', 'block:safe-delete'],
  ['rm -r dir', 'block:safe-delete'],
  ['rm build -rf', 'block:safe-delete'],
  ['rm --force --recursive build', 'block:safe-delete'],
  ['git branch -D feat/x', 'block:safe-delete'],
  ['git branch -D a b c', 'block:safe-delete'],
  ['git branch feat/x -D', 'block:safe-delete'],
  ['git branch -rD origin/x', 'block:safe-delete'],
  ['git branch -df feat/x', 'block:safe-delete'],
  ['git branch -fd feat/x', 'block:safe-delete'],
  ['git branch -d -f feat/x', 'block:safe-delete'],
  ['git branch --delete --force feat/x', 'block:safe-delete'],
  ['git branch --force --delete feat/x', 'block:safe-delete'],
  ['git branch --del --forc feat/x', 'block:safe-delete'],
  ['git -C ../repo branch -D feat/x', 'block:safe-delete'],
  ['git checkout main && git branch -D feat/x', 'block:safe-delete'],
  ['git worktree remove --force ../wt', 'block:safe-delete'],
  ['git worktree remove -f ../wt', 'block:safe-delete'],
  ['git worktree remove ../wt -f', 'block:safe-delete'],
  ['git worktree remove -f -f ../wt', 'block:safe-delete'],
  ['git worktree remove --f ../wt', 'block:safe-delete'],
  ['git worktree remove --fo ../wt', 'block:safe-delete'],
  ['git for-each-ref --format="%(refname:short)" refs/heads | xargs git branch -D', 'block:safe-delete'],
  ['xargs -n 1 git branch -D < gone.txt', 'block:safe-delete'],
  ['git branch --format="%(refname:short)" | xargs -0 rm -rf', 'block:safe-delete'],
  ['git -P branch -D x', 'block:safe-delete'],
  ['git --git-dir .git branch -D x', 'block:safe-delete'],
  ['git --no-optional-locks branch -D x', 'block:safe-delete'],
  ['GIT --paginate commit -m x', 'block:commit'],
  ['xargs echo', 'allow'],
  ['git branch --merged | xargs -rn1 git branch -D', 'block:safe-delete'],
  ['xargs -0n1 git branch -D', 'block:safe-delete'],
  ['xargs -J % git branch -D %', 'block:safe-delete'],
  ['xargs --max-args 1 git branch -D', 'block:safe-delete'],
  ['XARGS git branch -D', 'block:safe-delete'],
  ['xargs -r git branch -D', 'block:safe-delete'],
  ['xargs -p git branch -D', 'block:safe-delete'],
  ['xargs -t -0 rm -rf', 'block:safe-delete'],
  ['xargs --max-lines git branch -D x', 'block:safe-delete'],
  ['xargs --eof git branch -D x', 'block:safe-delete'],
  ['xargs -i git branch -D {}', 'block:safe-delete'],
  ['xargs -l git branch -D', 'block:safe-delete'],
  ['xargs -e git branch -D', 'block:safe-delete'],
  ['xargs -n1 -- git branch -D', 'block:safe-delete'],
  ['xargs --max-lines=1 git branch -D', 'block:safe-delete'],
  ['git --config-env a.b=C branch -D x', 'block:safe-delete'],
  ['git --no-advice branch -D x', 'block:safe-delete'],
  ['git --attr-source HEAD branch -D x', 'block:safe-delete'],
  ['git --config-env=a.b=C branch -D x', 'block:safe-delete'],
  ['git --version', 'allow'],
  ['git log -p', 'allow'],
  ['git -p log', 'allow'],
  ['git branch -d feat/x', 'allow'],
  ['git branch --delete feat/x', 'allow'],
  ['git branch -f feat/x main', 'allow'],
  ['git branch -vv', 'allow'],
  ['git branch --format="%(refname)" -d x', 'allow'],
  ['git worktree remove ../wt', 'allow'],
  ['git worktree prune', 'allow'],
  ['git worktree list', 'allow'],
  ['npm install', 'allow'],
  ['npm install -D', 'allow'],
  ['git reset', 'allow'],
  ['git reset --soft HEAD~1', 'allow'],
  ['gh issue list', 'allow'],
  ['gh pr list', 'allow'],
  ['gh pr view 12', 'allow'],
  ['git status', 'allow'],
  ['git log --oneline', 'allow'],
  ['rm notes.txt', 'allow'],
  ['echo "git commit later"', 'allow'],
]

const tools: Array<[string, string]> = [
  ['mcp__ado__repo_create_pull_request', 'gate'],
  ['mcp__ado__repo_pull_request_write', 'gate'],
  ['mcp__ado__repo_pull_request_thread_write', 'gate'],
  ['mcp__ado__wit_work_item_comment_write', 'gate'],
  ['mcp__ado__repo_pull_request', 'allow'],
]

function verdictOf(targets: string[], target: 'command' | 'tool', detail: boolean): string {
  const verdict = judge(rules, targets, target, none)
  if (verdict.kind === 'block') return `block:${[...verdict.missing].sort().join(',')}`
  if (verdict.kind === 'gate' && detail) return `gate:${verdict.gates.flatMap(g => g.skills).join(',')}`
  return verdict.kind
}

function normalize(expected: string): string {
  return expected.startsWith('block:') ? `block:${expected.slice(6).split(',').sort().join(',')}` : expected
}

let failed = 0
for (const [command, expected] of commands) {
  const got = verdictOf(commandSegments(command), 'command', expected.startsWith('gate:'))
  if (got !== normalize(expected)) {
    failed++
    console.log(`FAIL ${JSON.stringify(command)}: want ${normalize(expected)}, got ${got}`)
  }
}
for (const [tool, expected] of tools) {
  const got = verdictOf([tool], 'tool', expected.startsWith('gate:'))
  if (got !== normalize(expected)) {
    failed++
    console.log(`FAIL tool ${tool}: want ${expected}, got ${got}`)
  }
}
const total = commands.length + tools.length
console.log(`${total - failed}/${total} rule cases pass`)
process.exit(failed === 0 ? 0 : 1)
