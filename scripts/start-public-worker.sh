#!/bin/sh
set -eu

mkdir -p "${ZIME_JOB_QUEUE_DIR:?ZIME_JOB_QUEUE_DIR is required}"
exec flock --nonblock --no-fork "$ZIME_JOB_QUEUE_DIR/worker.lock" sh -ec '
  # A previous worker may have stopped before removing its container-local PID file.
  rm -f "$HOME/.zime-memory/daemon.lock"
  node scripts/preload-model.mjs
  exec node dist/cli/main.js daemon --no-backup
'
