#!/usr/bin/env bash
# Print the deployed VM's state, external IP, /health and /props.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
VM_NAME="${DIPSEARCH_VM:-dipsearch}"

KEY="${DIPSEARCH_BACKEND_KEY:-}"
if [ -z "$KEY" ] && [ -f "$ROOT/.env" ]; then
  KEY="$(grep -E '^DIPSEARCH_BACKEND_KEY=' "$ROOT/.env" | tail -n 1 | cut -d= -f2- || true)"
fi

info="$(gcloud compute instances describe "$VM_NAME" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" \
  --format='value(status,networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null | tr -d '\r' || true)"
if [ -z "$info" ]; then
  echo "$VM_NAME: missing (zone $ZONE)"
  exit 0
fi
status="$(printf '%s\n' "$info" | awk '{print $1}')"
ip="$(printf '%s\n' "$info" | awk '{print $2}')"
echo "vm: ${status:-unknown} ip: ${ip:-none}"
if [ "$status" != "RUNNING" ] || [ -z "$ip" ]; then
  exit 0
fi

resp="$(curl -sS --max-time 5 -w '\n%{http_code}' -H "Authorization: Bearer ${KEY:-}" "http://$ip:8080/health" 2>/dev/null || true)"
echo "health: $(printf '%s\n' "$resp" | tail -n 1) $(printf '%s\n' "$resp" | sed '$d')"
props="$(curl -fsS --max-time 5 -H "Authorization: Bearer ${KEY:-}" "http://$ip:8080/props" 2>/dev/null || true)"
if [ -n "$props" ]; then
  printf '%s\n' "$props" | jq -c '{total_slots, n_ctx: (.default_generation_settings.n_ctx // null), model: (.model_path // .default_generation_settings.model // "")}'
else
  echo "props: unreachable"
fi
