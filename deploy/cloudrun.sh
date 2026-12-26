#!/usr/bin/env bash
# Build and deploy dipsearch + Qwen4-35B-A3B on Cloud Run L4 (us-central1).
#
# First deployment:
#   deploy/cloudrun.sh weights   # one-time 33 GB weights image build (Cloud Build, 500 GB disk)
#   deploy/cloudrun.sh app       # build/push app image FROM the weights image
#   deploy/cloudrun.sh deploy    # create or update the Cloud Run L4 service
# Later app-only redeploys:
#   deploy/cloudrun.sh release   # app build + deploy
#
# Env overrides: GCP_PROJECT, GCP_REGION, GCP_ACCOUNT, AR_LOCATION, AR_REPO,
# DIPSEARCH_SERVICE, DIPSEARCH_SERVICE_ACCOUNT, MAX_INSTANCES, WEIGHTS_TAG, APP_TAG,
# WEIGHTS_IMAGE, APP_IMAGE, DIPSEARCH_ALLOW_UNAUTH=0, DIPSEARCH_VERIFY=0.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PROJECT="${GCP_PROJECT:-research-df067}"
REGION="${GCP_REGION:-us-central1}"
AR_LOCATION="${AR_LOCATION:-us}"
AR_REPO="${AR_REPO:-deepresearch}"
SERVICE="${DIPSEARCH_SERVICE:-node-deep-research}"
SERVICE_ACCOUNT="${DIPSEARCH_SERVICE_ACCOUNT:-}"
MAX_INSTANCES="${MAX_INSTANCES:-3}"
WEIGHTS_TAG="${WEIGHTS_TAG:-b13171-mix-8dc11a8}"
APP_TAG="${APP_TAG:-qwen4-35b-a3b-l4}"
AR_BASE="${AR_LOCATION}-docker.pkg.dev/${PROJECT}/${AR_REPO}"
WEIGHTS_IMAGE="${WEIGHTS_IMAGE:-${AR_BASE}/qwen4-35b-a3b-weights:${WEIGHTS_TAG}}"
APP_IMAGE="${APP_IMAGE:-${AR_BASE}/dipsearch:${APP_TAG}}"

GC=(gcloud --project="$PROJECT")
if [ -n "${GCP_ACCOUNT:-}" ]; then
  GC+=(--account="$GCP_ACCOUNT")
fi

ensure_repo() {
  if ! "${GC[@]}" artifacts repositories describe "$AR_REPO" --location="$AR_LOCATION" >/dev/null 2>&1; then
    echo "creating Artifact Registry repository $AR_REPO in $AR_LOCATION"
    "${GC[@]}" artifacts repositories create "$AR_REPO" \
      --location="$AR_LOCATION" \
      --repository-format=docker \
      --description="dipsearch Cloud Run L4 images" >/dev/null
  fi
}

submit_build() { # config_file substitutions timeout
  "${GC[@]}" builds submit "$ROOT" \
    --config="$ROOT/deploy/$1" \
    --substitutions="$2" \
    --timeout="$3"
}

build_weights() {
  ensure_repo
  echo "building weights image $WEIGHTS_IMAGE (33 GB, one-time)"
  submit_build cloudbuild.weights.yaml "_IMAGE=${WEIGHTS_IMAGE},_MODEL=qwen4-35b-a3b" 2h
}

build_app() {
  ensure_repo
  echo "building app image $APP_IMAGE FROM $WEIGHTS_IMAGE"
  submit_build cloudbuild.app.yaml "_IMAGE=${APP_IMAGE},_WEIGHTS_IMAGE=${WEIGHTS_IMAGE}" 1h
}

deploy_service() {
  ensure_repo
  local startup_probe="httpGet.path=/health,httpGet.port=8080,periodSeconds=10,timeoutSeconds=5,failureThreshold=150"
  local liveness_probe="httpGet.path=/health,httpGet.port=8080,initialDelaySeconds=60,periodSeconds=30,timeoutSeconds=5,failureThreshold=3"
  local auth_flag="--allow-unauthenticated"
  if [ "${DIPSEARCH_ALLOW_UNAUTH:-1}" = "0" ]; then
    auth_flag="--no-allow-unauthenticated"
  fi

  local sa_flag=()
  if [ -n "$SERVICE_ACCOUNT" ]; then
    sa_flag=(--service-account="$SERVICE_ACCOUNT")
  fi

  echo "deploying $SERVICE in $PROJECT/$REGION (nvidia-l4 x1, 8 CPU, 32Gi, min 1, max ${MAX_INSTANCES})"
  "${GC[@]}" run deploy "$SERVICE" \
    --region="$REGION" \
    --platform=managed \
    --image="$APP_IMAGE" \
    "${sa_flag[@]}" \
    --gpu=1 \
    --gpu-type=nvidia-l4 \
    --no-gpu-zonal-redundancy \
    --cpu=8 \
    --memory=32Gi \
    --no-cpu-throttling \
    --min-instances=1 \
    --max-instances="$MAX_INSTANCES" \
    --concurrency=6 \
    --timeout=600 \
    --port=8080 \
    --execution-environment=gen2 \
    "$auth_flag" \
    --clear-env-vars \
    --clear-secrets \
    --startup-probe="$startup_probe" \
    --liveness-probe="$liveness_probe"

  # A service whose traffic was pinned to an earlier revision keeps that split
  # on deploy, so the new revision is created and retired without serving.
  "${GC[@]}" run services update-traffic "$SERVICE" --region="$REGION" --to-latest >/dev/null

  local url
  url="$("${GC[@]}" run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
  echo "service URL: $url"

  if [ "${DIPSEARCH_VERIFY:-1}" = "1" ] && [ -n "$url" ]; then
    local code=""
    for _ in 1 2 3 4 5; do
      code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$url/health" || true)"
      if [ "$code" = "200" ]; then
        echo "health: 200 $url/health"
        return 0
      fi
      sleep 5
    done
    echo "health check failed at $url/health (last HTTP ${code:-none})" >&2
    return 1
  fi
}

case "${1:-release}" in
  weights) build_weights ;;
  app) build_app ;;
  deploy) deploy_service ;;
  release)
    build_app
    deploy_service
    ;;
  all)
    build_weights
    build_app
    deploy_service
    ;;
  *)
    echo "usage: $0 weights|app|deploy|release|all" >&2
    exit 2
    ;;
esac
