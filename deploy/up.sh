#!/usr/bin/env bash
# Deploy ONE dipsearch backend on a single GCP Spot VM and write .env for the local server.
#
#   deploy/up.sh                              # default model from deploy/models.json
#   deploy/up.sh muse-glimmer-1.5-30b         # choose one of the models in deploy/models.json
#   GPU=g4 deploy/up.sh qwen4-35b-a3b         # G4 1/4 RTX PRO 6000 fallback (24 GB)
#   GCP_ZONE=us-central1-c deploy/up.sh       # another zone if L4 capacity is exhausted
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
GPU="${GPU:-l4}"
VM_NAME="${DIPSEARCH_VM:-dipsearch}"
READY_TIMEOUT="${READY_TIMEOUT:-1800}"
FIREWALL_RULE="dipsearch-llm-8080"
NETWORK_TAG="dipsearch-llm"
MODEL="${1:-${MODEL:-$(jq -r '.defaultModel' "$DEPLOY/models.json")}}"
PROVISIONING="${DIPSEARCH_PROVISIONING:-SPOT}"

if ! jq -e --arg id "$MODEL" '.variants[$id]' "$DEPLOY/models.json" >/dev/null; then
  echo "unknown model: $MODEL (available: $(jq -r '.variants | keys | join(", ")' "$DEPLOY/models.json"))" >&2
  exit 1
fi

case "$GPU" in
  l4)
    MACHINE="g2-standard-8"
    IMAGE_FAMILY="common-cu129-ubuntu-2404-nvidia-580"
    IMAGE_PROJECT="deeplearning-platform-release"
    DISK_TYPE="pd-balanced"
    EXTRA_META=",install-nvidia-driver=True"
    ;;
  g4)
    MACHINE="g4-standard-12"
    IMAGE_FAMILY="ubuntu-2404-lts-amd64"
    IMAGE_PROJECT="ubuntu-os-cloud"
    DISK_TYPE="hyperdisk-balanced"
    EXTRA_META=""
    ;;
  *)
    echo "GPU must be l4 or g4 (got: $GPU)" >&2
    exit 1
    ;;
esac

GC=(gcloud --account="$ACCOUNT" --project="$PROJECT")
instance_exists() { gcloud compute instances describe "$1" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1; }
instance_ip() { gcloud compute instances describe "$1" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null | tr -d '\r\n'; }

# 1. Backend bearer key -> .env (generated once, reused).
ENV_FILE="$ROOT/.env"
touch "$ENV_FILE"
KEY="$(grep -E '^DIPSEARCH_BACKEND_KEY=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true)"
if [ -z "$KEY" ]; then
  KEY="${DIPSEARCH_BACKEND_KEY:-$(openssl rand -hex 24)}"
  chmod 600 "$ENV_FILE"
  echo "generated DIPSEARCH_BACKEND_KEY"
fi

# 2. Firewall: tcp:8080 from this machine's current public IP only.
MY_IP="$(curl -fsS --max-time 10 https://api.ipify.org || curl -fsS --max-time 10 https://ifconfig.me/ip)"
MY_IP="$(printf '%s' "$MY_IP" | tr -d '[:space:]')"
[ -n "$MY_IP" ] || { echo "could not determine public IP" >&2; exit 1; }
case "$MY_IP" in
  *:*) CIDR="$MY_IP/128" ;;
  *)   CIDR="$MY_IP/32" ;;
esac
echo "firewall source: $CIDR"
if "${GC[@]}" compute firewall-rules describe "$FIREWALL_RULE" >/dev/null 2>&1; then
  "${GC[@]}" compute firewall-rules update "$FIREWALL_RULE" --allow=tcp:8080 --source-ranges="$CIDR" --quiet
else
  "${GC[@]}" compute firewall-rules create "$FIREWALL_RULE" \
    --network=default --direction=INGRESS --action=ALLOW --rules=tcp:8080 \
    --source-ranges="$CIDR" --target-tags="$NETWORK_TAG" --quiet
fi

# 3. One VM, one model recipe from deploy/models.json.
SPEC_FILE="$(mktemp)"
trap 'rm -f "$SPEC_FILE"' EXIT
jq --arg id "$MODEL" --arg gpu "$GPU" '
  .variants[$id] + {model: $id, gpu: $gpu, llamaCppUrl: .llamaCppUrl}
' "$DEPLOY/models.json" > "$SPEC_FILE"

if instance_exists "$VM_NAME"; then
  CUR_MODEL="$("${GC[@]}" compute instances describe "$VM_NAME" --zone="$ZONE" --format='value(metadata.items)' 2>/dev/null | grep -o 'DIPSEARCH_MODEL=[^,]*' | cut -d= -f2 || true)"
  if [ -n "$CUR_MODEL" ] && [ "$CUR_MODEL" != "$MODEL" ]; then
    echo "$VM_NAME is already running $CUR_MODEL; run deploy/down.sh first to switch models" >&2
    exit 1
  fi
  echo "reuse $VM_NAME"
else
  PROV_ARGS=()
  if [ "$PROVISIONING" = "SPOT" ]; then
    PROV_ARGS=(--provisioning-model=SPOT --instance-termination-action=DELETE --no-restart-on-failure)
  elif [ "$PROVISIONING" != "STANDARD" ]; then
    echo "DIPSEARCH_PROVISIONING must be SPOT or STANDARD (got: $PROVISIONING)" >&2
    exit 1
  fi
  echo "create $VM_NAME ($MODEL, $GPU, $PROVISIONING) in $ZONE"
  "${GC[@]}" compute instances create "$VM_NAME" \
    --zone="$ZONE" \
    --machine-type="$MACHINE" \
    ${PROV_ARGS[@]+"${PROV_ARGS[@]}"} \
    --image-family="$IMAGE_FAMILY" --image-project="$IMAGE_PROJECT" \
    --boot-disk-size=250GB --boot-disk-type="$DISK_TYPE" \
    --maintenance-policy=TERMINATE --scopes=cloud-platform \
    --tags="$NETWORK_TAG" \
    --metadata-from-file="startup-script=$DEPLOY/startup.sh,dipsearch-spec=$SPEC_FILE" \
    --metadata="DIPSEARCH_MODEL=$MODEL,DIPSEARCH_BACKEND_KEY=$KEY$EXTRA_META" \
    --format='value(name,zone,networkInterfaces[0].accessConfigs[0].natIP)'
fi

# 4. Wait for llama-server /health.
IP=""
DEADLINE=$((SECONDS + READY_TIMEOUT))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  if ! instance_exists "$VM_NAME"; then
    echo "$VM_NAME disappeared (preempted or deleted)" >&2
    exit 1
  fi
  [ -n "$IP" ] || IP="$(instance_ip "$VM_NAME" || true)"
  if [ -n "$IP" ] && curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$IP:8080/health" >/dev/null 2>&1; then
    echo "ready: $VM_NAME ($IP)"
    break
  fi
  sleep 10
done
if [ -z "$IP" ] || ! curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$IP:8080/health" >/dev/null 2>&1; then
  echo "timeout after ${READY_TIMEOUT}s waiting for $VM_NAME (ip=${IP:-pending})" >&2
  echo "inspect: gcloud compute ssh $VM_NAME --zone=$ZONE --command='tail -50 /var/log/dipsearch-startup.log'" >&2
  exit 1
fi

# 5. Write .env for the local Node server, using the live slot/context geometry.
PROPS="$(curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$IP:8080/props" 2>/dev/null || true)"
N_CTX="$(printf '%s' "$PROPS" | jq -r '.default_generation_settings.n_ctx // empty' 2>/dev/null || true)"
N_SLOTS="$(printf '%s' "$PROPS" | jq -r '.total_slots // empty' 2>/dev/null || true)"
cat > "$ENV_FILE" <<EOF
DIPSEARCH_MODEL=$MODEL
DIPSEARCH_BASE_URL=http://$IP:8080/v1
DIPSEARCH_BACKEND_KEY=$KEY
EOF
[ -n "$N_CTX" ] && echo "DIPSEARCH_CONTEXT_WINDOW=$N_CTX" >> "$ENV_FILE"
[ -n "$N_SLOTS" ] && echo "DIPSEARCH_SLOTS=$N_SLOTS" >> "$ENV_FILE"
chmod 600 "$ENV_FILE"
echo "wrote $ENV_FILE for $MODEL"
echo "next: scripts/serve.sh start"
