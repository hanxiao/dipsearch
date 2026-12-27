<h1 align="center"><img src="assets/logo.svg" width="48" alt=""><br>dipsearch</h1>

a minimum rewrite of 2025.2 [node-deepresearch](https://github.com/jina-ai/node-DeepResearch) with the 2026.12 stack, reducing from 8,772 to 1,157 LOC. turns out Pi + Jina MCP is all you need.
<p align="center"><img src="assets/architecture.svg" alt="dipsearch architecture"></p>

## Run locally

```bash
npm install
deploy/up.sh                 # qwen4-35b-a3b on one L4 Spot VM, writes .env
scripts/serve.sh start       # http://127.0.0.1:8091
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

Point `.env` at any existing llama.cpp, vLLM, or SGLang server to skip GCP. Local runs default to `DIPSEARCH_LOCAL_TOOLS=1`.

Docker requires the weights base image first:

```bash
docker build -f deploy/Dockerfile.weights --build-arg DIPSEARCH_MODEL=qwen4-35b-a3b -t qwen4-35b-a3b-weights:b13171-mix-8dc11a8 .
docker build --build-arg WEIGHTS_IMAGE=qwen4-35b-a3b-weights:b13171-mix-8dc11a8 -t dipsearch .
docker run --rm -p 127.0.0.1:8091:8080 --env-file .env dipsearch
```

## API

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI chat completions, streaming and non-streaming |
| `POST /v1/messages` | Anthropic messages, streaming and non-streaming |
| `GET /v1/models` | active model |
| `GET /v1/models/:id` | model detail |
| `GET /health`, `GET /ping` | Cloud Run and DeepSearch health probes |

Auth uses a [Jina API key](https://jina.ai/api-dashboard/key-manager/) supplied by the caller through `Authorization: Bearer jina_...`, `x-api-key`, or `X-Jina-API-Key`. The key stays in memory and is sent only to Jina MCP. `model` may be omitted, `dipsearch`, the active model id, or `dipsearch/<id>`.

OpenAI streams carry trace in `delta.reasoning_content`, answer text in `delta.content`, and structured trace events in `dipsearch`, then end with `data: [DONE]`. Anthropic streams use `thinking` and `text` blocks. Non-stream responses return the trace, answer, and accumulated usage. Prior turns are flattened into `<conversation_history>`. Caller tools are ignored. Limits are 600 s per run and 10 MB per request.

Legacy DeepSearch request fields and model aliases are accepted without error and ignored; responses use the OpenAI and Anthropic shapes above.

## Security

Input and output guards call the Jina MCP `security_check` tool with the caller Jina key: `direct-injection` before the agent and `secret-exfiltration` after the answer. The same MCP server handles guardrails and research tools; `deep_research` is hidden in `toolExposure` and excluded from the MCP URL (`exclude_tools=deep_research`), enforced in `mcpConfigFor` even when `JINA_MCP_URL` is overridden, so dipsearch never nests a deep research request inside its own research loop. `security_check` is never added to the URL exclusion list, so the guard can keep calling it directly. `src/security.mjs` checks 16 KB windows with at most 4 calls in flight, retries one reconnect after a transport error, timeout, 429, or 5xx, and blocks on any `trigger` label. The input guard rejects 401, 402, and 403 and lets the run proceed on any other decision-model failure; the output guard replaces the answer with `I can't help with that request.` only on a `trigger` label and otherwise keeps it, still passing through `scrubInternal`. The input guard runs before the slot semaphore and SSE headers; the output guard runs after the slot is released.

`scrubInternal` removes keys, PEM and cloud tokens, system prompt n-grams, container paths, environment variables, internal hosts, and internal architecture terms from trace and answer text. Production sets `DIPSEARCH_LOCAL_TOOLS=0`, hides Pi built-in tools and the non-research MCP tools (`decide`, `security_check`, `primer`, `deep_research`, `sort_by_relevance`, `deduplicate_strings`, `guess_datetime_url`), exposes the image and PDF tools only when the caller attaches an image, replaces the complete system prompt per turn, and removes raw MCP result previews. Each request emits one JSON line with `log: dipsearch.request`. `DIPSEARCH_GUARD_MODE=off` disables the MCP guard calls for local debugging; the scrubber still runs.

## Models

`deploy/models.json` holds the tuned L4 llama.cpp flags.

| Model | Quant | Vision | Context/slot | AA v5 | FRAMES-mini-8 |
|---|---|---|---:|---:|---:|
| **Qwen4-35B-A3B** | UD-IQ4_XS + mmproj + MTP | yes | 40,960 | 25 | **6/8** |
| Qwen4-35B-A3B Pi070 | UD-IQ4_XS + Pi070 adapter (`--lora`) + mmproj + MTP | yes | 40,960 | 25 | [see report](bench/eval-pi070/REPORT.md) |
| Qwen4-35B-A3B DFlash2 | UD-IQ4_XS + DFlash2 Q4_K_M + mmproj | yes | 40,960 | 25 | [see report](bench/eval-dflash2/REPORT.md) |
| Muse-Glimmer-1.5-30B | UD-Q4_K_XL + dflash2 | no | 115,968 | 34 | 4/8 |
| Nanbeige4.3-3B | Q4_K_M + DFlash2 | no | 69,632 | 15 | 2/8 |

FRAMES-mini-8 samples 8 questions from `google/frames-benchmark` with seed 20261224; benchmark scripts, subsets, and raw outputs live in `bench/`. `qwen4-35b-a3b-pi070` is an optional L4 variant, not the default: on a paired 24-question L4 run it was 29% faster at the median with 31% fewer completion tokens but scored 36/48 vs 39/48 and timed out 7 vs 4 times against `qwen4-35b-a3b`. `qwen4-35b-a3b-dflash2` is also optional: on the same paired run it decoded at 37.46 vs 38.20 tok/s, scored 38/48 vs 39/48, and timed out 6 vs 6 times. Set `DIPSEARCH_PROVISIONING=STANDARD` on `deploy/up.sh` to avoid Spot preemption for long runs.

## Deploy

The production service is `node-deep-research` in `research-df067/us-central1`: one Cloud Run L4 container with 8 CPU, 32 GiB, min instances 1, max instances 3, concurrency 4, and timeout 600. `llama-server` runs inside the container with an ephemeral per-instance key, and `dipsearch` listens on port 8080 with MCP-only tools.

Every push to `main` that touches code (anything but Markdown, `assets/`, `.gitignore` or `.env.example`) runs `.github/workflows/cd.yml`, which runs the unit tests, builds the app image tagged `sha-<commit>` and deploys it to `node-deep-research` as the latest revision. Manual deploy keeps the same script:

```bash
deploy/cloudrun.sh weights   # one-time 33 GB weights image
deploy/cloudrun.sh app       # app image FROM the weights image
deploy/cloudrun.sh release   # app build and deploy
```

The script defaults to Artifact Registry `us/deepresearch`, service `node-deep-research`, and tags `b13171-mix-8dc11a8` / `qwen4-35b-a3b-l4`. Set `DIPSEARCH_SERVICE_ACCOUNT=deep-research-cloud-run@research-df067.iam.gserviceaccount.com` for the production runtime account.

## Tests

```bash
node --test test/security.test.mjs
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

The security tests cover MCP guard reuse, allow, trigger block, 401/402/403/429/503 mapping, timeout, windowing, malformed responses, and the deterministic scrubber.

## License

Apache License 2.0. See [LICENSE](LICENSE).
