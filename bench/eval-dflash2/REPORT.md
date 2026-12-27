# Qwen4-35B-A3B DFlash2 drafter on dipsearch L4

**Decision: keep `qwen4-35b-a3b` on its built-in MTP drafter.** Swapping in `gufo-org/Qwen4-35B-A3B-DFlash2-GGUF` (`Q4_K_M`) worked cleanly on the pinned `unslothai/llama.cpp` build and saved about 0.8 GB of VRAM, but on one L4 with 4 slots at 40,960 context it did not decode faster than MTP: pooled live decode throughput was 37.46 vs 38.20 tok/s (-1.9%), median latency was 43.2 vs 39.6 s (+9.0%), and judged correctness was 38/48 vs 39/48. `qwen4-35b-a3b-dflash2` stays in `deploy/models.json` as an optional variant.

## Deployment and verification

| Item | Value |
|---|---|
| Base | `unsloth/Qwen4-35B-A3B-GGUF` `UD-IQ4_XS` shards + `mmproj-F16.gguf` |
| Drafter | `gufo-org/Qwen4-35B-A3B-DFlash2-GGUF` `Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf`, revision `66d7eb473e4a26ce6331e7cf78a2551b439e341a` |
| Drafter SHA-256 | `a03cca1d7211e663fd032689fe8c128c7d7e8cb47f19632747875fa75cee0cac` (verified on VM) |
| Runtime | `unslothai/llama.cpp` `b13171-mix-8dc11a8` (build_info `b13171-d77cbe872`), unchanged from default; its release includes the Qwen4 DFlash2 mixed-attention tap pin (`unslothai/llama.cpp#544`) |
| VM | GCP `g2-standard-8` (1x L4 24 GB), `us-central1-c`, on-demand (`STANDARD`); `us-east1-c`, `us-east1-b`, `us-east4-a`, `us-central1-a` returned L4 stockout |
| Geometry | both arms: `total_slots=4`, `n_ctx=40960` per slot, vision yes, K/V cache `q4_0`, 512 ubatch |
| VRAM | DFlash2 22,430 MiB idle / 22,846 MiB peak; MTP 23,434 MiB idle / 23,682 MiB peak (of 24,570 MiB) |
| Drafter flags | `-md .../Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf --spec-type draft-dflash2 --spec-draft-n-max 3 -c 163840` |

The paired run used repo commit `acff5d7` (then `origin/main`); the later default `--no-reasoning-preserve` flag from `a7c4c62` is mirrored in the optional variant. All other flags match `qwen4-35b-a3b`. `-c 163840` pins 4 x 40,960 for DFlash2: without it, `--fit-target 768` chose 64,000 context per slot at 23,340 MiB, which is a different geometry from MTP's 40,960 and was not used in the paired comparison. The startup log confirmed `block_size=8`, `n_extract=5`, `DFlash target features via device buffer`. `--spec-draft-n-max 7` is the drafter's trained width (anchor + 7 proposals); a direct sweep below selected `n-max 3` as the best L4 setting for the paired eval.

Functional checks on DFlash2:
- Vision with `mmproj-F16.gguf` answered `The image contains a red circle and the word "DIPSEARCH".`
- `test/sdk-openai.mjs` and `test/sdk-anthropic.mjs` exited 0 with `DIPSEARCH_LOCAL_TOOLS=0` and `DIPSEARCH_GUARD_MODE=enforce`.
- No CUDA OOM or restart across 4 concurrent slots and 48 agent attempts; peak 22,846 MiB.

## Controlled greedy test

10 fixed prompts (8 rows of `bench/frames-24.json` plus a Python merge-sort prompt and a JSON extraction prompt), `temperature: 0`, `top_k: 1`, `seed: 42`, `cache_prompt: false`, thinking on by default, `max_tokens: 512`, fresh `llama-server` start per run. Decode tok/s is the weighted aggregate from `timings.predicted_per_second`; 4-slot rows are per-request decode speed with 4 concurrent requests, not summed across slots.

| Run | c=1 decode tok/s | c=1 draft acceptance | c=4 decode tok/s | c=4 draft acceptance |
|---|---:|---:|---:|---:|
| MTP run 1 / run 2 | 117.67 / 116.80 | 68.3% | 61.15 | 65.6% |
| DFlash2 n-max 7 run 1 / run 2 | 114.99 / 114.93 | 32.4% | 54.12 | 30.2% |
| DFlash2 n-max 3 run 1 / run 2 | 117.74 / 117.69 | 56.5% | 64.25 / 61.21 | 55.8% / 53.4% |
| DFlash2 n-max 4 | 119.61 | 47.0% | 60.48 | 46.5% |
| DFlash2 n-max 5 | 117.96 | 41.0% | 61.79 | 41.5% |
| DFlash2 n-max 6 | 117.39 | 36.5% | 54.95 | 35.7% |
| No drafter | 74.44 | n/a | n/a | n/a |

MTP's acceptance rate is 68% with 2 draft tokens; DFlash2 at its trained width 7 accepts 32% of drafted tokens. DFlash2 is much faster on short code/JSON answers (up to 2x for those two prompts) but slower on the long thinking prompts, so the prompt-weighted result is parity or slightly worse. Trimming to n-max 3 gives parity at c=1 (+0.4%) and a noisy +2.6% mean at c=4 (two runs 64.25 and 61.21 vs MTP 61.15); n-max 3 was used for the paired eval.

### Greedy text identity

Exact full-text comparisons (reasoning_content + content) against `bench/eval-dflash2/direct-identity.json`:

| Pair (c=1, thinking on unless noted) | Full identical | Content identical | Reasoning identical | Mean content char ratio |
|---|---:|---:|---:|---:|
| MTP run 1 vs run 2 | 10/10 | 10/10 | 10/10 | 1.000 |
| DFlash2 n-max 3 run 1 vs run 2 | 10/10 | 10/10 | 10/10 | 1.000 |
| DFlash2 n-max 7 run 1 vs run 2 | 10/10 | 10/10 | 10/10 | 1.000 |
| MTP vs DFlash2 n-max 3 | 1/10 | 7/10 | 1/10 | 0.789 |
| MTP vs DFlash2 n-max 7 | 1/10 | 8/10 | 1/10 | 0.874 |
| MTP vs no drafter | 0/10 | 7/10 | 1/10 | 0.871 |
| DFlash2 n-max 3 vs no drafter | 0/10 | 7/10 | 1/10 | 0.878 |
| DFlash2 n-max 7 vs no drafter | 0/10 | 7/10 | 1/10 | 0.851 |
| MTP vs DFlash2 n-max 3, c=4 | 0/10 | 7/10 | 0/10 | 0.787 |
| MTP vs DFlash2 n-max 7, c=4 | 0/10 | 6/10 | 0/10 | 0.654 |
| MTP vs DFlash2 n-max 7, thinking off | 2/10 | 2/10 | 10/10 | 0.583 |
| MTP vs no drafter, thinking off | 1/10 | 1/10 | 10/10 | 0.538 |
| DFlash2 n-max 7 vs no drafter, thinking off | 1/10 | 1/10 | 10/10 | 0.516 |

Each arm is deterministic across repeats (10/10 full equality). MTP, DFlash2, and no-draft all diverge from each other on long reasoning text at greedy sampling, with the same pattern: verify-batch shape changes target logits numerically, the known CUDA batch non-invariance documented in `ggml-org/llama.cpp#31472` and `unslothai/llama.cpp#544`. DFlash2 is no more distant from no-draft than MTP is (both 7/10 content identical), so the cross-arm difference is not DFlash2 corruption, and it is not absent either: DFlash2 does not preserve MTP's verbatim output at greedy decode.

## Paired 24-question agent evaluation

- Question set: `bench/frames-24.json` (24 fixed multi-hop questions).
- Two independent passes per arm in ABBA order (`mtp p1`, `dflash2 p1`, `dflash2 p2`, `mtp p2`), 48 attempts per arm, all on 2026-12-27 UTC.
- Settings: `DIPSEARCH_LOCAL_TOOLS=0`, `DIPSEARCH_GUARD_MODE=off`, `DIPSEARCH_THINKING=off`, concurrency 4, per-question timeout 240 s, fresh `llama-server` restart before every pass, fresh `dipsearch` server per pass, judge `gemini-4-neon` via `pi --print --no-tools`.
- `--metrics` was appended identically to both arms during the eval to collect true decode counters; the committed `serveArgs` do not include it.

### Results (48 attempts per arm)

| Metric | qwen4-35b-a3b (MTP) | qwen4-35b-a3b-dflash2 | Delta |
|---|---:|---:|---:|
| Correct / judged | 39 / 48 (81.2%) | 38 / 48 (79.2%) | -1 (-2.0 pp) |
| Answered / attempts | 42 / 48 | 42 / 48 | 0 |
| Timeouts | 6 | 6 | 0 |
| Accuracy on answered | 92.9% | 90.5% | -2.4 pp |
| Median latency | 39.6 s | 43.2 s | +3.6 s (+9.0%) |
| Mean latency | 57.1 s | 52.6 s | -4.5 s (-7.9%) |
| p90 latency | 87.2 s | 84.1 s | -3.1 s |
| Mean turns | 4.29 | 4.17 | -0.12 (-2.8%) |
| Mean tool calls | 5.74 | 5.33 | -0.41 (-7.1%) |
| Mean prompt tokens | 31,317 | 29,882 | -1,435 (-4.6%) |
| Mean completion tokens | 1,554 | 1,431 | -123 (-7.9%) |
| Mean LLM wall time | 43.4 s | 41.6 s | -1.8 s (-4.2%) |
| True decode tok/s (llama-server metrics) | 38.20 | 37.46 | -1.9% |
| Draft acceptance rate | 65.0% | 47.3% | -17.7 pp |
| Tokens per verify step | 2.30 | 2.42 | +0.12 |
| Peak VRAM | 23,682 MiB | 22,846 MiB | -836 MiB |

Per pass:

| Pass | Arm | Correct | Answered | Median | Decode tok/s | Acceptance |
|---|---|---:|---:|---:|---:|---:|
| p1 | MTP | 21/24 | 22 | 40.3 s | 37.80 | 64.5% |
| p1 | DFlash2 | 19/24 | 21 | 42.3 s | 40.12 | 47.2% |
| p2 | DFlash2 | 19/24 | 21 | 49.9 s | 35.32 | 47.4% |
| p2 | MTP | 18/24 | 20 | 39.3 s | 38.57 | 65.4% |

Timeouts hit the same hard rows in both arms: row 115 and 485 in p1 and p2, row 384 in p2, row 481 in p1 for DFlash2 and p2 for MTP. The pooled counts match at 6 each. Decode metrics come from `/metrics` deltas per pass (`llamacpp:tokens_predicted_total`, `llamacpp:tokens_predicted_seconds_total`, `llamacpp:spec_decode_num_*`); full numbers are in `metrics_summary.json`.

### Answer text consistency

On the paired 24-question agent eval, final answer text was never verbatim identical across passes or arms:

| Pair | Both answered | Exact equal | Whitespace-normalized equal | Mean char ratio (non-equal) |
|---|---:|---:|---:|---:|
| MTP p1 vs MTP p2 | 20 | 0 (0%) | 0 (0%) | 0.299 |
| DFlash2 p1 vs DFlash2 p2 | 20 | 0 (0%) | 0 (0%) | 0.348 |
| MTP p1 vs DFlash2 p1 | 21 | 0 (0%) | 0 (0%) | 0.296 |
| MTP p2 vs DFlash2 p2 | 20 | 0 (0%) | 0 (0%) | 0.312 |
| Pooled cross-arm | 41 | 0 (0%) | 0 (0%) | 0.304 |

The within-arm repeat rate is also 0%, because dipsearch requests use llama-server's default sampling (`temperature 1.0`, `top_p 0.95`, `top_k 20`, random seed) and live Jina MCP results vary between runs. Agent-level exact text equality therefore has no signal for a drafter comparison; the controlled greedy test above is the identity measurement.

### Discordant pairs and judge audit

Across 96 paired attempts: both correct 35, MTP correct / DFlash2 wrong 3, DFlash2 correct / MTP wrong 2, both wrong 1, 7 unjudged (timeouts).

- Row 103 (percentage of Afroasiatic speakers): MTP p1 gives 0.43% (judged wrong against 0.49%), DFlash2 p1 gives ~0.5% (correct); p2 both estimate ~0.4% and both are judged wrong. This is rounding/hedging judge noise.
- Row 355 (Empyrean page counts): MTP gives 1,135 in p1 and 1,168 in p2; DFlash2 gives 1,151 in p1 and 1,135 in p2. The judge flips both ways, net zero; gold 1,135 coexists with publisher totals around 1,151-1,168.
- Row 705 (French Prime Minister tenure): MTP answers "about five years" in both passes (correct); DFlash2 answers "4 years and 7-10 months" / "4.5 years" in both passes (wrong). This is the only consistent correctness difference between arms, and it accounts for the -1 net.

Even discounting row 705 as sampling noise, DFlash2 has no throughput gain on this workload, so the accuracy delta does not change the decision.

## Decision

Do not change the default `qwen4-35b-a3b` `serveArgs`; MTP stays the default. Keep `qwen4-35b-a3b-dflash2` in `deploy/models.json` as the measured optional variant:

- What DFlash2 gains: ~0.8 GB less peak VRAM (22.8 vs 23.7 GB) and much higher decode speed on short code/JSON outputs.
- What it loses here: pooled live decode throughput -1.9%, median latency +9.0%, one fewer correct answer out of 48, and no verbatim match to MTP at greedy decode beyond the general verify-batch divergence shared with no-draft.

## Reproduction

```bash
# from the repo root; adds the optional qwen4-35b-a3b-dflash2 variant
DIPSEARCH_VM=dipsearch-dflash2-eval GCP_ZONE=us-central1-c GPU=l4 \
DIPSEARCH_PROVISIONING=STANDARD deploy/up.sh qwen4-35b-a3b-dflash2

# direct greedy identity + throughput (10 fixed prompts)
python3 bench/eval-dflash2/direct_bench.py --base-url http://$IP:8080 --api-key $KEY \
  --model qwen4-35b-a3b-dflash2 --label dflash2-nmax3-c1 --max-tokens 512 --thinking on \
  --concurrency 1 --out bench/eval-dflash2/direct-dflash2-nmax3-c1.json

# paired 24-question pass (run ABBA for both arms)
JINA_API_KEY=... DIPSEARCH_LOCAL_TOOLS=0 DIPSEARCH_GUARD_MODE=off DIPSEARCH_THINKING=off \
DIPSEARCH_MODEL=qwen4-35b-a3b-dflash2 DIPSEARCH_BASE_URL=http://$IP:8080/v1 \
DIPSEARCH_BACKEND_KEY=$KEY DIPSEARCH_CONTEXT_WINDOW=40960 DIPSEARCH_SLOTS=4 \
node bench/frames.mjs --subset bench/frames-24.json \
  --out bench/eval-dflash2/frames24-dflash2-p1.json \
  --concurrency 4 --timeout 240000 --judge-model gemini-4-neon

python3 bench/eval-dflash2/analyze.py \
  bench/eval-dflash2/frames24-mtp-p1.json bench/eval-dflash2/frames24-dflash2-p1.json \
  bench/eval-dflash2/frames24-dflash2-p2.json bench/eval-dflash2/frames24-mtp-p2.json \
  bench/eval-dflash2/summary.json
```

Raw per-attempt outputs: `frames24-{mtp,dflash2}-p{1,2}.json`. Direct runs and identity comparison: `direct-*.json`, `direct-identity.json`. Pass metrics: `metrics_summary.json`. Paired summary: `summary.json`.
