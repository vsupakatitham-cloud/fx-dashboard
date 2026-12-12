#!/bin/zsh
# Commit the latest data and push so GitHub Pages rebuilds.
# No-ops cleanly if there's no remote yet or no data changes.
cd "$(dirname "$0")" || exit 1

# Hold the data-write lock for the whole commit/sync/push (see lock.sh). Otherwise a
# capture merging into the working tree while merge-remote.js rebuilds snapshots.json
# from commits gets silently dropped (K-Journey, 2026-12-12).
[[ -n "$FX_LOCK_HELD" ]] || exec /bin/sh ./lock.sh /bin/zsh ./publish.sh "$@"

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "not a git repo"; exit 0; }
git remote get-url origin >/dev/null 2>&1 || { echo "no 'origin' remote set yet — skipping push"; exit 0; }

# The cloud fallback bot also commits to main; a plain push is rejected as
# non-fast-forward forever once it has. Merge origin/main first, rebuilding the
# data files from both sides (merge-remote.js) instead of trusting the text merge.
sync_and_push() {
  git fetch -q origin main || return 1
  if ! git merge-base --is-ancestor origin/main HEAD; then
    local pre
    pre=$(git rev-parse HEAD)
    if ! git merge -q --no-edit -X ours -m "merge origin/main into local data" origin/main; then
      git merge --abort 2>/dev/null
      return 1
    fi
    if ! node merge-remote.js "$pre" origin/main; then
      git reset -q --hard "$pre"
      return 1
    fi
    git add data/snapshots.json data/snapshots.js data/snapshots.csv data/status.json
    git commit -q --amend --no-edit
  fi
  git push -q origin main
}

# Validation gate (roadmap 0.3): refuse to publish a broken/anomalous snapshot.
# validate.js writes the quarantine file + status.json entry itself; we revert the
# data files to the last published state and push ONLY the status file, so the
# failure is visible remotely but bad data never reaches the site.
if ! node validate.js; then
  echo "validation FAILED — reverting data files, publishing status only"
  git checkout -- data/snapshots.json data/snapshots.js data/snapshots.csv 2>/dev/null
  git add data/status.json 2>/dev/null
  if ! git diff --cached --quiet; then
    git commit -q -m "status: data anomaly — snapshot quarantined, not published"
    sync_and_push || echo "status push failed"
  fi
  exit 1
fi

git add data/snapshots.json data/snapshots.js data/snapshots.csv data/status.json 2>/dev/null
if git diff --cached --quiet; then
  echo "no data changes to publish"
  node status.js merge "{\"push\":{\"ok\":true,\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"detail\":\"no changes\"}}" 2>/dev/null
  exit 0
fi
git commit -q -m "data: update FX snapshots $(date +%F)"
if sync_and_push; then
  echo "published to GitHub Pages"
  node status.js merge "{\"push\":{\"ok\":true,\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"detail\":\"published\"}}" 2>/dev/null
else
  echo "push failed (check auth/remote)"
  # Only visible locally — a failed push never reaches Pages. Remote detection is
  # via staleness (status.date < today) in the morning routine.
  node status.js merge "{\"push\":{\"ok\":false,\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"detail\":\"push failed\"}}" 2>/dev/null
fi
