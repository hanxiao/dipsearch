#!/usr/bin/env bash
# Run the local server in the background: scripts/serve.sh start|stop|restart|status
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PIDFILE=runtime/server.pid
LOG=runtime/server.log
mkdir -p runtime
# shellcheck disable=SC1091
if [ -f .env ]; then set -a; source .env; set +a; fi
URL="http://127.0.0.1:${DIPSEARCH_PORT:-8091}"

running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }
healthy() { curl -fsS --max-time 1 "$URL/health" >/dev/null 2>&1; }

start() {
  if running; then echo "already running (pid $(cat "$PIDFILE")) on $URL"; return; fi
  nohup node src/server.mjs >>"$LOG" 2>&1 &
  echo $! >"$PIDFILE"
  for _ in $(seq 40); do
    if running && healthy; then echo "listening on $URL (pid $(cat "$PIDFILE"))"; return; fi
    sleep 0.25
  done
  echo "failed to start; see $LOG" >&2
  exit 1
}

stop() {
  if running; then
    kill "$(cat "$PIDFILE")"
    for _ in $(seq 20); do running || break; sleep 0.25; done
    if running; then kill -9 "$(cat "$PIDFILE")"; fi
    echo stopped
  else
    echo "not running"
  fi
  rm -f "$PIDFILE"
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) if running; then echo "running (pid $(cat "$PIDFILE")), $(healthy && echo healthy || echo unhealthy)"; else echo "not running"; fi ;;
  *) echo "usage: $0 start|stop|restart|status" >&2; exit 1 ;;
esac
