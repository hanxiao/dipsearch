#!/usr/bin/env bash
# Print each variant's VM status, external IP, /health and /props.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"

KEY="${DIPSEARCH_BACKEND_KEY:-}"
if [ -z "$KEY" ] && [ -f "$ROOT/.env" ]; then
  KEY="$(grep -E '^DIPSEARCH_BACKEND_KEY=' "$ROOT/.env" | tail -n 1 | cut -d= -f2- || true)"
fi
if [ -z "$KEY" ] && [ -f "$ROOT/config/backends.json" ]; then
  KEY="$(jq -r '.apiKey // empty' "$ROOT/config/backends.json" 2>/dev/null || true)"
fi

while IFS= read -r id; do
  vm="$(jq -r --arg id "$id" '.variants[$id].vmName' "$DEPLOY/models.json")"
  echo "== $id ($vm)"
  info="$(gcloud compute instances describe "$vm" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" \
    --format='value(status,networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null | tr -d '\r' || true)"
  if [ -z "$info" ]; then
    echo "  vm: missing"
    continue
  fi
  status="$(printf '%s\n' "$info" | awk '{print $1}')"
  ip="$(printf '%s\n' "$info" | awk '{print $2}')"
  echo "  vm: ${status:-unknown} ip: ${ip:-none}"
  if [ "$status" != "RUNNING" ] || [ -z "$ip" ]; then
    continue
  fi

  resp="$(curl -sS --max-time 5 -w '\n%{http_code}' -H "Authorization: Bearer ${KEY:-}" "http://$ip:8080/health" 2>/dev/null || true)"
  code="$(printf '%s\n' "$resp" | tail -n 1)"
  body="$(printf '%s\n' "$resp" | sed '$d')"
  echo "  health: ${code:-000} ${body}"

  props="$(curl -fsS --max-time 5 -H "Authorization: Bearer ${KEY:-}" "http://$ip:8080/props" 2>/dev/null || true)"
  if [ -n "$props" ]; then
    summary="$(printf '%s\n' "$props" | jq -c '{total_slots, n_ctx: (.default_generation_settings.n_ctx // null), model: (.model_path // .default_generation_settings.model // "")}' 2>/dev/null || true)"
    echo "  props: ${summary:-$(printf '%s' "$props" | head -c 300)}"
  else
    echo "  props: unreachable"
  fi
done < <(jq -r '.variants | to_entries[] | .key' "$DEPLOY/models.json")
