# dipsearch

Minimal deep research as an OpenAI/Anthropic-compatible API: one Node server spawns `pi` with only the Jina MCP tools, backed by three open-weight models served by llama.cpp on GCP L4 Spot VMs.

No research loop, planner, evaluator, or prompt stack lives in this repo. Pi runs the loop; Jina MCP provides search and reading; the server only translates the request and the event stream.

## What is here

```
src/            Node 22 ESM server, pi RPC runner, OpenAI + Anthropic adapters (no build step)
web/index.html  three-column compare-test page served at /
prompts/        one 13-line research instruction
deploy/         GCP VM provisioning, tuned llama.cpp configs, lifecycle and tuning scripts
measurements/   measured slots, context, VRAM, tok/s and end-to-end research runs
test/           official openai and @anthropic-ai/sdk checks
Dockerfile      server image (server itself runs locally on 127.0.0.1:8091)
```

## API

| Endpoint | Purpose |
|---|---|
| `POST /v1/chat/completions` | OpenAI chat completions, streaming and non-streaming |
| `POST /v1/messages` | Anthropic messages, streaming and non-streaming |
| `GET /v1/models` | the three variants with slots, context window, vision, AA score |
| `GET /health` | server and per-variant semaphore state |
| `GET /` | compare-test page |

Auth is the caller's Jina API key: `Authorization: Bearer jina_...` on the OpenAI route, `x-api-key` on the Anthropic route, or `X-Jina-API-Key` on either. The key is passed only through the child process environment and is redacted from errors.

Models:

- `muse-glimmer-1.5-30b` (text)
- `qwen4-35b-a3b` (text, image)
- `nanbeige4.3-3b` (text)

Images go through Pi's resize profile before reaching the model. Default 1280 px edge; per-request `X-Dipsearch-Image-Max-Edge` accepts 256 to 2048 (the compare page sends 512/1024/1280/2048). A text-only variant returns HTTP 400 on image input.

Streaming output:

- OpenAI: trace streams as `delta.reasoning_content`; final answer streams as `delta.content`; structured trace events ride in an additive `dipsearch` field; `data: [DONE]`.
- Anthropic: trace streams as a `thinking` content block with `thinking_delta`; final answer streams as a `text` block; standard `message_start` to `message_stop` event order.
- Non-stream responses carry `reasoning_content` / a `thinking` block plus the answer and accumulated usage.
- Usage is summed over every model turn in the research run. Cached prompt tokens are included in OpenAI `prompt_tokens` and reported in Anthropic cache fields.

The research run is single-shot: prior turns are flattened into a `<conversation_history>` block and the last user message is the question. Caller-supplied `tools` are ignored. A caller system prompt is appended unless `tools` is non-empty or the prompt exceeds 8000 characters (this keeps outer harness prompts from colliding with the research instruction).

Limits: one pi RPC child per request, 600 s run timeout, per-variant semaphore equal to the measured slot count, 60 s queue wait then HTTP 429, 10 MB request cap.

## Run

Requires Node 22, the `pi` CLI 1.5.2, `gcloud` access to the project in `deploy/up.sh`, and a Jina API key.

```bash
npm install
deploy/up.sh              # creates 3 L4 Spot VMs, writes .env and config/backends.json
scripts/serve.sh start    # listens on http://127.0.0.1:8091
open http://127.0.0.1:8091/
```

Teardown:

```bash
scripts/serve.sh stop
deploy/down.sh            # deletes the three VMs and the firewall rule
```

The server can also run in Docker:

```bash
docker build -t dipsearch . && docker run --rm -p 127.0.0.1:8091:8091 \
  -e DIPSEARCH_CONFIG=/app/config/backends.json -v "$PWD/config:/app/config:ro" dipsearch
```

## Deployed variants

All three run on one NVIDIA L4 24 GB (`g2-standard-8`, 32 GB RAM) in `us-central1-b`, Spot, 0.511 USD/h each, with the same llama.cpp build (`b13171-mix-8dc11a8`), the same flags (`--parallel 4 --fit-target 768 --jinja`), and only the model changed. Each uses 23.3 to 23.4 GB of 24.57 GB VRAM, leaving 1.1 to 1.3 GB headroom.

| Variant | Quant | AA v5 | Vision | Slots | Context/slot | VRAM used | End-to-end research | Tool calls |
|---|---|---:|---|---:|---:|---:|---:|---:|
| Muse-Glimmer-1.5-30B | UD-Q4_K_XL + dflash2 | 34 | no | 4 | 115,968 | 23,354 MiB | 40.6 s | 5 |
| Qwen4-35B-A3B | UD-IQ4_XS + mmproj + MTP | 25 | yes | 4 | 40,960 | 23,434 MiB | 7.6 s | 3 |
| Nanbeige4.3-3B | Q4_K_M + DFlash2 | 15 | no | 4 | 69,632 | 23,294 MiB | 47.6 s | 7 |

Measured on the question "What is the title of the most recent Jina AI blog post, and what does it announce? Cite the exact URL." All three called Jina MCP tools and returned the correct post and URL. Raw numbers in `measurements/results.json`.

Slot and context were swept by `deploy/tune.sh` (`--parallel` 4 vs 8). Slots and per-slot context trade against the fixed KV budget; 4 slots keeps 116k context for Muse, 41k for Qwen4 and 70k for Nanbeige while filling VRAM. Verified: 4/4 concurrent stress requests per model; 5 simultaneous API requests on Qwen4 all succeed with the fifth waiting 5.6 s; Qwen4 recalls a needle at 37,096 prompt tokens (90.6% of its window) in 16.2 s; Qwen4 describes a resized test image in 1.6 s.

The VMs use Spot with `--instance-termination-action=DELETE`. During this build a zone-wide Spot reclaim in `us-central1-a` deleted all three within 20 minutes; they were redeployed in `us-central1-b` with `GCP_ZONE=us-central1-b deploy/up.sh`. Any Spot preemption deletes the VM and its disk, so rerun `deploy/up.sh` and `scripts/serve.sh restart`.

## Reproduce deployment

`deploy/models.json` is the single source for model files, serve arguments and defaults. `deploy/up.sh` creates or reuses the three VMs, installs the pinned llama.cpp release, downloads weights from Hugging Face, converts Nanbeige's DFlash2 draft in a Python venv, installs `llama-server.service`, restricts port 8080 to the deployer's current public IP, requires a bearer key on llama.cpp, waits for `/health`, and writes `config/backends.json`. `deploy/status.sh` prints VM state, `/health` and `/props`. `deploy/tune.sh <variant>` sweeps candidates, denies configurations that fail concurrent stress, and writes the winner to `/opt/dipsearch/serve.args`.

`GPU=g4 deploy/up.sh` selects `g4-standard-12` (RTX PRO 6000 1/4) and the GRID vGPU bootstrap instead of L4.

## Clients

OpenAI SDK:

```js
const res = await fetch('http://127.0.0.1:8091/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${JINA_KEY}` },
  body: JSON.stringify({ model: 'qwen4-35b-a3b', stream: true, messages: [{ role: 'user', content: '...' }] }),
});
```

Official SDK checks:

```bash
JINA_API_KEY=jina_... node test/sdk-openai.mjs
JINA_API_KEY=jina_... node test/sdk-anthropic.mjs
```

JDH: add a `dipsearch` provider in `~/.pi/agent/models.json` with `baseUrl: "http://127.0.0.1:8091/v1"`, `api: "openai-completions"`, the Jina key as `apiKey`, and the three model entries with their measured `contextWindow`. JDH's picker then lists `dipsearch/muse-glimmer-1.5-30b`, `dipsearch/qwen4-35b-a3b`, `dipsearch/nanbeige4.3-3b`; the provider is already configured on this machine and one Qwen4 run through JDH returned the researched answer.

## Notes

- `config/backends.json` and `.env` contain the backend bearer key and VM IPs; both are gitignored.
- The server hides Jina MCP's `decide` and `security_check` tools, and hides image-returning tools from text-only variants.
- Prompt-injection filtering at the API edge is not implemented here; Jina MCP's safety filter can be enabled by setting `JINA_MCP_URL=https://mcp.jina.ai/v1?safety_filter=on`.
