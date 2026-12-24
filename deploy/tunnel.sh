#!/usr/bin/env bash
# Optional local port-forward: 127.0.0.1:18081-18083 -> VM:8080.
# 18081 muse-glimmer-1.5-30b, 18082 qwen4-35b-a3b, 18083 nanbeige4.3-3b.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
SSH_USER="${SSH_USER:-hanxiao}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/google_compute_engine}"
BASE_PORT="${BASE_PORT:-18081}"

SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ExitOnForwardFailure=yes -o ServerAliveInterval=30)
if [ -f "$SSH_KEY" ]; then
  SSH_OPTS+=(-i "$SSH_KEY")
fi

pids=()
cleanup() {
  for p in "${pids[@]:-}"; do kill "$p" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM

i=0
while IFS= read -r id; do
  vm="$(jq -r --arg id "$id" '.variants[$id].vmName' "$DEPLOY/models.json")"
  ip="$(gcloud compute instances describe "$vm" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" \
    --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null | tr -d '\r\n' || true)"
  [ -n "$ip" ] || { echo "missing external IP for $vm; run deploy/up.sh first" >&2; exit 1; }
  lport=$((BASE_PORT + i))
  echo "http://127.0.0.1:$lport/v1 -> $vm ($ip:8080)  [$id]"
  ssh -n "${SSH_OPTS[@]}" -N -L "$lport:127.0.0.1:8080" "$SSH_USER@$ip" &
  pids+=("$!")
  i=$((i + 1))
done < <(jq -r '.variants | to_entries[] | .key' "$DEPLOY/models.json")

echo "forwarding; Ctrl-C to stop"
wait
