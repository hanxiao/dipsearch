#!/usr/bin/env bash
# Container entrypoint: llama-server on loopback, then dipsearch on $PORT. If either one exits, so does the container.
set -euo pipefail
MODEL=qwen4-35b-a3b
LLAMA=127.0.0.1:8081
KEY="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')" # new for every instance, never written to disk
export LD_LIBRARY_PATH="/opt/llama:/usr/local/cuda/lib64:/usr/local/nvidia/lib64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
trap 'exit 143' TERM INT

# The recipe from models.json, with its VM paths and address swapped for the container's.
args="$(jq -r --arg id "$MODEL" '.variants[$id].serveArgs' /app/deploy/models.json)"
args="${args//\/opt\/models\///weights/}"
args="${args/--host 0.0.0.0 --port 8080/--host ${LLAMA%:*} --port ${LLAMA#*:}}"
read -ra args <<<"${args/\$\{KEY\}/$KEY}"
echo "[entrypoint] starting llama-server ($MODEL)"
/opt/llama/llama-server "${args[@]}" &
llama_pid=$!

# The second shard is an 11.5 GB embedding table that stays on the CPU and is otherwise loaded page by page as tokens
# come up. Reading it now takes about 10 s and made a fresh instance process prompts about 1.5x faster.
{ cat "/weights/$MODEL"/*/*-00002-of-00002.gguf >/dev/null && echo "[entrypoint] embeddings in memory after ${SECONDS}s"; } &

llama() { curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$LLAMA/$1" 2>/dev/null; }
until llama health >/dev/null; do # Cloud Run's startup probe bounds this wait
  kill -0 "$llama_pid" 2>/dev/null || { echo "[entrypoint] llama-server exited before it was ready" >&2; exit 1; }
  sleep 2
done

read -r DIPSEARCH_CONTEXT_WINDOW DIPSEARCH_SLOTS < <(llama props | jq -r '"\(.default_generation_settings.n_ctx) \(.total_slots)"') || true
export DIPSEARCH_CONTEXT_WINDOW DIPSEARCH_SLOTS
export DIPSEARCH_MODEL="$MODEL" DIPSEARCH_BASE_URL="http://$LLAMA/v1" DIPSEARCH_BACKEND_KEY="$KEY"
export DIPSEARCH_HOST=0.0.0.0 DIPSEARCH_PORT="${PORT:-8080}" DIPSEARCH_LOCAL_TOOLS=0
echo "[entrypoint] starting dipsearch on :$DIPSEARCH_PORT (context ${DIPSEARCH_CONTEXT_WINDOW:-default}, slots ${DIPSEARCH_SLOTS:-default})"
cd /app
node src/server.mjs &
node_pid=$!

status=0
wait -n "$llama_pid" "$node_pid" || status=$?
echo "[entrypoint] a process exited (status $status); stopping"
exit "$status"
