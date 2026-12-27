#!/usr/bin/env bash
# Build and deploy dipsearch with Qwen4-35B-A3B on Cloud Run L4.
#
#   deploy/cloudrun.sh weights   # once: the 33 GB weights image
#   deploy/cloudrun.sh app       # app image on top of the weights image
#   deploy/cloudrun.sh deploy    # create or update the service
#   deploy/cloudrun.sh release   # app + deploy (default)
#   deploy/cloudrun.sh all       # weights + app + deploy
#
# Override from the environment: any variable below, plus GCP_ACCOUNT, DIPSEARCH_ALLOW_UNAUTH=0 and DIPSEARCH_VERIFY=0.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

GCP_PROJECT="${GCP_PROJECT:-research-df067}"
GCP_REGION="${GCP_REGION:-us-central1}"
AR_LOCATION="${AR_LOCATION:-us}"
AR_REPO="${AR_REPO:-deepresearch}"
REGISTRY="$AR_LOCATION-docker.pkg.dev/$GCP_PROJECT/$AR_REPO"
WEIGHTS_IMAGE="${WEIGHTS_IMAGE:-$REGISTRY/qwen4-35b-a3b-weights:${WEIGHTS_TAG:-b13171-mix-8dc11a8}}"
APP_IMAGE="${APP_IMAGE:-$REGISTRY/dipsearch:${APP_TAG:-qwen4-35b-a3b-l4}}"
SERVICE="${DIPSEARCH_SERVICE:-node-deep-research}"
SERVICE_ACCOUNT="${DIPSEARCH_SERVICE_ACCOUNT:-}"
MAX_INSTANCES="${MAX_INSTANCES:-3}"

gc() { gcloud --project="$GCP_PROJECT" ${GCP_ACCOUNT:+--account="$GCP_ACCOUNT"} "$@"; }

build() { # image, dockerfile, build arg
  gc artifacts repositories describe "$AR_REPO" --location="$AR_LOCATION" >/dev/null 2>&1 ||
    gc artifacts repositories create "$AR_REPO" --location="$AR_LOCATION" --repository-format=docker
  echo "building $1"
  gc builds submit "$ROOT" --config="$ROOT/deploy/cloudbuild.yaml" --substitutions="_IMAGE=$1,_DOCKERFILE=$2,_BUILD_ARG=$3"
}
build_weights() { build "$WEIGHTS_IMAGE" deploy/Dockerfile.weights DIPSEARCH_MODEL=qwen4-35b-a3b; }
build_app() { build "$APP_IMAGE" Dockerfile "WEIGHTS_IMAGE=$WEIGHTS_IMAGE"; }

deploy_service() {
  local probe=httpGet.path=/health,httpGet.port=8080,timeoutSeconds=5
  local auth=--allow-unauthenticated
  [ "${DIPSEARCH_ALLOW_UNAUTH:-1}" != 0 ] || auth=--no-allow-unauthenticated
  echo "deploying $SERVICE to $GCP_PROJECT/$GCP_REGION"
  # 4 requests run and 8 wait in dipsearch's queue; Cloud Run answers any more with 429. The 0.2 target adds an instance
  # at 2.4 requests on average, well before the queue fills. The timeout covers the longest wait (900 s) plus a run (510 s).
  gc run deploy "$SERVICE" --region="$GCP_REGION" --platform=managed --image="$APP_IMAGE" ${SERVICE_ACCOUNT:+--service-account="$SERVICE_ACCOUNT"} \
    --gpu=1 --gpu-type=nvidia-l4 --no-gpu-zonal-redundancy --cpu=8 --memory=32Gi --no-cpu-throttling --execution-environment=gen2 \
    --min-instances=1 --max-instances="$MAX_INSTANCES" --concurrency=12 --scaling-concurrency-target=0.2 --timeout=1500 --port=8080 "$auth" --clear-env-vars --clear-secrets \
    --startup-probe="$probe,periodSeconds=10,failureThreshold=150" \
    --liveness-probe="$probe,initialDelaySeconds=60,periodSeconds=30,failureThreshold=3"
  # Traffic pinned to an older revision stays pinned on deploy, so point it at the new one.
  gc run services update-traffic "$SERVICE" --region="$GCP_REGION" --to-latest >/dev/null

  local url
  url="$(gc run services describe "$SERVICE" --region="$GCP_REGION" --format='value(status.url)')"
  echo "service URL: $url"
  [ "${DIPSEARCH_VERIFY:-1}" = 1 ] || return 0
  curl -fsS --max-time 10 --retry 4 --retry-delay 5 --retry-all-errors "$url/health" && echo
}

case "${1:-release}" in
  weights) build_weights ;;
  app) build_app ;;
  deploy) deploy_service ;;
  release) build_app; deploy_service ;;
  all) build_weights; build_app; deploy_service ;;
  *) echo "usage: $0 weights|app|deploy|release|all" >&2; exit 2 ;;
esac
