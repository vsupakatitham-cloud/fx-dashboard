#!/bin/sh
# Run a command while holding the data-write lock: lock.sh <cmd> [args...]
#
# Everything that rewrites data/snapshots.* or data/status.json (collect.js, the
# merge-* scripts, status.js, publish.sh) goes through this lock, across processes:
# run.sh (launchd) and server.js (extension posts) used to write concurrently.
# 2026-12-12: the collector's publish.sh was mid-sync (merge-remote.js rebuilds
# snapshots.json from commits) when K-Journey merged into the working tree at
# 09:01:37 — the rebuild silently dropped K-Journey while status said ok/20.
#
# mkdir is atomic and macOS has no flock(1). Re-entrant via FX_LOCK_HELD so a
# locked caller (run.sh) can call publish.sh, which locks itself.
cd "$(dirname "$0")" || exit 1
[ $# -gt 0 ] || { echo "usage: lock.sh <cmd> [args...]" >&2; exit 2; }
[ -n "$FX_LOCK_HELD" ] && exec "$@"

LOCK=.write.lock
MAX_WAIT=${FX_LOCK_MAX_WAIT:-900}
waited=0
until mkdir "$LOCK" 2>/dev/null; do
  holder=$(cat "$LOCK/pid" 2>/dev/null)
  # Holder died without cleaning up (crash, kill -9, reboot): take the lock over.
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    echo "lock: removing stale lock left by dead pid $holder" >&2
    rm -rf "$LOCK"
    continue
  fi
  if [ "$waited" -ge "$MAX_WAIT" ]; then
    echo "lock: still held by pid ${holder:-?} after ${waited}s — giving up" >&2
    exit 75
  fi
  sleep 1
  waited=$((waited + 1))
done
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT
trap 'exit 130' INT TERM HUP

FX_LOCK_HELD=1 "$@"
