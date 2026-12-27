#!/usr/bin/env bash
# Delete the VM (or the VMs named as arguments) and the firewall rule every dipsearch VM shares.
source "$(dirname "$0")/gcp.sh"

[ $# -gt 0 ] || set -- "$VM"
for vm in "$@"; do
  if vm_exists "$vm"; then gc compute instances delete "$vm" --zone="$ZONE" --quiet; else echo "absent: $vm"; fi
done
if firewall_exists; then gc compute firewall-rules delete "$FIREWALL" --quiet; else echo "absent: $FIREWALL"; fi

for vm in "$@"; do
  if vm_exists "$vm"; then echo "STILL PRESENT: $vm" >&2; exit 1; fi
done
echo "deleted: $*"
