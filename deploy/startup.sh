#!/bin/bash
# First-boot provisioning for one dipsearch VM (L4 or G4, 24 GB VRAM).
# Reads the model recipe from the `dipsearch-spec` metadata JSON (written by deploy/up.sh).
set -euo pipefail
exec >>/var/log/dipsearch-startup.log 2>&1
echo "[startup] $(date -u +%FT%TZ) host=$(hostname)"
export DEBIAN_FRONTEND=noninteractive

md() { curl -fsS -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"; }
MODEL="$(md DIPSEARCH_MODEL)"
KEY="$(md DIPSEARCH_BACKEND_KEY)"
SPEC="$(md dipsearch-spec)"
GPU="$(printf '%s' "$SPEC" | jq -r '.gpu // "l4"')"
echo "[startup] model=$MODEL gpu=$GPU"

apt-get update -qq
PKGS="python3-pip python3-venv python3-dev curl jq git build-essential"
if [ "$GPU" = "g4" ]; then
  PKGS="$PKGS linux-headers-$(uname -r) pkg-config libglvnd-dev"
fi
apt-get install -y -qq $PKGS >/dev/null

if [ "$GPU" = "g4" ] && ! nvidia-smi >/dev/null 2>&1; then
  echo "[startup] installing NVIDIA GRID vGPU driver 580.159.03"
  gcloud storage cp gs://gce-nvidia-vgpu-drivers/G4_VGPU/NVIDIA-Linux-x86_64-580.159.03-grid-gcp.run /tmp/grid.run || \
    curl -fsSL https://storage.googleapis.com/gce-nvidia-vgpu-drivers/G4_VGPU/NVIDIA-Linux-x86_64-580.159.03-grid-gcp.run -o /tmp/grid.run
  chmod +x /tmp/grid.run
  /tmp/grid.run -s --no-questions --dkms
  rm -f /tmp/grid.run
fi

if nvidia-smi --query-gpu=ecc.mode.current --format=csv,noheader 2>/dev/null | grep -qi Enabled; then
  echo "[startup] ECC enabled: disabling and rebooting"
  nvidia-smi -e 0 && reboot && exit 0
fi

pip3 install --break-system-packages --ignore-installed -q huggingface_hub
if [ "$GPU" = "g4" ]; then
  pip3 install --break-system-packages --ignore-installed -q nvidia-cuda-runtime-cu12 nvidia-cublas-cu12
  python3 -c 'import nvidia.cuda_runtime, nvidia.cublas, os; print(os.path.join(nvidia.cuda_runtime.__path__[0], "lib") + "\n" + os.path.join(nvidia.cublas.__path__[0], "lib"))' \
    > /etc/ld.so.conf.d/nvidia-pip-cu12.conf
  ldconfig
fi

LLAMA_URL="$(printf '%s' "$SPEC" | jq -r '.llamaCppUrl')"
mkdir -p /opt/llama /opt/models /opt/dipsearch
if [ ! -x /opt/llama/llama-server ]; then
  echo "[startup] downloading llama.cpp"
  curl -fsSL "$LLAMA_URL" -o /opt/llama.tar.gz
  tar -xzf /opt/llama.tar.gz -C /opt/llama --strip-components=1
  rm -f /opt/llama.tar.gz
  chmod +x /opt/llama/llama-server /opt/llama/llama-cli /opt/llama/llama-quantize 2>/dev/null || true
fi

dl() { # repo, patterns, dir
  echo "[startup] downloading $1 -> $3"
  python3 - "$1" "$2" "$3" <<'PY'
import os, sys
from huggingface_hub import snapshot_download
repo, patterns, out = sys.argv[1], sys.argv[2].split(), sys.argv[3]
os.makedirs(out, exist_ok=True)
snapshot_download(repo_id=repo, allow_patterns=patterns, local_dir=out)
PY
}

while IFS= read -r row; do
  [ -n "$row" ] || continue
  dl "$(printf '%s' "$row" | jq -r '.repo')" "$(printf '%s' "$row" | jq -r '.patterns')" "$(printf '%s' "$row" | jq -r '.dir')"
done < <(printf '%s' "$SPEC" | jq -c '.downloads[]')

DRAFT="$(printf '%s' "$SPEC" | jq -r '.dflash2.draft // empty')"
if [ -n "$DRAFT" ] && [ ! -f "$DRAFT" ]; then
  SRC="$(printf '%s' "$SPEC" | jq -r '.dflash2.source')"
  META="$(printf '%s' "$SPEC" | jq -r '.dflash2.meta')"
  echo "[startup] converting DFlash2 draft -> Q4_K_M"
  mkdir -p /opt/llama-convert
  [ -d /opt/llama-convert/llama.cpp ] || \
    git clone --depth 1 https://github.com/ggml-org/llama.cpp.git /opt/llama-convert/llama.cpp
  python3 -m venv /opt/llama-convert/venv
  /opt/llama-convert/venv/bin/pip install -q --upgrade pip
  /opt/llama-convert/venv/bin/pip install -q torch --index-url https://download.pytorch.org/whl/cpu
  /opt/llama-convert/venv/bin/pip install -q safetensors sentencepiece transformers pyyaml numpy protobuf
  /opt/llama-convert/venv/bin/pip install -q -e /opt/llama-convert/llama.cpp/gguf-py
  BF16="$(dirname "$DRAFT")/$(basename "$DRAFT" .gguf)-BF16.gguf"
  /opt/llama-convert/venv/bin/python /opt/llama-convert/llama.cpp/convert_hf_to_gguf.py \
    "$SRC" --target-model-dir "$META" --outfile "$BF16" --outtype bf16
  /opt/llama/llama-quantize "$BF16" "$DRAFT" Q4_K_M
  rm -f "$BF16"
fi

if [ ! -s /opt/dipsearch/serve.args ]; then
  SERVE_ARGS="$(printf '%s' "$SPEC" | jq -r '.serveArgs')"
  SERVE_ARGS="${SERVE_ARGS//\$\{KEY\}/$KEY}"
  printf '%s\n' "$SERVE_ARGS" > /opt/dipsearch/serve.args
fi

cat > /etc/systemd/system/llama-server.service <<'UNIT'
[Unit]
Description=dipsearch llama-server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/bin/bash -c 'exec /opt/llama/llama-server $(cat /opt/dipsearch/serve.args)'
Restart=always
RestartSec=5
LimitMEMLOCK=infinity
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now llama-server

nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader || true
echo "[startup] ready $(date -u +%FT%TZ)"
