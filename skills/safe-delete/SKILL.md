---
name: safe-delete
description: Safely handles recursive file/directory deletion, forced branch deletes and forced worktree removal by classifying targets, backing up what can't be recovered, and verifying nothing is lost before committing the delete. Use when running rm -rf, rm -r, git branch -D, git worktree remove --force, deleting directories, removing files recursively, cleaning up merged branches or worktrees, delete folder, remove directory, or clean up.
compatibility: Requires git for full classification. Falls back to tmp backup without git.
allowed-tools: Bash Read
metadata:
  author: Saturate
  version: "1.2"
---

# Safe Delete

## Progress Checklist

- [ ] Classify targets (regenerable / git-tracked clean / dirty or untracked)
- [ ] Back up anything that can't be recovered
- [ ] Verify backup exists
- [ ] Delete
- [ ] Verify nothing broke

Deleting branches or worktrees instead of files? Follow [Branches and worktrees](#branches-and-worktrees).

## Step 0: Classify Every Target

First, check whether you're in a git repository:

```bash
git rev-parse --git-dir 2>/dev/null
```

**Not in a git repo?** Classify everything as either **Regenerable** or **Untracked** and skip git-specific checks below.

For each path being deleted, determine its category:

```bash
# Check if path exists
ls -la <path>

# Check size
du -sh <path>

# Git-only: check if tracked and dirty
git ls-files --error-unmatch <path> 2>/dev/null
git status --porcelain <path>
```

| Category | Examples | Backup needed? |
|----------|---------|---------------|
| **Regenerable** | `node_modules`, `dist`, `.next`, `target`, `bin`, `obj`, `__pycache__`, `.cache`, `build`, `.turbo`, `.parcel-cache`, `coverage` | No — skip to Step 3 |
| **Git-tracked, clean** | Any tracked file with no uncommitted changes | No — `git checkout` can restore |
| **Git-tracked, dirty** | Tracked file with uncommitted changes or staged work | **Yes** — changes not in history yet |
| **Untracked** | New files, generated configs, local data, anything outside a git repo | **Yes** — no recovery path |

If ALL targets are regenerable or git-tracked clean, skip to Step 3.

## Step 1: Back Up

Pick the strategy based on what you're protecting:

### Git-tracked files with uncommitted changes

Stash or branch — keeps it in git where it's easy to recover:

```bash
# Option A: stash (good for small changes)
git stash push -m "backup before delete: <path>" -- <path>

# Option B: backup branch (good for large or multi-file changes)
git checkout -b backup/before-delete-<timestamp>
git add <path>
git commit -m "backup: snapshot before deleting <path>"
git checkout -  # return to original branch
```

### Untracked files

Move to a timestamped temp directory:

```bash
BACKUP_DIR="/tmp/safe-delete-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
mv <path> "$BACKUP_DIR/"
echo "Backed up to: $BACKUP_DIR"
```

Tell the user where the backup lives.

### Both (dirty tracked + untracked in same directory)

Use both strategies — stash the tracked changes, move the untracked files.

## Step 2: Verify Backup

Don't trust the backup command succeeded — check:

```bash
# If stashed
git stash list | head -3

# If branched
git log backup/before-delete-<timestamp> --oneline -1

# If moved to tmp
ls -la "$BACKUP_DIR/"
```

If the backup isn't there, **stop** and tell the user.

## Step 3: Delete

Now that the backup is verified, delete:

```bash
rm -rf <path>
```

## Step 4: Verify Nothing Broke

Quick sanity check after deletion:

```bash
# Check git status is clean (no unexpected changes)
git status --short

# If the project has a build step, run it
# npm run build / dotnet build / cargo build / etc.
```

If something broke, recover from backup:

```bash
# From stash
git stash pop

# From branch
git checkout backup/before-delete-<timestamp> -- <path>

# From tmp
cp -r "$BACKUP_DIR/<path>" <path>
```

## Branches and worktrees

`git branch -D` and `git worktree remove --force` are the git versions of `rm -rf`. A squash merge leaves every merged branch looking unmerged, so `git branch -d` refuses; check that the work landed instead.

### Branch: is every commit somewhere else?

Fetch first: a remote-tracking ref for a branch deleted on the server still lists its commits until a prune. Then check each branch in this order and stop at the first that holds:

```bash
git fetch --prune origin
git remote set-head origin --auto >/dev/null
BASE=$(git symbolic-ref --short refs/remotes/origin/HEAD | sed 's|^origin/||')
git log --oneline "origin/$BASE..<branch>"                 # empty: merged normally
git branch -r --contains <branch>                          # listed: the remote still has it
gh pr list --head <branch> --state merged --json number,headRefOid   # GitHub squash merge
az repos pr list --source-branch <branch> --status completed \
  --query "[].{id:pullRequestId,tip:lastMergeSourceCommit.commitId}"  # Azure DevOps
```

A merged PR counts only when its head commit equals `git rev-parse <branch>`. A local commit after the PR merged is not in the base.

When none holds, the branch has commits that exist nowhere else. Show them (`git log --oneline origin/$BASE..<branch>`) and ask before deleting.

### Worktree: what does `--force` throw away?

```bash
git -C <worktree> status --porcelain --untracked-files=all
git -C <worktree> status --porcelain --ignored | rg '^!!'
```

The second call lists ignored entries by folder (`!! node_modules/`), and they count: removing a worktree deletes them even without `--force`, and `.env` or local config is usually among them. Classify each line with the Step 0 table and back up what needs it: `git -C <worktree> stash push --all -- <paths>` keeps untracked and ignored files in the shared stash, readable from the main checkout. Stop servers running inside the worktree (`lsof -d cwd | rg "<worktree>"`) before removing it.

### Delete

Remove the worktree before its branch; git won't delete a branch a worktree has checked out. Note each tip first, so the report can say how to restore it:

```bash
git rev-parse <branch>
git worktree remove --force <worktree>
git branch -D <branch>
```

Report each deleted branch with its tip; that SHA is the only way back. `git branch <branch> <sha>` restores one until the next garbage collection, which can run on its own (`gc --auto`) and prunes already-packed commits straight away.

## Anti-Patterns

- Don't delete without classifying first — you might lose untracked work
- Don't back up regenerable directories (node_modules, dist) — waste of time and disk
- Don't skip the verification step — "it should be fine" is how data gets lost
- Don't delete `.git` directories — that's destructive beyond recovery
- Don't force-delete a branch because `git branch -d` refused; after a squash merge that refusal says nothing about whether the work landed
