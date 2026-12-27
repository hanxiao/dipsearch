# Settings and helpers shared by up.sh, down.sh and status.sh. Every setting can be overridden from the environment.
# shellcheck shell=bash disable=SC2034
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
ZONE="${GCP_ZONE:-us-central1-b}"
VM="${DIPSEARCH_VM:-dipsearch}"
FIREWALL=dipsearch-llm-8080

gc() { gcloud --account="${GCP_ACCOUNT:-han.xiao@elastic.co}" --project="${GCP_PROJECT:-jinaai-dev}" "$@"; }
vm_get() { gc compute instances describe "$1" --zone="$ZONE" --format="value($2)" 2>/dev/null | tr -d '\r'; } # name, field
vm_exists() { [ -n "$(vm_get "$1" name)" ]; }
firewall_exists() { gc compute firewall-rules describe "$FIREWALL" >/dev/null 2>&1; }
saved_key() { grep -s '^DIPSEARCH_BACKEND_KEY=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true; }
llama() { curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$IP:8080/$1" 2>/dev/null; }
IP_FIELD='networkInterfaces[0].accessConfigs[0].natIP'
