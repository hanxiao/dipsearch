#!/usr/bin/env bash
# Bring up the 3 dipsearch llama.cpp backends on GCP Spot VMs and write
# config/backends.json. Default GPU=l4; GPU=g4 uses fractional RTX PRO 6000.
#
#   deploy/up.sh              # L4 (g2-standard-8, 3 VMs, ~$0.511/h each)
#   GPU=g4 deploy/up.sh       # G4 quarter (g4-standard-12, 3 VMs, ~$0.513/h each)
#
# Reuses VMs that already exist, recreates nothing unless missing.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
GPU="${GPU:-l4}"
READY_TIMEOUT="${READY_TIMEOUT:-1800}"
FIREWALL_RULE="dipsearch-llm-8080"
NETWORK_TAG="dipsearch-llm"

case "$GPU" in
  l4)
    MACHINE="g2-standard-8"
    IMAGE_FAMILY="common-cu129-ubuntu-2404-nvidia-580"
    IMAGE_PROJECT="deeplearning-platform-release"
    DISK_TYPE="pd-balanced"
    STARTUP="$DEPLOY/startup-l4.sh"
    EXTRA_META=",install-nvidia-driver=True"
    ;;
  g4)
    # G4 stock is common in us-central1-b/c; override GCP_ZONE if capacity fails.
    MACHINE="g4-standard-12"
    IMAGE_FAMILY="ubuntu-2404-lts-amd64"
    IMAGE_PROJECT="ubuntu-os-cloud"
    DISK_TYPE="hyperdisk-balanced"
    STARTUP="$DEPLOY/startup-g4.sh"
    EXTRA_META=""
    ;;
  *)
    echo "GPU must be l4 or g4 (got: $GPU)" >&2
    exit 1
    ;;
esac

GC=(gcloud --account="$ACCOUNT" --project="$PROJECT")
VARIANTS=()
while IFS= read -r v; do VARIANTS+=("$v"); done < <(jq -r '.variants | to_entries[] | .key' "$DEPLOY/models.json")

vm_name() { jq -r --arg id "$1" '.variants[$id].vmName' "$DEPLOY/models.json"; }
instance_exists() { gcloud compute instances describe "$1" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1; }
instance_ip() { gcloud compute instances describe "$1" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null | tr -d '\r\n'; }

# 1. Backend bearer key -> .env (generated once, reused across deploys).
ENV_FILE="$ROOT/.env"
touch "$ENV_FILE"
KEY="$(grep -E '^DIPSEARCH_BACKEND_KEY=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true)"
if [ -z "$KEY" ]; then
  KEY="${DIPSEARCH_BACKEND_KEY:-$(openssl rand -hex 24)}"
  if [ -s "$ENV_FILE" ] && [ "$(tail -c 1 "$ENV_FILE" | wc -l | tr -d ' ')" = "0" ]; then
    printf '\n' >> "$ENV_FILE"
  fi
  printf 'DIPSEARCH_BACKEND_KEY=%s\n' "$KEY" >> "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "generated DIPSEARCH_BACKEND_KEY in .env"
else
  echo "reusing DIPSEARCH_BACKEND_KEY from .env"
fi

# 2. Firewall: allow tcp:8080 only from this machine's current public IP.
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

# 3. Create missing VMs in parallel (Spot, delete on preemption -> no disk bill).
create_instance() {
  local id="$1" vm="$2"
  gcloud compute instances create "$vm" \
    --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" \
    --machine-type="$MACHINE" \
    --provisioning-model=SPOT --instance-termination-action=DELETE --no-restart-on-failure \
    --image-family="$IMAGE_FAMILY" --image-project="$IMAGE_PROJECT" \
    --boot-disk-size=250GB --boot-disk-type="$DISK_TYPE" \
    --maintenance-policy=TERMINATE --scopes=cloud-platform \
    --tags="$NETWORK_TAG" \
    --metadata-from-file=startup-script="$STARTUP" \
    --metadata="DIPSEARCH_MODEL=$id,DIPSEARCH_BACKEND_KEY=$KEY$EXTRA_META" \
    --format='value(name,zone,networkInterfaces[0].accessConfigs[0].natIP)'
}

LOGDIR="$(mktemp -d)"
trap 'rm -rf "$LOGDIR"' EXIT
pids=()
logs=()
for id in "${VARIANTS[@]}"; do
  vm="$(vm_name "$id")"
  if instance_exists "$vm"; then
    echo "reuse $vm"
    continue
  fi
  echo "create $vm ($id, $GPU)"
  ( create_instance "$id" "$vm" ) > "$LOGDIR/$vm.log" 2>&1 &
  pids+=("$!")
  logs+=("$LOGDIR/$vm.log")
done

rc=0
for i in "${!pids[@]}"; do
  if wait "${pids[$i]}"; then
    cat "${logs[$i]}"
  else
    echo "create failed:" >&2
    cat "${logs[$i]}" >&2 || true
    rc=1
  fi
done
[ "$rc" -eq 0 ] || exit 1

# 4. Wait for each VM's llama-server to answer /health with the bearer key.
wait_ready() {
  local vm="$1" ip="" deadline=$((SECONDS + READY_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if ! instance_exists "$vm"; then
      echo "  $vm disappeared (preempted or deleted)" >&2
      return 1
    fi
    if [ -z "$ip" ]; then
      ip="$(instance_ip "$vm" || true)"
    fi
    if [ -n "$ip" ] && curl -fsS --max-time 5 -H "Authorization: Bearer $KEY" "http://$ip:8080/health" >/dev/null 2>&1; then
      echo "  ready: $vm ($ip)"
      return 0
    fi
    sleep 10
  done
  echo "  timeout after ${READY_TIMEOUT}s: $vm (ip=${ip:-pending})" >&2
  echo "  inspect: gcloud compute ssh $vm --zone=$ZONE --command='tail -50 /var/log/dipsearch-startup.log'" >&2
  return 1
}

pids=()
vms=()
for id in "${VARIANTS[@]}"; do
  vm="$(vm_name "$id")"
  vms+=("$vm")
  wait_ready "$vm" &
  pids+=("$!")
done
rc=0
for pid in "${pids[@]}"; do
  wait "$pid" || rc=1
done
[ "$rc" -eq 0 ] || { echo "some backends did not become ready" >&2; exit 1; }

# 5. Write config/backends.json from models.json + live external IPs.
ips_json="{}"
for vm in "${vms[@]}"; do
  ip="$(instance_ip "$vm")"
  [ -n "$ip" ] || { echo "missing external IP for $vm" >&2; exit 1; }
  ips_json="$(jq --arg vm "$vm" --arg ip "$ip" '. + {($vm): $ip}' <<< "$ips_json")"
done

mkdir -p "$ROOT/config"
TMP_CFG="$(mktemp)"
jq --arg key "$KEY" --argjson ips "$ips_json" '
  {
    apiKey: $key,
    variants: (.variants | with_entries(.value |= {
      label: .label,
      baseUrl: ("http://" + $ips[.vmName] + ":8080/v1"),
      modelName: .modelName,
      contextWindow: .contextWindow,
      maxTokens: .maxTokens,
      vision: .vision,
      slots: .slots,
      aa_v5: .aa_v5
    }))
  }' "$DEPLOY/models.json" > "$TMP_CFG"
mv "$TMP_CFG" "$ROOT/config/backends.json"
chmod 600 "$ROOT/config/backends.json"

echo "wrote $ROOT/config/backends.json"
jq -r '.variants | to_entries[] | "  \(.key)  \(.value.baseUrl)  vision=\(.value.vision)  aa_v5=\(.value.aa_v5)"' "$ROOT/config/backends.json"
echo "next: deploy/status.sh | deploy/tunnel.sh | node src/server.mjs"
