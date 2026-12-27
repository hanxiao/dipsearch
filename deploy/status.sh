#!/usr/bin/env bash
# Print the VM's state, address, health and slot geometry.
source "$(dirname "$0")/gcp.sh"

KEY="${DIPSEARCH_BACKEND_KEY:-$(saved_key)}"
STATUS="$(vm_get "$VM" status || true)"
[ -n "$STATUS" ] || { echo "$VM: missing (zone $ZONE)"; exit 0; }
IP="$(vm_get "$VM" "$IP_FIELD" || true)"
echo "vm: $STATUS ip: ${IP:-none}"
[ "$STATUS" = RUNNING ] && [ -n "$IP" ] || exit 0
echo "health: $(llama health || echo unreachable)"
echo "props: $(llama props | jq -c '{total_slots, n_ctx: .default_generation_settings.n_ctx, model: .model_path}' || echo unreachable)"
