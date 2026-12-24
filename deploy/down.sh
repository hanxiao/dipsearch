#!/usr/bin/env bash
# Delete the 3 dipsearch Spot VMs and the firewall rule, then confirm they are gone.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$ROOT/deploy"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
FIREWALL_RULE="dipsearch-llm-8080"

instance_exists() { gcloud compute instances describe "$1" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1; }

vms=()
while IFS= read -r vm; do vms+=("$vm"); done < <(jq -r '.variants | to_entries[] | .value.vmName' "$DEPLOY/models.json")

pids=()
for vm in "${vms[@]}"; do
  if instance_exists "$vm"; then
    echo "delete $vm"
    gcloud compute instances delete "$vm" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" --quiet &
    pids+=("$!")
  else
    echo "absent $vm"
  fi
done
for pid in "${pids[@]}"; do
  wait "$pid" || echo "delete reported an error (continuing)" >&2
done

if gcloud compute firewall-rules describe "$FIREWALL_RULE" --account="$ACCOUNT" --project="$PROJECT" >/dev/null 2>&1; then
  echo "delete firewall rule $FIREWALL_RULE"
  gcloud compute firewall-rules delete "$FIREWALL_RULE" --account="$ACCOUNT" --project="$PROJECT" --quiet
else
  echo "absent firewall rule $FIREWALL_RULE"
fi

# Confirm nothing remains.
rc=0
for vm in "${vms[@]}"; do
  if instance_exists "$vm"; then
    echo "STILL PRESENT: $vm" >&2
    rc=1
  fi
done
if gcloud compute firewall-rules describe "$FIREWALL_RULE" --account="$ACCOUNT" --project="$PROJECT" >/dev/null 2>&1; then
  echo "STILL PRESENT: firewall rule $FIREWALL_RULE" >&2
  rc=1
fi
if [ "$rc" -eq 0 ]; then
  echo "confirmed: all dipsearch VMs and firewall rule deleted (project=$PROJECT zone=$ZONE)"
fi
exit "$rc"
