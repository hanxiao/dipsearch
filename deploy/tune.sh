#!/usr/bin/env bash
# Sweep --parallel/-c configs for one variant on its VM, restart llama-server
# for each, verify /props + nvidia-smi, stress-test concurrent requests, then
# write the winning args to /opt/dipsearch/serve.args and update local config.
#
#   deploy/tune.sh muse-glimmer-1.5-30b
#   CANDIDATES='--parallel 2 -c 131072;--parallel 4 -c 262144' STRESS_N=4 deploy/tune.sh qwen4-35b-a3b
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
VARIANT="${1:?usage: deploy/tune.sh <variant-id>}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-300}"
STRESS_MAX_TOKENS="${STRESS_MAX_TOKENS:-32}"

jq -e --arg id "$VARIANT" '.variants[$id]' "$DEPLOY/models.json" >/dev/null || {
  echo "unknown variant: $VARIANT (choices: $(jq -r '.variants | keys_unsorted | join(", ")' "$DEPLOY/models.json"))" >&2
  exit 1
}
VM="$(jq -r --arg id "$VARIANT" '.variants[$id].vmName' "$DEPLOY/models.json")"
ALIAS="$(jq -r --arg id "$VARIANT" '.variants[$id].modelName' "$DEPLOY/models.json")"

KEY="${DIPSEARCH_BACKEND_KEY:-}"
if [ -z "$KEY" ] && [ -f "$ROOT/.env" ]; then
  KEY="$(grep -E '^DIPSEARCH_BACKEND_KEY=' "$ROOT/.env" | tail -n 1 | cut -d= -f2- || true)"
fi
if [ -z "$KEY" ] && [ -f "$ROOT/config/backends.json" ]; then
  KEY="$(jq -r '.apiKey // empty' "$ROOT/config/backends.json" 2>/dev/null || true)"
fi
[ -n "$KEY" ] || { echo "missing DIPSEARCH_BACKEND_KEY (.env or config/backends.json)" >&2; exit 1; }

IP="$(gcloud compute instances describe "$VM" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" \
  --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null | tr -d '\r\n' || true)"
[ -n "$IP" ] || { echo "missing external IP for $VM; run deploy/up.sh first" >&2; exit 1; }

gc_ssh() {
  gcloud compute ssh "$VM" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" --quiet \
    --ssh-flag="-o StrictHostKeyChecking=no" --ssh-flag="-o UserKnownHostsFile=/dev/null" \
    --ssh-flag="-o LogLevel=ERROR" --command="$1"
}

wait_health() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -fsS --max-time 3 -H "Authorization: Bearer $KEY" "http://$IP:8080/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 3
  done
  return 1
}

set_args_restart() {
  local args="$1" b64
  b64="$(printf '%s\n' "$args" | base64 | tr -d '\n')"
  gc_ssh "echo '$b64' | base64 -d | sudo tee /opt/dipsearch/serve.args >/dev/null && sudo systemctl restart llama-server"
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "[tune] $VARIANT ($VM @ $IP)"
echo "[tune] llama-server --help flags:"
gc_ssh '/opt/llama/llama-server --help' > "$WORK/help.txt" 2>&1 || true
grep -E -- '--parallel|--ctx-size' "$WORK/help.txt" | head -n 6 || echo "  (flag lines not found in --help)"
echo "[tune] gpu: $(gc_ssh 'nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader' || true)"

BASE="$(gc_ssh 'cat /opt/dipsearch/serve.args 2>/dev/null || true' | tr -d '\r\n')"
if [ -z "$BASE" ]; then
  BASE="$(jq -r --arg id "$VARIANT" '.variants[$id].serveArgs' "$DEPLOY/models.json")"
  BASE="${BASE//'${KEY}'/$KEY}"
fi
# Strip existing parallel/context flags so each candidate sets them cleanly.
CLEAN="$(printf '%s\n' "$BASE" | sed -E 's/ (--parallel|-np)([= ]+)[^ ]+//g; s/ (--ctx-size|-c)([= ]+)[^ ]+//g')"

if [ -n "${CANDIDATES:-}" ]; then
  IFS=';' read -r -a LIST <<< "$CANDIDATES"
else
  LIST=(
    "--parallel 1 -c 65536"
    "--parallel 2 -c 131072"
    "--parallel 2 -c 262144"
    "--parallel 4 -c 262144"
  )
fi

BEST_ARGS=""
BEST_SCORE="0"
BEST_SLOTS=""
BEST_CTX=""

for cand in "${LIST[@]}"; do
  cand="$(printf '%s' "$cand" | sed -E 's/^ +| +$//g')"
  [ -n "$cand" ] || continue
  args="$CLEAN $cand"
  echo "[tune] try: $cand"
  if ! set_args_restart "$args" >/dev/null 2>&1; then
    echo "  fail: restart command failed"
    continue
  fi
  if ! wait_health; then
    echo "  fail: /health not ready within ${HEALTH_TIMEOUT}s (likely OOM or bad flags)"
    continue
  fi
  props="$(curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$IP:8080/props" 2>/dev/null || true)"
  slots="$(printf '%s\n' "$props" | jq -r '.total_slots // empty' 2>/dev/null || true)"
  ctx="$(printf '%s\n' "$props" | jq -r '.default_generation_settings.n_ctx // empty' 2>/dev/null || true)"
  vram="$(gc_ssh 'nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader' 2>/dev/null | tr -d '\r' || true)"

  n="${STRESS_N:-${slots:-1}}"
  rm -rf "$WORK/stress"; mkdir -p "$WORK/stress"
  t0="$(python3 -c 'import time; print(time.time())')"
  spids=()
  for ((r = 0; r < n; r++)); do
    curl -sS --max-time 180 -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
      -d "{\"model\":\"$ALIAS\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with the single word ok.\"}],\"max_tokens\":$STRESS_MAX_TOKENS,\"temperature\":0}" \
      "http://$IP:8080/v1/chat/completions" > "$WORK/stress/$r.json" 2>"$WORK/stress/$r.err" &
    spids+=("$!")
  done
  for p in "${spids[@]}"; do wait "$p" || true; done
  t1="$(python3 -c 'import time; print(time.time())')"
  ok=0
  tokens=0
  for f in "$WORK"/stress/*.json; do
    if jq -e '.usage.completion_tokens' "$f" >/dev/null 2>&1; then
      ok=$((ok + 1))
      tokens=$((tokens + $(jq -r '.usage.completion_tokens' "$f")))
    fi
  done
  tps="$(python3 -c "print(f'{$tokens / max($t1 - $t0, 1e-6):.2f}')")"
  echo "  slots=${slots:-?} ctx/slot=${ctx:-?} vram=${vram:-?} stress=${ok}/${n} tokens=${tokens} tok/s=${tps}"

  if [ "$ok" -ne "$n" ]; then
    echo "  fail: only $ok/$n concurrent requests succeeded"
    continue
  fi
  if python3 -c "import sys; sys.exit(0 if float('$tps') > float('$BEST_SCORE') else 1)"; then
    BEST_ARGS="$args"
    BEST_SCORE="$tps"
    BEST_SLOTS="${slots:-}"
    BEST_CTX="${ctx:-}"
  fi
done

if [ -z "$BEST_ARGS" ]; then
  echo "[tune] no candidate passed; restoring original args" >&2
  set_args_restart "$BASE" >/dev/null 2>&1 || true
  exit 1
fi

echo "[tune] winner: ${BEST_ARGS#"$CLEAN "}"
set_args_restart "$BEST_ARGS" >/dev/null
if ! wait_health; then
  echo "[tune] winner did not come back healthy" >&2
  exit 1
fi

final_props="$(curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$IP:8080/props" 2>/dev/null || true)"
echo "[tune] final /props: $(printf '%s\n' "$final_props" | jq -c '{total_slots, n_ctx: .default_generation_settings.n_ctx}' 2>/dev/null || echo '{}')"
echo "[tune] final gpu: $(gc_ssh 'nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader' 2>/dev/null | tr -d '\r' || true)"
echo "[tune] wrote /opt/dipsearch/serve.args on $VM: $BEST_ARGS"
echo "[tune] ${BEST_SCORE} tok/s under concurrent stress"

if [ -f "$ROOT/config/backends.json" ] && [ -n "$BEST_SLOTS" ] && [ -n "$BEST_CTX" ] && [ "$BEST_SLOTS" != "null" ] && [ "$BEST_CTX" != "null" ]; then
  tmp="$(mktemp)"
  jq --arg id "$VARIANT" --argjson slots "$BEST_SLOTS" --argjson ctx "$BEST_CTX" \
    '.variants[$id].slots = $slots | .variants[$id].contextWindow = $ctx' \
    "$ROOT/config/backends.json" > "$tmp" && mv "$tmp" "$ROOT/config/backends.json"
  echo "[tune] updated config/backends.json: $VARIANT slots=$BEST_SLOTS contextWindow=$BEST_CTX"
fi
