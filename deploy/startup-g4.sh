#!/bin/bash
# First-boot provisioning for a fractional G4 VM (g4-standard-12, 24 GB VRAM).
# Metadata: DIPSEARCH_MODEL=<variant id>, DIPSEARCH_BACKEND_KEY=<bearer key>.
# G4 exposes a SR-IOV vGPU, so it boots plain Ubuntu 24.04 and installs the GRID
# driver plus pip CUDA runtime libs instead of using the DLVM image driver.
set -euo pipefail
exec >>/var/log/dipsearch-startup.log 2>&1
echo "[startup] $(date -u +%FT%TZ) host=$(hostname)"
export DEBIAN_FRONTEND=noninteractive

md() { curl -fsS -H 'Metadata-Flavor: Google' "http://metadata.google.internal/computeMetadata/v1/instance/attributes/$1"; }
MODEL="$(md DIPSEARCH_MODEL)"
KEY="$(md DIPSEARCH_BACKEND_KEY)"
echo "[startup] model=$MODEL"

apt-get update -qq
apt-get install -y -qq python3-pip python3-venv python3-dev curl jq mdadm ffmpeg libsndfile1 espeak-ng git build-essential \
  linux-headers-"$(uname -r)" pkg-config libglvnd-dev >/dev/null

# Fractional G4 vGPU (10de:2bb5) rejects the standard DLVM driver.
if ! nvidia-smi >/dev/null 2>&1; then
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

pip3 install --break-system-packages --ignore-installed -q huggingface_hub nvidia-cuda-runtime-cu12 nvidia-cublas-cu12 || \
  pip3 install -q huggingface_hub nvidia-cuda-runtime-cu12 nvidia-cublas-cu12
# llama.cpp's libggml-cuda.so needs CUDA runtime libs that plain Ubuntu lacks.
python3 -c 'import nvidia.cuda_runtime, nvidia.cublas, os; print(os.path.join(nvidia.cuda_runtime.__path__[0], "lib") + "\n" + os.path.join(nvidia.cublas.__path__[0], "lib"))' \
  > /etc/ld.so.conf.d/nvidia-pip-cu12.conf
ldconfig

LLAMA_URL="https://github.com/unslothai/llama.cpp/releases/download/b13171-mix-8dc11a8/app-b13171-mix-8dc11a8-linux-x64-cuda12-portable.tar.gz"
mkdir -p /opt/llama /opt/models /opt/dipsearch
if [ ! -x /opt/llama/llama-server ]; then
  echo "[startup] downloading llama.cpp"
  curl -fsSL "$LLAMA_URL" -o /opt/llama.tar.gz
  tar -xzf /opt/llama.tar.gz -C /opt/llama --strip-components=1
  rm -f /opt/llama.tar.gz
  chmod +x /opt/llama/llama-server /opt/llama/llama-cli /opt/llama/llama-quantize 2>/dev/null || true
fi

dl() { # repo, space-separated patterns, local dir
  echo "[startup] downloading $1 -> $3"
  python3 - "$1" "$2" "$3" <<'PY'
import os, sys
from huggingface_hub import snapshot_download
repo, patterns, out = sys.argv[1], sys.argv[2].split(), sys.argv[3]
os.makedirs(out, exist_ok=True)
snapshot_download(repo_id=repo, allow_patterns=patterns, local_dir=out)
PY
}

case "$MODEL" in
  muse-glimmer-1.5-30b)
    dl unsloth/Muse-Glimmer-1.5-30B-GGUF \
      "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf" \
      /opt/models/muse15-q4
    DEFAULT_ARGS="-m /opt/models/muse15-q4/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf -md /opt/models/muse15-q4/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf --spec-type draft-dflash2 --spec-draft-n-max 15 -ngl 99 --fit-target 768 -ub 512 -b 2048 --jinja --alias muse-glimmer-1.5-30b --parallel 4 --host 0.0.0.0 --port 8080 --api-key $KEY"
    ;;
  qwen4-35b-a3b)
    dl unsloth/Qwen4-35B-A3B-GGUF "UD-IQ4_XS/* mmproj-F16.gguf" /opt/models/qwen4-35b-a3b
    DEFAULT_ARGS="-m /opt/models/qwen4-35b-a3b/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf --mmproj /opt/models/qwen4-35b-a3b/mmproj-F16.gguf --spec-type draft-mtp --spec-draft-n-max 2 -ngl 99 -fa on --cache-type-k q4_0 --cache-type-v q4_0 --fit-target 768 -ub 512 -b 2048 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU --jinja --alias qwen4-35b-a3b --parallel 4 --host 0.0.0.0 --port 8080 --api-key $KEY"
    ;;
  nanbeige4.3-3b)
    dl Nanbeige/Nanbeige4.3-3B-GGUF "Nanbeige4.3-3B-Q4_K_M.gguf" /opt/models/nanbeige43-3b
    dl Nanbeige/Nanbeige4.3-3B-Dflash2 "*.json *.safetensors" /opt/models/nanbeige43-3b-dflash2
    dl Nanbeige/Nanbeige4.3-3B "*.json tokenizer*" /opt/models/nanbeige43-3b-meta
    DRAFT=/opt/models/nanbeige43-3b-dflash2/Nanbeige4.3-3B-DFlash2-Q4_K_M.gguf
    if [ ! -f "$DRAFT" ]; then
      echo "[startup] converting Nanbeige4.3-3B-Dflash2 -> Q4_K_M"
      mkdir -p /opt/llama-convert
      [ -d /opt/llama-convert/llama.cpp ] || \
        git clone --depth 1 https://github.com/ggml-org/llama.cpp.git /opt/llama-convert/llama.cpp
      python3 -m venv /opt/llama-convert/venv
      /opt/llama-convert/venv/bin/pip install -q --upgrade pip
      /opt/llama-convert/venv/bin/pip install -q torch --index-url https://download.pytorch.org/whl/cpu
      /opt/llama-convert/venv/bin/pip install -q safetensors sentencepiece transformers pyyaml numpy protobuf
      /opt/llama-convert/venv/bin/pip install -q -e /opt/llama-convert/llama.cpp/gguf-py
      /opt/llama-convert/venv/bin/python /opt/llama-convert/llama.cpp/convert_hf_to_gguf.py \
        /opt/models/nanbeige43-3b-dflash2 \
        --target-model-dir /opt/models/nanbeige43-3b-meta \
        --outfile /opt/models/nanbeige43-3b-dflash2/Nanbeige4.3-3B-DFlash2-BF16.gguf \
        --outtype bf16
      /opt/llama/llama-quantize \
        /opt/models/nanbeige43-3b-dflash2/Nanbeige4.3-3B-DFlash2-BF16.gguf \
        "$DRAFT" Q4_K_M
      rm -f /opt/models/nanbeige43-3b-dflash2/Nanbeige4.3-3B-DFlash2-BF16.gguf
    fi
    DEFAULT_ARGS="-m /opt/models/nanbeige43-3b/Nanbeige4.3-3B-Q4_K_M.gguf -md /opt/models/nanbeige43-3b-dflash2/Nanbeige4.3-3B-DFlash2-Q4_K_M.gguf --spec-type draft-dflash2 --spec-draft-n-max 7 -ngl 99 -fa on --cache-type-k q4_0 --cache-type-v q4_0 --fit-target 768 -ub 512 -b 2048 --jinja --alias nanbeige4.3-3b --parallel 4 --host 0.0.0.0 --port 8080 --api-key $KEY"
    ;;
  *)
    echo "[startup] unknown model: $MODEL" >&2
    exit 1
    ;;
esac

# tune.sh overwrites serve.args; only seed defaults when absent.
if [ ! -s /opt/dipsearch/serve.args ]; then
  printf '%s\n' "$DEFAULT_ARGS" > /opt/dipsearch/serve.args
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
touch /opt/ready
