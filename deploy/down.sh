#!/usr/bin/env bash
# Delete the dipsearch Spot VM (or the VM names given) and the firewall rule.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

ACCOUNT="${GCP_ACCOUNT:-han.xiao@elastic.co}"
PROJECT="${GCP_PROJECT:-jinaai-dev}"
ZONE="${GCP_ZONE:-us-central1-b}"
FIREWALL_RULE="dipsearch-llm-8080"
VM_NAME="${DIPSEARCH_VM:-dipsearch}"
VMS=("$@")
[ "${#VMS[@]}" -gt 0 ] || VMS=("$VM_NAME")

instance_exists() { gcloud compute instances describe "$1" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1; }

for vm in "${VMS[@]}"; do
  if instance_exists "$vm"; then
    echo "delete $vm"
    gcloud compute instances delete "$vm" --account="$ACCOUNT" --project="$PROJECT" --zone="$ZONE" --quiet
  else
    echo "absent $vm"
  fi
done

if gcloud compute firewall-rules describe "$FIREWALL_RULE" --account="$ACCOUNT" --project="$PROJECT" >/dev/null 2>&1; then
  echo "delete firewall rule $FIREWALL_RULE"
  gcloud compute firewall-rules delete "$FIREWALL_RULE" --account="$ACCOUNT" --project="$PROJECT" --quiet
else
  echo "absent firewall rule $FIREWALL_RULE"
fi

rc=0
for vm in "${VMS[@]}"; do
  if instance_exists "$vm"; then
    echo "STILL PRESENT: $vm" >&2
    rc=1
  fi
done
[ "$rc" -eq 0 ] && echo "confirmed: deleted ${VMS[*]}"
exit "$rc"
