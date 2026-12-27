#!/usr/bin/env bash
# Serve one model from deploy/models.json on a single GCP Spot VM and write .env for the local server.
#
#   deploy/up.sh                                   # the default model on an L4
#   deploy/up.sh muse-glimmer-1.5-30b              # another recipe
#   GPU=g4 deploy/up.sh                            # quarter of an RTX PRO 6000, also 24 GB
#   GCP_ZONE=us-central1-c deploy/up.sh            # when the zone is out of L4s
#   DIPSEARCH_PROVISIONING=STANDARD deploy/up.sh   # no preemption
source "$(dirname "$0")/gcp.sh"

MODELS="$ROOT/deploy/models.json"
MODEL="${1:-${MODEL:-$(jq -r .defaultModel "$MODELS")}}"
GPU="${GPU:-l4}"
PROVISIONING="${DIPSEARCH_PROVISIONING:-SPOT}"
READY_TIMEOUT="${READY_TIMEOUT:-1800}"
die() { echo "$*" >&2; exit 1; }

jq -e --arg id "$MODEL" '.variants[$id]' "$MODELS" >/dev/null ||
  die "unknown model: $MODEL (available: $(jq -r '.variants | keys | join(", ")' "$MODELS"))"
case "$GPU" in
  l4) MACHINE=g2-standard-8 DISK=pd-balanced DRIVER=,install-nvidia-driver=True
      IMAGE=(--image-family=common-cu129-ubuntu-2404-nvidia-580 --image-project=deeplearning-platform-release) ;;
  g4) MACHINE=g4-standard-12 DISK=hyperdisk-balanced DRIVER=
      IMAGE=(--image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud) ;;
  *) die "GPU must be l4 or g4 (got: $GPU)" ;;
esac
case "$PROVISIONING" in
  SPOT) PROVISION=(--provisioning-model=SPOT --instance-termination-action=DELETE --no-restart-on-failure) ;;
  STANDARD) PROVISION=(--provisioning-model=STANDARD) ;;
  *) die "DIPSEARCH_PROVISIONING must be SPOT or STANDARD (got: $PROVISIONING)" ;;
esac

# The backend key is generated once, then reused from .env or from the running VM.
KEY="$(saved_key)"
KEY="${KEY:-${DIPSEARCH_BACKEND_KEY:-$(openssl rand -hex 24)}}"

# Port 8080 opens to this machine's public address only.
MY_IP="$(curl -fsS --max-time 10 https://api.ipify.org || curl -fsS --max-time 10 https://ifconfig.me/ip)" || die "could not determine public IP"
case "$MY_IP" in *:*) CIDR="$MY_IP/128" ;; *) CIDR="$MY_IP/32" ;; esac
if firewall_exists; then
  gc compute firewall-rules update "$FIREWALL" --allow=tcp:8080 --source-ranges="$CIDR" --quiet
else
  gc compute firewall-rules create "$FIREWALL" --network=default --direction=INGRESS --action=ALLOW --rules=tcp:8080 \
    --source-ranges="$CIDR" --target-tags=dipsearch-llm --quiet
fi

if vm_exists "$VM"; then
  RUNNING="$(vm_get "$VM" metadata.items.DIPSEARCH_MODEL)"
  [ "$RUNNING" = "$MODEL" ] || die "$VM already runs $RUNNING; run deploy/down.sh first to switch models"
  KEY="$(vm_get "$VM" metadata.items.DIPSEARCH_BACKEND_KEY)"
  echo "reusing $VM"
else
  SPEC="$(mktemp)"
  trap 'rm -f "$SPEC"' EXIT
  jq --arg id "$MODEL" --arg gpu "$GPU" '.variants[$id] + {gpu: $gpu, llamaCppUrl}' "$MODELS" > "$SPEC"
  echo "creating $VM ($MODEL, $GPU, $PROVISIONING) in $ZONE"
  gc compute instances create "$VM" --zone="$ZONE" --machine-type="$MACHINE" "${PROVISION[@]}" "${IMAGE[@]}" \
    --boot-disk-size=250GB --boot-disk-type="$DISK" --maintenance-policy=TERMINATE --scopes=cloud-platform --tags=dipsearch-llm \
    --metadata-from-file="startup-script=$ROOT/deploy/startup.sh,dipsearch-spec=$SPEC" \
    --metadata="DIPSEARCH_MODEL=$MODEL,DIPSEARCH_BACKEND_KEY=$KEY$DRIVER"
fi

echo "waiting up to ${READY_TIMEOUT}s for llama-server"
DEADLINE=$((SECONDS + READY_TIMEOUT))
while :; do
  vm_exists "$VM" || die "$VM disappeared (preempted or deleted)"
  IP="$(vm_get "$VM" "$IP_FIELD" || true)"
  if [ -n "$IP" ] && llama health >/dev/null; then break; fi
  [ "$SECONDS" -lt "$DEADLINE" ] ||
    die "timed out (ip ${IP:-pending}); inspect: gcloud compute ssh $VM --zone=$ZONE --command='tail -50 /var/log/dipsearch-startup.log'"
  sleep 10
done

# Take the slot geometry from the live server.
umask 077
{
  printf 'DIPSEARCH_MODEL=%s\nDIPSEARCH_BASE_URL=http://%s:8080/v1\nDIPSEARCH_BACKEND_KEY=%s\n' "$MODEL" "$IP" "$KEY"
  llama props | jq -r '"DIPSEARCH_CONTEXT_WINDOW=\(.default_generation_settings.n_ctx // empty)", "DIPSEARCH_SLOTS=\(.total_slots // empty)"' || true
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"
echo "$MODEL is ready at $IP; wrote .env. Next: scripts/serve.sh start"
