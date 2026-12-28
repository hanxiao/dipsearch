# Qwen4-35B-A3B five-harness SuperAdapter on dipsearch L4

**Decision: do not keep it.** The r160 SuperAdapter loaded and ran correctly on the pinned L4 stack as `qwen4-35b-a3b-superadapter`, but in the same-day 48-attempt paired evaluation it scored 32/48, identical to the default `qwen4-35b-a3b` (32/48) and below `qwen4-35b-a3b-pi070` (34/48), while using 19.6% more prompt tokens, 8.6% more completion tokens, 26.0% more tool calls, and a 20.2% higher median latency than the default. The variant was removed from `deploy/models.json`; the default stays `qwen4-35b-a3b`.

## Deployment and verification

| Item | Value |
|---|---|
| Base | `unsloth/Qwen4-35B-A3B-GGUF` `UD-IQ4_XS` shards + `mmproj-F16.gguf` |
| Adapter | `pragmaticcs/Qwen4-35B-A3B-Pi-Hermes-OpenCode-Codex-OMP-Merged-SuperAdapter-GGUF` `r160/Qwen4-35B-A3B-Pi-Hermes-OpenCode-Codex-OMP-Merged-SuperAdapter-r160-f16.gguf`, revision `e3e79c974a762ca59380c4414093af6b96464983` |
| Adapter SHA-256 | `ea92eecb7aabeabe0dc8c83becd650664bfe673cf5bd7830902c58dc3e787661` (68,818,528 bytes, GGUF v3, F16) |
| Adapter structure | `general.architecture=qwen4exp`, `general.type=adapter`, `adapter.type=lora`, `adapter.lora.alpha=160`; rank 160, 80 tensors covering all 40 q/k/v/o projections on full-attention layers `{3,7,11,15,19,23,27,31,35,39}` |
| Runtime | `unslothai/llama.cpp` `b13171-mix-8dc11a8`, unchanged; `--lora <path>` is the only flag needed because this build reads rank dynamically and has no `--max-lora-rank` flag |
| VM | GCP `g2-standard-8` (1x L4 24 GB), `asia-northeast1-a`, on-demand (`STANDARD`); US and Europe zones returned L4 stockout during setup |
| Geometry | `total_slots=4`, `n_ctx=40960` per slot, MTP draft active, vision yes |
| VRAM | SuperAdapter 23,834 to 23,840 MiB; Pi070 23,704 to 23,768 MiB; base 23,688 to 23,732 MiB (of 24,570 MiB) |

The serve arguments matched `qwen4-35b-a3b` exactly except for `--lora .../r160/...-r160-f16.gguf --alias qwen4-35b-a3b-superadapter`; `--no-reasoning-preserve` was also mirrored on the `qwen4-35b-a3b-pi070` recipe so all three arms differed only by adapter.

Verified on the VM:
- `GET /props` returned `total_slots=4`, `n_ctx=40960`, alias `qwen4-35b-a3b-superadapter`; `GET /lora-adapters` returned the r160 file at `scale: 1.0`.
- The adapter executed: on the same temperature-0 prompt, token ids were stable but token logprobs differed from base, for example `' wants'` -0.2034 on base vs -0.2908 on SuperAdapter, maximum absolute logprob delta 0.1362.
- Vision with `mmproj-F16.gguf` answered `The image contains a red circle with the word "DIPSEARCH" written next to it.`
- `test/sdk.mjs` exited 0 against SuperAdapter with `DIPSEARCH_LOCAL_TOOLS=0`, `DIPSEARCH_GUARD_MODE=enforce`, and `DIPSEARCH_THINKING=off`.

One protocol limit matters for interpretation. The Qwen4 chat template supports `xhigh`, `high`, `low`, and `off`; `enable_thinking=true` alone selects `high`, and the SuperAdapter card says to use `xhigh`. dipsearch sends only `enable_thinking: true|false` through Pi and sets `supportsReasoningEffort: false`, so it can reach `high` when thinking is on and `off` when off, not `xhigh`. The repo also passes `--no-reasoning-preserve` (`preserve_thinking=false`), while the harness-hub cards evaluate with reasoning replay enabled. The paired evaluation below uses dipsearch's standard `DIPSEARCH_THINKING=off` setting used by the earlier Pi070 and DFlash2 runs.

## Benchmark

- Question set: `bench/frames-24.json`, 24 fixed FRAMES questions per pass, two passes per arm (48 attempts per arm), counterbalanced order: base p1, Pi070 p1, SuperAdapter p1, SuperAdapter p2, Pi070 p2, base p2.
- Settings: one L4 on 2026-12-28, `DIPSEARCH_LOCAL_TOOLS=0`, `DIPSEARCH_GUARD_MODE=off`, `DIPSEARCH_THINKING=off`, concurrency 4, 240 s per-question timeout, fresh `llama-server` restart before every pass, judge `gemini-4-neon` via `pi --print --no-tools` as in `bench/frames.mjs`.
- Every attempt answered and was judged; there were no errors, timeouts, or judge errors.

| Metric | qwen4-35b-a3b | qwen4-35b-a3b-pi070 | SuperAdapter | SuperAdapter vs base |
|---|---:|---:|---:|---:|
| Correct / judged | 32 / 48 (66.7%) | 34 / 48 (70.8%) | 32 / 48 (66.7%) | 0 |
| Answered / attempts | 48 / 48 | 48 / 48 | 48 / 48 | 0 |
| Timeouts | 0 | 0 | 0 | 0 |
| Median latency | 27.5 s | 34.9 s | 33.1 s | +5.5 s (+20.2%) |
| Mean latency | 52.4 s | 47.4 s | 53.1 s | +0.8 s (+1.4%) |
| p90 latency | 124.9 s | 100.1 s | 146.7 s | +21.8 s (+17.4%) |
| Mean turns | 5.90 | 5.92 | 6.27 | +0.37 (+6.3%) |
| Mean tool calls | 6.65 | 6.40 | 8.38 | +1.73 (+26.0%) |
| Mean prompt tokens | 46,008 | 45,568 | 55,039 | +9,031 (+19.6%) |
| Mean completion tokens | 609 | 550 | 662 | +52 (+8.6%) |
| Mean cached tokens | 33,127 | 32,355 | 39,132 | +6,005 (+18.1%) |
| Mean MCP tool time | 13,551 ms | 11,265 ms | 16,236 ms | +2,685 ms (+19.8%) |
| Mean LLM wall time | 38,826 ms | 36,130 ms | 36,897 ms | -1,928 ms (-5.0%) |

Per pass:

| Pass | base | pi070 | SuperAdapter |
|---|---:|---:|---:|
| p1 | 17/24 | 16/24 | 11/24 |
| p2 | 15/24 | 18/24 | 21/24 |

Paired discordance over all 48 pass+row attempts:

| Pair | A only correct | B only correct | Both correct | Both wrong |
|---|---:|---:|---:|---:|
| SuperAdapter vs base | 9 | 9 | 23 | 7 |
| SuperAdapter vs Pi070 | 5 | 7 | 27 | 9 |
| Pi070 vs base | 8 | 6 | 26 | 8 |

SuperAdapter's two passes swung from 11/24 to 21/24: 10 rows went from wrong to right and none went from right to wrong. That variance and the symmetric 9-9 discordance against base mean this 48-attempt run shows no accuracy advantage for SuperAdapter. The cost difference is more consistent: SuperAdapter used more tool calls than base on 26/48 paired attempts and fewer on 17, and the pooled means show more tokens, tool calls, MCP time, and higher median and p90 latency. On the `frames-mini-8` subset (16 attempts per arm) base scored 7/16, Pi070 9/16, and SuperAdapter 7/16.

Audit notes: in SuperAdapter p1 row 115 the final answer was a raw `<tool_call>` block (`mcp__...` search query) instead of an answer; it was judged wrong. Row 355 stayed wrong on every arm because the gold page count is ambiguous, and rows 103, 52, and 705 flip on rounding or arithmetic self-correction, so a few judge flips are noise. They do not change the conclusion because the SuperAdapter cost increase and the tie with base on correct answers hold across both passes.

## Limits and reproduction

This was one L4, one region, one day, two passes per arm, and one judge. FRAMES answers and search results vary between passes, and the SuperAdapter's two passes differed by 10 questions. The run does not test the adapter at its intended `reasoning_effort=xhigh` setting, which dipsearch cannot currently request, and the SuperAdapter card publishes no accuracy numbers. Published single-harness Qwen4 xhigh-preview cards also do not show consistent gains over base at xhigh, so there is no evidence yet that adding `reasoning_effort` support would make this merge worth keeping.

Artifacts: `frames24-*-p*.json` (raw attempts and judge output), `analyze.py`, `summary.json`, `summary.txt`, `lp-base.json`, `lp-super.json`, `smoke-super.json`, `vision-super.json`, `sdk-super.log`. The removed recipe used the base `qwen4-35b-a3b` `serveArgs` plus `--lora /opt/models/qwen4-35b-a3b-superadapter/r160/Qwen4-35B-A3B-Pi-Hermes-OpenCode-Codex-OMP-Merged-SuperAdapter-r160-f16.gguf --alias qwen4-35b-a3b-superadapter`; `deploy/models.json` was reverted after the run.
