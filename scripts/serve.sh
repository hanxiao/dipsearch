#!/usr/bin/env bash
# Manage the local dipsearch server on 127.0.0.1:8091 (no launchd, no extra process).
# Usage: scripts/serve.sh start|stop|restart|status
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME="$ROOT/runtime"
PIDFILE="$RUNTIME/server.pid"
LOGFILE="$RUNTIME/server.log"
PORT="${DIPSEARCH_PORT:-8091}"
mkdir -p "$RUNTIME"

running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

start() {
  if running; then
    echo "dipsearch already running (pid $(cat "$PIDFILE")) on 127.0.0.1:$PORT"
    return 0
  fi
  if [ -f "$ROOT/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    source "$ROOT/.env"
    set +a
  fi
  cd "$ROOT"
  nohup node src/server.mjs >>"$LOGFILE" 2>&1 &
  echo $! >"$PIDFILE"
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      echo "dipsearch listening on http://127.0.0.1:$PORT (pid $(cat "$PIDFILE"))"
      return 0
    fi
    sleep 0.25
  done
  echo "dipsearch failed to start; see $LOGFILE" >&2
  exit 1
}

stop() {
  if running; then
    kill "$(cat "$PIDFILE")" 2>/dev/null || true
    for _ in $(seq 1 20); do
      running || break
      sleep 0.25
    done
    running && kill -9 "$(cat "$PIDFILE")" 2>/dev/null || true
    echo "dipsearch stopped"
  else
    echo "dipsearch not running"
  fi
  rm -f "$PIDFILE"
}

status() {
  if running; then
    echo "dipsearch running (pid $(cat "$PIDFILE"))"
    curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" && echo
  else
    echo "dipsearch not running"
  fi
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  *) echo "usage: $0 start|stop|restart|status" >&2; exit 1 ;;
esac
