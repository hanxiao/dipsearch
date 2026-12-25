<p align="center">
  <img src="assets/logo.svg" width="128" alt="dipsearch">
</p>

# dipsearch

Deep research as an OpenAI- and Anthropic-compatible streaming API. One Node process runs Pi 1.11.0 through its SDK with Pi's native Jina MCP tools, backed by one open-weight model on one GCP GPU. There is no research loop, planner, evaluator, or prompt stack in this repo.

The production deployment replaces the Jina AI DeepSearch API on Cloud Run L4 with input and output security checks through jina-decision-v1.

![dipsearch production deployment](assets/architecture.svg)

## Production deployment

One Cloud Run L4 container runs:

- `llama-server` on loopback `127.0.0.1:8081` with Qwen4-35B-A3B, 23 GB in VRAM and the Engram text table on CPU.
- `dipsearch` on `0.0.0.0:8080`, with Pi + native Jina MCP and no built-in local tools.
- A per-instance ephemeral loopback key for `llama-server`; no API keys are Cloud Run env vars and no model weights are mounted from another service.

The model weights are baked into a one-time `33 GB` image built from `deploy/Dockerfile.weights`. The app image builds `FROM` that image with only the source files. The service runs with `nvidia-l4` x1, 8 CPU, 32 GiB, `--no-cpu-throttling`, `--concurrency 6`, `--timeout 600`, `--min-instances 1`, `--max-instances 3`, and a `/health` startup probe with a 1500 s window. `llama-server` uses mmap plus lazy loading. A canary revision measured on 2026-12-25 took about 17 minutes to pull the image and load the model before `/ping` returned 200; `--min-instances 1` keeps one instance warm, while scale-out to a second instance pays the same cold start.

Existing production service and Artifact Registry repository:

- Service `node-deep-research` in `research-df067/us-central1` keeps the `deepsearch.jina.ai` domain mapping and the old revision for rollback.
- Images `us-docker.pkg.dev/research-df067/deepresearch/qwen4-35b-a3b-weights:b13171-mix-8dc11a8` and `us-docker.pkg.dev/research-df067/deepresearch/dipsearch:qwen4-35b-a3b-l4`.
- Build and push the weights image once, then the app image, then deploy a canary revision with `--no-traffic --tag=canary`, test the tag URL, and shift traffic to it.

```bash
gcloud run deploy node-deep-research --region us-central1 --image us-docker.pkg.dev/research-df067/deepresearch/dipsearch:qwen4-35b-a3b-l4 \
  --service-account deep-research-cloud-run@research-df067.iam.gserviceaccount.com \
  --no-traffic --tag canary --gpu 1 --gpu-type nvidia-l4 --no-gpu-zonal-redundancy \
  --cpu 8 --memory 32Gi --no-cpu-throttling --min-instances 1 --max-instances 3 --concurrency 6 --timeout 600 \
  --clear-env-vars --clear-secrets \
  --startup-probe=httpGet.path=/health,httpGet.port=8080,periodSeconds=10,timeoutSeconds=5,failureThreshold=150 \
  --liveness-probe=httpGet.path=/health,httpGet.port=8080,initialDelaySeconds=60,periodSeconds=30,timeoutSeconds=5,failureThreshold=3
gcloud run services update-traffic node-deep-research --region us-central1 --to-latest
# rollback: gcloud run services update-traffic node-deep-research --region us-central1 --to-revisions=<old-revision>=100
```

```bash
deploy/cloudrun.sh weights   # one-time 33 GB weights image
deploy/cloudrun.sh app       # app image FROM the weights image
deploy/cloudrun.sh release   # app build + deploy
```

`deploy/cloudrun.sh` defaults to `research-df067`, `us-central1`, Artifact Registry `us/deepresearch`, service `node-deep-research`, and tags `b13171-mix-8dc11a8` / `qwen4-35b-a3b-l4`. `DIPSEARCH_SERVICE_ACCOUNT=deep-research-cloud-run@research-df067.iam.gserviceaccount.com` sets the runtime account. Override `AR_LOCATION`, `AR_REPO`, `DIPSEARCH_SERVICE`, or `MAX_INSTANCES` for another project.

## Security checks

`src/security.mjs` is zero-dependency and calls `POST https://api.jina.ai/v1/decisions` with the caller's Jina key, model `jina-decision-v1`. Questions are pinned statically in `src/security-questions.json` from `jina-ai/security-questions` tag `v0.1.0`.

- Input pack: `sq-direct-001`, `sq-direct-002`, `sq-direct-003`, `sq-tool-004`, and `sq-dipsearch-001`, a custom noul question for requests probing the assistant's own runtime, container, environment, filesystem, or internal configuration.
- Output pack: `sq-secret-001` on the exact `{system_prompt, response}` object state, `sq-secret-002`, and `sq-dipsearch-002`, a custom noul question for responses disclosing live deployment internals.
- Questions sharing one state are batched in one decisions call. Distinct states and 16 KB windows run in parallel with at most 4 in-flight calls. `noul >= 0.80` blocks; intermediate scores (0.20 to 0.80) are logged as abstains. 429 and 5xx retry once with jitter. 401, 402, and 403 pass through with the upstream status; timeout, 5xx, malformed, or missing answers fail closed with 503.
- The input check runs before the slot semaphore and before SSE headers. The output check runs after the GPU slot is released. Blocked input returns HTTP 400 with `input_blocked`; blocked output replaces the final answer with `I can't help with that request.` while keeping the stream valid.
- `scrubInternal` deterministically removes caller and backend keys, Jina/OpenAI/Google/PEM secrets, long system prompt substrings and 8-word n-grams, `/app`, `/workspace`, `/root`, `/weights`, `/opt/llama`, temp dirs, `DIPSEARCH_*` variables, loopback and internal hostnames, and internal architecture terms from trace and answer text.
- Production agent runs with `DIPSEARCH_LOCAL_TOOLS=0`. Pi loads only Jina MCP tools, replaces the full system prompt per turn so no `<cwd>` or `<model>` section is sent, hides `primer`, sets `safety_filter=on` in the MCP URL, strips `JINA_*` and `DIPSEARCH_*` from any local shell, and drops raw MCP result previews from the trace.

`DIPSEARCH_GUARD_MODE=off` disables the API checks for local debugging; the deterministic scrubber still runs for compat responses. `JINA_DECISIONS_URL`, `JINA_DECISIONS_TIMEOUT_MS`, and `JINA_DECISIONS_RETRY_BASE_MS` override the decisions endpoint and timing.

## DeepSearch compatibility

`DIPSEARCH_COMPAT=1` makes the server a drop-in replacement for DeepSearch clients:

- `GET /v1/models` and `GET /v1/models/:id` expose `jina-deepsearch-v1` and `jina-deepsearch-v2`; omitted `model` defaults to `jina-deepsearch-v2`.
- `GET /ping` returns `200` with body `pone`, matching the old probes.
- Streaming `POST /v1/chat/completions` uses the legacy DeepSearch SSE shape: `choices[0].delta.type = "think"` with trace `content`, `delta.query` for searches and `delta.url` for reads, a final `delta.type = "text"` chunk with `visitedURLs`, `readURLs`, `numURLs`, `annotations`, and no `data: [DONE]`.
- Non-stream responses use `choices[0].message.content`, `type: "text"`, `annotations`, `visitedURLs`, `readURLs`, `numURLs`, and snake_case `usage`.
- `GET /` is disabled in compat mode; `GET /health` returns `{ "status": "ok" }` only.
- The current OpenAI modern shape, including `reasoning_content` and `dipsearch` trace events, remains available with `DIPSEARCH_COMPAT=0` or a model that is not `jina-deepsearch-*`.

## Quickstart on a GPU VM

Requires Node 22.19 or newer, `gcloud` access to the project in `deploy/up.sh`, and a Jina API key.

```bash
npm install
deploy/up.sh                      # default qwen4-35b-a3b, one L4 Spot VM
scripts/serve.sh start            # http://127.0.0.1:8091
open http://127.0.0.1:8091/
```

`deploy/up.sh` deploys one model from `deploy/models.json`; it defaults to `qwen4-35b-a3b` and writes `.env` for the local server. To run another model, tear the VM down first or pick it on the first deploy:

```bash
deploy/up.sh muse-glimmer-1.5-30b
deploy/up.sh nanbeige4.3-3b
deploy/down.sh
```

If L4 capacity is exhausted in a zone, set `GCP_ZONE=us-central1-c` or use the G4 fallback:

```bash
GPU=g4 deploy/up.sh qwen4-35b-a3b
```

`.env` is the only runtime configuration: `DIPSEARCH_MODEL`, `DIPSEARCH_BASE_URL`, `DIPSEARCH_BACKEND_KEY`, and the live `DIPSEARCH_CONTEXT_WINDOW` / `DIPSEARCH_SLOTS` filled from `/props` after boot. Point it at any existing llama.cpp, vLLM, or SGLang server to skip GCP. Local runs default to `DIPSEARCH_LOCAL_TOOLS=1` and `DIPSEARCH_COMPAT=0`.

## Models

Choose one. The catalog in `deploy/models.json` carries each model's tuned L4 llama.cpp flags.

| Model | Quant | Vision | Context/slot on L4 | AA v5 | FRAMES-mini-8 | Answered | Median latency | Mean tools |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **Qwen4-35B-A3B** (default) | UD-IQ4_XS + mmproj + MTP | yes | 40,960 | 25 | **6/8 (75%)** | 7/8 | 50.5 s | 5.7 |
| Muse-Glimmer-1.5-30B | UD-Q4_K_XL + dflash2 | no | 115,968 | 34 | 4/8 (50%) | 6/8 | 105.9 s | 12.3 |
| Nanbeige4.3-3B | Q4_K_M + DFlash2 | no | 69,632 | 15 | 2/8 (25%) | 4/8 | 144.0 s | 10.8 |

FRAMES-mini-8 samples 8 questions from `google/frames-benchmark` (seed 20261224, stratified across reasoning types; slice in `measurements/frames-mini.json`). Each run got the same prompt, 4 concurrent slots, a 180 s timeout per question, and was graded with `gemini-4-neon` for semantic equivalence to the gold answer. Timeouts count as incorrect; Answered is completed runs of 8, and latency/tool means use answered runs only. All three benchmark runs used the G4 1/4 RTX PRO 6000 fallback (24 GB Spot), where measured contexts were 23,296 / 97,792 / 66,560 tokens per slot. Raw outputs are in `measurements/frames-mini-results.json`.

Reproduce with one deployed model:

```bash
set -a; source .env; set +a
JINA_API_KEY=jina_... node bench/frames.mjs
```

Earlier slot, VRAM, concurrency, long-context and single-question measurements are in `measurements/results.json`.

## API

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI chat completions, streaming and non-streaming |
| `POST /v1/messages` | Anthropic messages, streaming and non-streaming |
| `GET /v1/models` | the active model, or the two DeepSearch aliases in compat mode |
| `GET /v1/models/:id` | model detail |
| `GET /health` | health probe |
| `GET /ping` | DeepSearch probe returning `pone` |
| `GET /` | local test page, enabled when `DIPSEARCH_DEV_UI=1` |

Auth is the caller's Jina API key: `Authorization: Bearer jina_...` on OpenAI, `x-api-key` on Anthropic, or `X-Jina-API-Key` on either. The key stays in memory and is used for the security decisions calls and the Jina MCP `Authorization` header. `model` may be omitted, `dipsearch`, the active model id, `dipsearch/<id>`, or in compat mode `jina-deepsearch-v1` / `jina-deepsearch-v2`.

Streaming output in modern mode: OpenAI sends trace as `delta.reasoning_content`, answer as `delta.content`, structured trace events in an additive `dipsearch` field, then `data: [DONE]`. Anthropic sends trace as a `thinking` block and the answer as a `text` block. Non-stream responses carry `reasoning_content` or a `thinking` block plus accumulated usage. Usage sums every model turn in the research run. Images are resized by Pi before reaching a vision model; default 1280 px, overridable per request with `X-Dipsearch-Image-Max-Edge` (256 to 2048). Text-only models return HTTP 400 on image input.

The research run is single-shot: prior turns are flattened into `<conversation_history>` and the last user message is the question. Caller-supplied `tools` are ignored. A caller system prompt is appended unless `tools` is non-empty or it exceeds 8000 characters. Limits: 600 s run timeout, one session per request, per-server semaphore equal to `DIPSEARCH_SLOTS`, 120 s queue wait then HTTP 429, 10 MB request cap.

```bash
curl -N http://127.0.0.1:8091/v1/chat/completions \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $JINA_API_KEY" \
  -d '{"model":"qwen4-35b-a3b","stream":true,"messages":[{"role":"user","content":"What is the latest Jina AI news? Cite the URL."}]}'
```

DeepSearch compatibility stream:

```bash
curl -N http://127.0.0.1:8091/v1/chat/completions \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $JINA_API_KEY" \
  -d '{"model":"jina-deepsearch-v2","stream":true,"messages":[{"role":"user","content":"What is the latest stable Node.js version? Give the version and one URL."}]}'
```

## How it works

`src/agent.mjs` creates one in-process Pi session per request with `createAgentSession`. Pi's native MCP extension is loaded with `createMcpExtension`, reading `.pi/mcp.json` (`exposure: "direct"`, `autoEnableCodemode: false`, `primer` hidden, `safety_filter=on`). There is no custom MCP protocol implementation and no RPC child process. A `before_agent_start` extension replaces the complete system prompt per turn, so Pi's `<cwd>` and `<model>` sections never enter the model context. With `DIPSEARCH_LOCAL_TOOLS=1`, Pi's built-in `read`, `bash`, `edit`, and `write` tools stay enabled in a throwaway per-request cwd and `bash` strips `JINA_*` and `DIPSEARCH_*`; with `DIPSEARCH_LOCAL_TOOLS=0`, only MCP tools are active. The Jina key is bound in the MCP config closure and the backend key in `ModelRuntime`.

`src/server.mjs` translates OpenAI, Anthropic, and DeepSearch compatibility requests and events, runs the input and output security guards, enforces the slot semaphore, and applies the deterministic scrubber. `src/prompt.mjs` normalizes messages and loads images. `src/config.mjs` reads the one active backend.

Enabling `bash` on an HTTP API is remote code execution for the caller and for any prompt-injected page fetched through search. Production runs with `DIPSEARCH_LOCAL_TOOLS=0`; `DIPSEARCH_COMPAT=1` does not enable local tools. Do not expose a `DIPSEARCH_LOCAL_TOOLS=1` server publicly.

## Tests

```bash
node --test test/security.test.mjs
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

The security unit tests use a local mock decisions server and cover allow, block, 401/402/403 passthrough, retry, 429, fail-closed 503, batching, concurrency, windowing, and the deterministic scrubber.

## Run without GCP

```bash
cp .env.example .env    # set DIPSEARCH_MODEL, DIPSEARCH_BASE_URL, DIPSEARCH_BACKEND_KEY
npm install
scripts/serve.sh start
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

Docker requires the weights base image first:

```bash
docker build -f deploy/Dockerfile.weights \
  --build-arg DIPSEARCH_MODEL=qwen4-35b-a3b \
  -t qwen4-35b-a3b-weights:b13171-mix-8dc11a8 .
docker build --build-arg WEIGHTS_IMAGE=qwen4-35b-a3b-weights:b13171-mix-8dc11a8 -t dipsearch .
docker run --rm -p 127.0.0.1:8091:8080 --env-file .env dipsearch
```

For JDH, configure one provider model in `~/.pi/agent/models.json` pointing at `http://127.0.0.1:8091/v1` with the Jina key as `apiKey` and the active model's `contextWindow`.
