<p align="center">
  <img src="assets/logo.svg" width="128" alt="dipsearch">
</p>

# dipsearch

Deep research as an OpenAI- and Anthropic-compatible streaming API. One Node process runs Pi 1.11.0 through its SDK with Pi's native Jina MCP tools and built-in local file tools, backed by one open-weight model on one GCP GPU. There is no research loop, planner, evaluator, or prompt stack in this repo.

## Quickstart

Requires Node 22.19 or newer, `gcloud` access to the project in `deploy/up.sh`, and a Jina API key.

```bash
npm install
deploy/up.sh                      # default qwen4-35b-a3b, one L4 Spot VM (~$0.511/h)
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

`.env` is the only runtime configuration: `DIPSEARCH_MODEL`, `DIPSEARCH_BASE_URL`, `DIPSEARCH_BACKEND_KEY`, and the live `DIPSEARCH_CONTEXT_WINDOW` / `DIPSEARCH_SLOTS` filled from `/props` after boot. Point it at any existing llama.cpp, vLLM, or SGLang server to skip GCP.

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
| `GET /v1/models` | the active model with context, slots, vision, AA v5 |
| `GET /health` | server, semaphore and active model state |
| `GET /` | single-model test page |

Auth is the caller's Jina API key: `Authorization: Bearer jina_...` on OpenAI, `x-api-key` on Anthropic, or `X-Jina-API-Key` on either. The key stays in memory and is passed only as the Jina MCP `Authorization` header. `model` may be omitted, `dipsearch`, the active model id, or `dipsearch/<id>`.

Streaming output: OpenAI sends trace as `delta.reasoning_content`, answer as `delta.content`, structured trace events in an additive `dipsearch` field, then `data: [DONE]`. Anthropic sends trace as a `thinking` block and the answer as a `text` block. Non-stream responses carry `reasoning_content` or a `thinking` block plus accumulated usage. Usage sums every model turn in the research run. Images are resized by Pi before reaching a vision model; default 1280 px, overridable per request with `X-Dipsearch-Image-Max-Edge` (256 to 2048). Text-only models return HTTP 400 on image input.

The research run is single-shot: prior turns are flattened into `<conversation_history>` and the last user message is the question. Caller-supplied `tools` are ignored. A caller system prompt is appended unless `tools` is non-empty or it exceeds 8000 characters. Limits: 600 s run timeout, one session per request, per-server semaphore equal to `DIPSEARCH_SLOTS`, 60 s queue wait then HTTP 429, 10 MB request cap.

```bash
curl -N http://127.0.0.1:8091/v1/chat/completions \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $JINA_API_KEY" \
  -d '{"model":"qwen4-35b-a3b","stream":true,"messages":[{"role":"user","content":"What is the latest Jina AI news? Cite the URL."}]}'
```

## How it works

`src/agent.mjs` creates one in-process Pi session per request with `createAgentSession`. Pi's native MCP extension is loaded with `createMcpExtension`, reading `.pi/mcp.json` (`exposure: "direct"`, `autoEnableCodemode: false`). There is no custom MCP protocol implementation and no RPC child process. Pi's built-in `read`, `bash`, `edit`, and `write` tools stay enabled in a throwaway per-request cwd; `codemode` and `tool_search` are not loaded. Text MCP results over 20 KB are middle-truncated by Pi and saved to a temp file, which the prompt tells the model to open with `read` or `bash`. The Jina key is bound in the MCP config closure, the backend key in `ModelRuntime`, and `bash` runs with `JINA_*` and `DIPSEARCH_*` stripped from its environment.

`src/server.mjs` only translates OpenAI and Anthropic requests/events and enforces the slot semaphore. `src/prompt.mjs` normalizes messages and loads images. `src/config.mjs` reads the one active backend.

Enabling `bash` on an HTTP API is remote code execution for the caller and for any prompt-injected page fetched through search. The default server binds `127.0.0.1:8091` and expects a trusted caller. Do not expose it publicly without per-request process/VM isolation and a model proxy that keeps backend credentials out of the process.

## Run without GCP

```bash
cp .env.example .env    # set DIPSEARCH_MODEL, DIPSEARCH_BASE_URL, DIPSEARCH_BACKEND_KEY
npm install
scripts/serve.sh start
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

Docker:

```bash
docker build -t dipsearch .
docker run --rm -p 127.0.0.1:8091:8091 --env-file .env dipsearch
```

For JDH, configure one provider model in `~/.pi/agent/models.json` pointing at `http://127.0.0.1:8091/v1` with the Jina key as `apiKey` and the active model's `contextWindow`.
