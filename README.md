<h1 align="center"><img src="assets/logo.svg" width="72" alt=""><br>dipsearch</h1>

This is [node-DeepResearch](https://github.com/jina-ai/node-DeepResearch) (February 2025) rewritten on the December 2026 stack: 910 lines instead of 8,982. Turns out Pi + Jina MCP is all you need.

<p align="center"><img src="assets/architecture.svg" alt="Two parts. Remote: Jina MCP, with security_check and the search and read tools. Local: dipsearch, one container on one L4 GPU, where a question passes the input guard, the Pi research loop backed by llama-server, the output guard and the scrubber."></p>

## Run

You need Node 22.9 or later, a [Jina API key](https://jina.ai/api-dashboard/key-manager/) and a model server. `deploy/up.sh` creates one on a GCP Spot VM with an L4; to use your own llama.cpp, vLLM or SGLang server, copy `.env.example` to `.env` and fill it in instead.

```bash
npm install
deploy/up.sh             # creates the VM and writes .env; deploy/down.sh deletes it
scripts/serve.sh start   # http://127.0.0.1:8091

curl -N http://127.0.0.1:8091/v1/chat/completions \
  -H "Authorization: Bearer $JINA_API_KEY" \
  -d '{"stream": true, "messages": [{"role": "user", "content": "Latest Jina AI news?"}]}'
```

`.env.example` lists every setting with its default.

## API

| Endpoint | |
|---|---|
| `POST /v1/chat/completions` | OpenAI format. The trace is in `reasoning_content`, the answer in `content`. |
| `POST /v1/messages` | Anthropic format. The trace is a `thinking` block, the answer a `text` block. |
| `GET /v1/models`, `GET /v1/models/:id` | The model being served |
| `GET /health`, `GET /ping` | Health probes |

- **Key:** send your Jina key as `Authorization: Bearer`, `x-api-key` or `X-Jina-API-Key`. It is used only for Jina MCP calls and never stored.
- **Streaming:** the trace streams live. The answer arrives in one piece, because it has to pass the output guard first. An SSE comment every 15 s keeps quiet streams open.
- **Extras:** a `dipsearch` field carries tool events and run stats: turns, tool calls, tokens and time. Anthropic streams leave it out.
- **Ignored:** `model` (each server runs one), your own `tools`, sampling parameters and old DeepSearch fields.
- **Queue:** four requests run at once and the rest wait their turn, first come, first served. After 15 minutes in line, a request gets a 429.
- **Limits:** 10 MB per request and 510 s per run, not counting the wait.

## Safety

- **Input guard:** Jina's `security_check` looks for prompt injection before the request takes a slot. A hit is refused; a bad key or an empty balance returns 401, 402 or 403.
- **Output guard:** `security_check` looks for leaked secrets in the answer. A hit replaces the answer with a refusal and drops the trace from non-streaming responses.
- **If the check itself is down,** the request goes through and is logged as `degraded`.
- **Scrubber:** plain code, always on. It redacts keys, tokens, system prompt text, container paths and internal host and component names from the trace and the answer.
- **Tools:** the agent can only search and read the web. Image and PDF tools appear when the request has an image. `DIPSEARCH_LOCAL_TOOLS=1` adds a shell and file access, so use it only on your own machine.

Every completion that gets as far as the input guard logs one JSON line, `"log": "dipsearch.request"`.

## Models

Each recipe in `deploy/models.json` is tuned for one L4 (24 GB) with four slots. Pick one with `deploy/up.sh <id>`.

Context is per slot on the VM. llama.cpp fits it to the free GPU memory, so it can differ elsewhere: production on Cloud Run gets 12,288. `deploy/up.sh` and the container pick up the real value; with your own server, set `DIPSEARCH_CONTEXT_WINDOW`.

| `<id>` | Quant and drafter | Images | Context per slot | [AA](https://artificialanalysis.ai/) v5 | FRAMES, 8 questions | FRAMES, 24 questions x 2 |
|---|---|---|---:|---:|---:|---:|
| **`qwen4-35b-a3b`** (default) | UD-IQ4_XS, MTP | yes | 40,960 | 25 | **6/8** | **39/48** |
| `qwen4-35b-a3b-dflash2` | UD-IQ4_XS, DFlash2 | yes | 40,960 | 25 | | [38/48](bench/eval-dflash2/REPORT.md) |
| `qwen4-35b-a3b-pi070` | UD-IQ4_XS + Pi LoRA, MTP | yes | 40,960 | 25 | | [36/48](bench/eval-pi070/REPORT.md) |
| `muse-glimmer-1.5-30b` | UD-Q4_K_XL, DFlash2 | no | 115,968 | 34 | 4/8 | |
| `nanbeige4.3-3b` | Q4_K_M, DFlash2 | no | 69,632 | 15 | 2/8 | |

Neither variant beat the default. Pi070 had a 29% lower median latency but got 3 fewer answers right and timed out 7 times instead of 4. DFlash2 decoded at about the same speed as MTP. Each variant ran against its own baseline, and both baselines scored 39/48. With samples this small, a gap of a few answers is not conclusive. A five-harness Qwen4 SuperAdapter was also tested on the same 48-question setup and removed: it tied the default at 32/48 while using 19.6% more prompt tokens, 26% more tool calls, and a 20.2% higher median latency ([report](bench/eval-superadapter/REPORT.md)).

```bash
JINA_API_KEY=... npm run bench -- \
  --subset bench/frames-24.json --out runtime/frames-24.json
```

Answers are graded by a second model through the `pi` CLI. For long runs, create the VM with `DIPSEARCH_PROVISIONING=STANDARD` so it can't be preempted.

## Deploy

Production is the Cloud Run service `node-deep-research`: one container per L4 running both llama-server and dipsearch, with 1 to 3 instances. Each one runs 4 requests and queues 8 more. **A push to `main` that can change the image is tested, built and deployed** by [cd.yml](.github/workflows/cd.yml). By hand:

```bash
deploy/cloudrun.sh weights   # once: llama.cpp and the model, 33 GB
deploy/cloudrun.sh release   # build the app on top, then deploy
```

By hand, also set `DIPSEARCH_SERVICE_ACCOUNT` to the account in `cd.yml`. The project, region and image names are variables at the top of the script. It needs a recent gcloud; CI uses 595.

To run the same container on your own NVIDIA GPU:

```bash
docker build -f deploy/Dockerfile.weights --build-arg DIPSEARCH_MODEL=qwen4-35b-a3b -t dipsearch-weights .
docker build --build-arg WEIGHTS_IMAGE=dipsearch-weights -t dipsearch .
docker run --rm --gpus all -p 127.0.0.1:8091:8080 dipsearch
```

## Test

```bash
npm test                               # offline, against a mock model and a mock MCP server
JINA_API_KEY=... npm run test:sdk      # official OpenAI and Anthropic SDKs against a running server
```

[Apache 2.0](LICENSE). Line counts are `wc -l` over `src`, tests excluded.
