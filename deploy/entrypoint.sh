#!/usr/bin/env bash
# Single-container entrypoint: loopback llama-server with Qwen4-35B-A3B, then
# the dipsearch Node server on 0.0.0.0:${PORT:-8080}. No secrets in env.
set -euo pipefail

APP_DIR="${APP_DIR:-/app}"
LLAMA_SERVER_BIN="${LLAMA_SERVER_BIN:-/opt/llama/llama-server}"
WEIGHTS_DIR="${WEIGHTS_DIR:-/weights/qwen4-35b-a3b}"
LLAMA_HOST="${LLAMA_HOST:-127.0.0.1}"
LLAMA_PORT="${LLAMA_PORT:-8081}"
LLAMA_PARALLEL="${LLAMA_PARALLEL:-4}"
LLAMA_START_TIMEOUT="${LLAMA_START_TIMEOUT:-1500}"
MODEL_ID="qwen4-35b-a3b"

if [ -d /usr/local/nvidia/lib64 ]; then
  export LD_LIBRARY_PATH="/opt/llama:/usr/local/cuda/lib64:/usr/local/nvidia/lib64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
else
  export LD_LIBRARY_PATH="/opt/llama:/usr/local/cuda/lib64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

# Ephemeral key for the loopback llama-server only; never written to disk.
LLAMA_KEY="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
LLAMA_URL="http://${LLAMA_HOST}:${LLAMA_PORT}"
LLAMA_PID=""
NODE_PID=""

# shellcheck disable=SC2329
cleanup() {
  trap - EXIT TERM INT
  echo "[entrypoint] shutting down"
  if [ -n "$NODE_PID" ] && kill -0 "$NODE_PID" 2>/dev/null; then
    kill -TERM "$NODE_PID" 2>/dev/null || true
  fi
  if [ -n "$LLAMA_PID" ] && kill -0 "$LLAMA_PID" 2>/dev/null; then
    kill -TERM "$LLAMA_PID" 2>/dev/null || true
  fi
  for _ in $(seq 1 25); do
    alive=0
    if [ -n "$NODE_PID" ] && kill -0 "$NODE_PID" 2>/dev/null; then alive=1; fi
    if [ -n "$LLAMA_PID" ] && kill -0 "$LLAMA_PID" 2>/dev/null; then alive=1; fi
    [ "$alive" -eq 0 ] && break
    sleep 0.2
  done
  if [ -n "$NODE_PID" ] && kill -0 "$NODE_PID" 2>/dev/null; then
    kill -KILL "$NODE_PID" 2>/dev/null || true
  fi
  if [ -n "$LLAMA_PID" ] && kill -0 "$LLAMA_PID" 2>/dev/null; then
    kill -KILL "$LLAMA_PID" 2>/dev/null || true
  fi
  if [ -n "$NODE_PID" ]; then wait "$NODE_PID" 2>/dev/null || true; fi
  if [ -n "$LLAMA_PID" ]; then wait "$LLAMA_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

wait_health() {
  local deadline=$((SECONDS + LLAMA_START_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if ! kill -0 "$LLAMA_PID" 2>/dev/null; then
      echo "[entrypoint] llama-server exited before /health was ready" >&2
      return 1
    fi
    if curl -fsS --max-time 5 -H "Authorization: Bearer $LLAMA_KEY" "$LLAMA_URL/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "[entrypoint] timeout after ${LLAMA_START_TIMEOUT}s waiting for $LLAMA_URL/health" >&2
  return 1
}

echo "[entrypoint] starting llama-server on ${LLAMA_HOST}:${LLAMA_PORT} (model ${MODEL_ID}, parallel ${LLAMA_PARALLEL})"
# Flags mirror deploy/models.json variants.qwen4-35b-a3b.serveArgs with
# /opt/models -> /weights and host/port switched to loopback + 8081.
"$LLAMA_SERVER_BIN" \
  -m "$WEIGHTS_DIR/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf" \
  --mmproj "$WEIGHTS_DIR/mmproj-F16.gguf" \
  --spec-type draft-mtp --spec-draft-n-max 2 \
  -ngl 99 -fa on \
  --cache-type-k q4_0 --cache-type-v q4_0 \
  --fit-target 768 -ub 512 -b 2048 \
  --load-mode mmap --lazy-mode on \
  -ot per_layer_token_embd=CPU \
  --jinja \
  --alias "$MODEL_ID" \
  --parallel "$LLAMA_PARALLEL" \
  --host "$LLAMA_HOST" \
  --port "$LLAMA_PORT" \
  --api-key "$LLAMA_KEY" &
LLAMA_PID=$!

wait_health

PROPS="$(curl -fsS --max-time 10 -H "Authorization: Bearer $LLAMA_KEY" "$LLAMA_URL/props" || true)"
CONTEXT_WINDOW=""
SLOTS=""
if [ -n "$PROPS" ]; then
  CONTEXT_WINDOW="$(printf '%s' "$PROPS" | jq -r '.default_generation_settings.n_ctx // empty' 2>/dev/null || true)"
  SLOTS="$(printf '%s' "$PROPS" | jq -r '.total_slots // empty' 2>/dev/null || true)"
fi
if [[ "$CONTEXT_WINDOW" =~ ^[0-9]+$ ]] && [ "$CONTEXT_WINDOW" -gt 0 ]; then
  export DIPSEARCH_CONTEXT_WINDOW="$CONTEXT_WINDOW"
fi
if [[ "$SLOTS" =~ ^[0-9]+$ ]] && [ "$SLOTS" -gt 0 ]; then
  export DIPSEARCH_SLOTS="$SLOTS"
fi
echo "[entrypoint] llm props: context_window=${DIPSEARCH_CONTEXT_WINDOW:-default} slots=${DIPSEARCH_SLOTS:-default}"

cd "$APP_DIR"
export DIPSEARCH_MODEL="$MODEL_ID"
export DIPSEARCH_BASE_URL="${LLAMA_URL}/v1"
export BASE_URL="${LLAMA_URL}/v1"
export DIPSEARCH_BACKEND_KEY="$LLAMA_KEY"
export DIPSEARCH_HOST="0.0.0.0"
export PORT="${PORT:-8080}"
export DIPSEARCH_PORT="$PORT"
export DIPSEARCH_LOCAL_TOOLS="0"
export DIPSEARCH_COMPAT="1"

echo "[entrypoint] starting dipsearch on 0.0.0.0:${PORT} (backend ${DIPSEARCH_BASE_URL})"
node src/server.mjs &
NODE_PID=$!

STATUS=0
while kill -0 "$NODE_PID" 2>/dev/null && kill -0 "$LLAMA_PID" 2>/dev/null; do
  sleep 1
done
if ! kill -0 "$NODE_PID" 2>/dev/null; then
  wait "$NODE_PID" || STATUS=$?
  echo "[entrypoint] node exited (status $STATUS); stopping llama-server"
else
  wait "$LLAMA_PID" || STATUS=$?
  echo "[entrypoint] llama-server exited (status $STATUS); stopping node"
fi
exit "$STATUS"
