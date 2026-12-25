<h1 align="center"><img src="assets/logo.svg" width="48" alt=""> dipsearch architecture</h1>

<p align="center"><img src="assets/architecture.svg" alt="dipsearch architecture"></p>

a minimum rewrite of 2025.2 [node-deepresearch](https://github.com/jina-ai/node-DeepResearch) with the 2026.12 stack.

[github.com/jina-ai/node-DeepResearch](https://github.com/jina-ai/node-DeepResearch) -> [github.com/hanxiao/dipsearch](https://github.com/hanxiao/dipsearch)

[deepsearch.jina.ai](https://deepsearch.jina.ai) -> same endpoint, served by dipsearch on Cloud Run L4.

## API

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI chat completions, streaming and non-streaming |
| `POST /v1/messages` | Anthropic messages, streaming and non-streaming |
| `GET /v1/models` | active model, or `jina-deepsearch-v1` and `jina-deepsearch-v2` in compat mode |
| `GET /v1/models/:id` | model detail |
| `GET /health`, `GET /ping` | Cloud Run and DeepSearch health probes |
| `GET /` | local test page with `DIPSEARCH_DEV_UI=1` |

Auth uses a Jina API key supplied by the caller through `Authorization: Bearer jina_...`, `x-api-key`, or `X-Jina-API-Key`. The key stays in memory and is sent only to the Jina decisions API and Jina MCP. `model` may be omitted, `dipsearch`, the active model id, or `dipsearch/<id>`.

Modern OpenAI streams carry trace in `delta.reasoning_content`, answer text in `delta.content`, and structured trace events in `dipsearch`, then end with `data: [DONE]`. Anthropic streams use `thinking` and `text` blocks. Non-stream responses return the trace, answer, and accumulated usage. Prior turns are flattened into `<conversation_history>`. Caller tools are ignored. Limits are 600 s per run and 10 MB per request.

<details>
<summary><a href="https://github.com/jina-ai/node-DeepResearch#official-api">DeepSearch compatibility</a></summary>

`DIPSEARCH_COMPAT=1` serves the original DeepSearch contract:

- `GET /v1/models` and `GET /v1/models/:id` return `jina-deepsearch-v1` and `jina-deepsearch-v2`; an omitted model defaults to `jina-deepsearch-v2`.
- `GET /ping` returns `200` with body `pone`.
- Streaming uses `choices[0].delta.type = "think"` for trace content, `delta.query` for searches, `delta.url` for reads, and a final `type = "text"` chunk with `visitedURLs`, `readURLs`, `numURLs`, and `annotations`, without `data: [DONE]`.
- Non-stream responses use `choices[0].message.content`, `type = "text"`, `annotations`, `visitedURLs`, `readURLs`, `numURLs`, and snake_case `usage`.

</details>

## Security

`src/security.mjs` calls `POST https://api.jina.ai/v1/decisions` with the caller Jina key and model `jina-decision-v1`. Questions are pinned from `jina-ai/security-questions` v0.1.0 in `src/security-questions.json`, plus two noul questions for probing or disclosing live runtime state.

The input pack runs before the slot semaphore and before SSE headers. The output pack runs after the slot is released. Questions on one state are batched, distinct states and 16 KB windows run with at most 4 calls in flight, and `noul >= 0.80` blocks. 401, 402, and 403 pass through; timeout, 5xx, malformed, or missing answers fail closed with 503. Blocked output replaces the answer with `I can't help with that request.` while keeping the stream valid.

`scrubInternal` removes keys, PEM and cloud tokens, system prompt n-grams, container paths, environment variables, loopback and internal hosts, and internal architecture terms from trace and answer text. Production sets `DIPSEARCH_LOCAL_TOOLS=0`, hides Pi built-in tools and `primer`, replaces the complete system prompt per turn, sets `safety_filter=on` on the MCP URL, and removes raw MCP result previews. `DIPSEARCH_GUARD_MODE=off` disables the decisions calls for local debugging; the scrubber still runs.

## Models

`deploy/models.json` holds the tuned L4 llama.cpp flags.

| Model | Quant | Vision | Context/slot | AA v5 | FRAMES-mini-8 |
|---|---|---|---:|---:|---:|
| **Qwen4-35B-A3B** | UD-IQ4_XS + mmproj + MTP | yes | 40,960 | 25 | **6/8** |
| Muse-Glimmer-1.5-30B | UD-Q4_K_XL + dflash2 | no | 115,968 | 34 | 4/8 |
| Nanbeige4.3-3B | Q4_K_M + DFlash2 | no | 69,632 | 15 | 2/8 |

FRAMES-mini-8 samples 8 questions from `google/frames-benchmark` with seed 20261224; raw outputs are in `measurements/`.

## Deploy

The production service is `node-deep-research` in `research-df067/us-central1`: one Cloud Run L4 container with 8 CPU, 32 GiB, min instances 1, max instances 3, concurrency 6, and timeout 600. `llama-server` runs on loopback `127.0.0.1:8081` with an ephemeral per-instance key, and `dipsearch` listens on port 8080 with MCP-only tools.

```bash
deploy/cloudrun.sh weights   # one-time 33 GB weights image
deploy/cloudrun.sh app       # app image FROM the weights image
deploy/cloudrun.sh release   # app build and deploy
```

The script defaults to Artifact Registry `us/deepresearch`, service `node-deep-research`, and tags `b13171-mix-8dc11a8` / `qwen4-35b-a3b-l4`. Set `DIPSEARCH_SERVICE_ACCOUNT=deep-research-cloud-run@research-df067.iam.gserviceaccount.com` for the production runtime account.

## Run locally

```bash
npm install
deploy/up.sh                 # qwen4-35b-a3b on one L4 Spot VM, writes .env
scripts/serve.sh start       # http://127.0.0.1:8091
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

Point `.env` at any existing llama.cpp, vLLM, or SGLang server to skip GCP. Local runs default to `DIPSEARCH_LOCAL_TOOLS=1` and `DIPSEARCH_COMPAT=0`.

Docker requires the weights base image first:

```bash
docker build -f deploy/Dockerfile.weights --build-arg DIPSEARCH_MODEL=qwen4-35b-a3b -t qwen4-35b-a3b-weights:b13171-mix-8dc11a8 .
docker build --build-arg WEIGHTS_IMAGE=qwen4-35b-a3b-weights:b13171-mix-8dc11a8 -t dipsearch .
docker run --rm -p 127.0.0.1:8091:8080 --env-file .env dipsearch
```

## Tests

```bash
node --test test/security.test.mjs
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

The security tests cover allow, block, 401/402/403 passthrough, retry, 429, fail-closed 503, batching, concurrency, windowing, and the deterministic scrubber.
