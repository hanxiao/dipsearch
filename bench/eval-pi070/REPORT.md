# Qwen4-35B-A3B Pi070 adapter on dipsearch L4

**Decision: keep `qwen4-35b-a3b` as the default.** The Pi step 070 adapter is a clean runtime `--lora` on the existing Unsloth `UD-IQ4_XS` base and ran 29% faster at the median with 21% fewer turns and 31% fewer completion tokens, but it lost 3 of 48 paired attempts on answer correctness and timed out 3 more times (7 vs 4). It stays in `deploy/models.json` as the optional `qwen4-35b-a3b-pi070` variant.

## Deployment and verification

| Item | Value |
|---|---|
| Base | `unsloth/Qwen4-35B-A3B-GGUF` `UD-IQ4_XS` shards + `mmproj-F16.gguf` |
| Adapter | `AtomicChat/Qwen4-35B-A3B-Pi-LoRA` `adapter.gguf`, SHA-256 `135fa675f82ff8399207c94bcb3a746ab24ae8f6b3cc8e1de078b9d8031179f7` |
| Runtime | `unslothai/llama.cpp` `b13171-mix-8dc11a8`, same flags as `qwen4-35b-a3b` plus `--lora /opt/models/qwen4-35b-a3b-pi070/adapter.gguf` |
| VM | GCP `g2-standard-8` (1x L4 24 GB), `us-east1-c`, `STANDARD` (on-demand) |
| Geometry | `total_slots=4`, `n_ctx=40960` per slot, MTP draft active, vision yes |
| VRAM | 23,434 to 23,638 MiB of 24,570 MiB while serving |

Why runtime `--lora` instead of the standalone `Pi070-AD-IQ4_XS.gguf`: the standalone file is 34.80 GB and changes the base quant (`AD-IQ4_XS`), which cuts the 4-slot context below 40,960 on a 24 GB L4 and confounds the adapter with a different quant. The 205,792-byte adapter targets only `blk.39.attn_q.weight` and `blk.39.attn_v.weight` (rank 8, alpha 16), matching the Unsloth tensor names, and `qwen4exp.cpp` routes those projections through `build_lora_mm`.

Verified on the VM:
- `GET /lora-adapters` returned `adapter.gguf` at `scale: 1.0`; without `--lora` it returned `[]`.
- The adapter executed: on the same temperature-0 prompt, token logprobs differed from base (`" wants"` -0.2082 vs -0.2034, `"explaining"` -0.2299 vs -0.2217); short-answer token ids were unchanged, which is expected for a rank-8 update on one layer.
- Vision: `mmproj-F16.gguf` returned "The circle is red and the word written is DIPSEARCH."
- Throughput: 4 concurrent 200-token requests gave 195.4 aggregate tok/s on Pi070 and 190.6 on base (single-run smoke, not a benchmark).
- SDK smoke tests `test/sdk-openai.mjs` and `test/sdk-anthropic.mjs` passed on Pi070 with `DIPSEARCH_LOCAL_TOOLS=0` and `DIPSEARCH_GUARD_MODE=enforce`.

The first Spot VM in `us-east1-b` was preempted mid-run and discarded. The reported runs ran on one on-demand L4 VM with apt-daily timers disabled after an unattended-upgrade service reexec interrupted a preliminary run.

## Benchmark

- Question set: `bench/frames-24.json`, 24 fixed multi-hop deep-research questions: the 8 existing `bench/frames-mini.json` rows unchanged plus 16 rows sampled from the remaining `google/frames-benchmark` test rows with seed 20261225, balanced across reasoning types.
- Two independent passes per arm in ABBA order (base p1, Pi070 p1, Pi070 p2, base p2), 48 attempts per arm.
- Settings: `DIPSEARCH_LOCAL_TOOLS=0`, `DIPSEARCH_GUARD_MODE=off`, `DIPSEARCH_THINKING=off`, concurrency 4 (4 server slots), per-question timeout 240 s, fresh `llama-server` restart between passes.
- Judge: `gemini-4-neon` via `pi --print --no-tools`, the same binary prompt used by `bench/frames.mjs`.

### Results (48 attempts per arm)

| Metric | qwen4-35b-a3b | qwen4-35b-a3b-pi070 | Delta |
|---|---:|---:|---:|
| Correct / judged | 39 / 48 (81.2%) | 36 / 48 (75.0%) | -3 (-6.2 pp) |
| Answered / attempts | 44 / 48 | 41 / 48 | -3 |
| Timeouts | 4 | 7 | +3 |
| Accuracy on answered | 88.6% | 87.8% | -0.8 pp |
| Median latency | 61.7 s | 43.5 s | -18.2 s (-29.5%) |
| Mean latency | 81.1 s | 54.9 s | -26.2 s (-32.3%) |
| p90 latency | 157.2 s | 102.2 s | -55.0 s (-35.0%) |
| Mean turns | 5.34 | 4.20 | -1.14 (-21.3%) |
| Mean tool calls | 7.32 | 5.29 | -2.03 (-27.7%) |
| Mean prompt tokens | 48,963 | 28,380 | -42.0% |
| Mean completion tokens | 2,191 | 1,511 | -31.0% |

Per pass:

| Pass | Arm | Correct | Answered | Median |
|---|---|---:|---:|---:|
| p1 | base | 19/24 | 22 | 60.6 s |
| p1 | pi070 | 17/24 | 20 | 54.2 s |
| p2 | base | 20/24 | 22 | 61.7 s |
| p2 | pi070 | 19/24 | 21 | 37.7 s |

Paired on the 40 attempts both arms answered: Pi070 was faster in 30/40 (-28.0% mean latency), used fewer turns in 19/40 (-18.8%), fewer tool calls in 20/40 (-25.3%), fewer prompt tokens in 22/40 (-39.3%), and fewer completion tokens in 25/40 (-26.5%).

On the `frames-mini-8` subset across both passes (16 attempts per arm): base 9/16, Pi070 6/16.

### Discordant pairs and judge audit

Across 96 paired attempts: base correct / Pi070 wrong 6 times, Pi070 correct / base wrong 3 times, 39 ties.

- Row 52 (SNP founding): both models flip on the same arithmetic error in opposite passes (base wrong p1, Pi070 wrong p2). Net zero.
- Row 355 (Empyrean page counts): gold 1135 comes from one Wikipedia count, while publisher/retailer figures total 1168; both answers discuss both numbers. The judge flips on which number is called final. This is judge noise, net zero across passes.
- Row 103 (p1): Pi070's ~0.5% answer matches the 0.49% gold; the judge rejected it for hedging while accepting base's 0.5%. One spurious base win.
- Extra Pi070 timeouts are real and account for most of the remaining gap: rows 481 and 485 in p1, rows 115 and 384 in p2; base had one extra timeout (row 481 p2). Shared timeouts (115, 384 in p1; 485 in p2) hit both arms.
- Raw outputs and per-question tables: `frames24-*.json`, `summary-p1.json`, `summary-p2.json`.

A follow-up on the four hard rows with a 600 s timeout (`frames-hard4.json`) was not decisive: base 1/4 correct with one fetch error, Pi070 2/4 correct with one error; row 485 was refused by both and row 384 was solved by both. Longer timeouts mostly change rollout noise.

## Reproduction

```bash
# from the repo root
DIPSEARCH_VM=dipsearch-pi070-eval GCP_ZONE=us-east1-c GPU=l4 \
DIPSEARCH_PROVISIONING=STANDARD deploy/up.sh qwen4-35b-a3b-pi070
# then run each arm with llama-server toggled between models.json serveArgs
JINA_API_KEY=jina_... DIPSEARCH_LOCAL_TOOLS=0 DIPSEARCH_GUARD_MODE=off \
DIPSEARCH_MODEL=qwen4-35b-a3b-pi070 DIPSEARCH_BASE_URL=http://<ip>:8080/v1 \
DIPSEARCH_BACKEND_KEY=<key> node bench/frames.mjs \
  --subset bench/frames-24.json --out bench/eval-pi070/frames24-pi070-p1.json \
  --concurrency 4 --timeout 240000
```

Delete only the eval VM; `deploy/down.sh` also deletes the shared `dipsearch-llm-8080` firewall rule and must not be used while the other dipsearch VMs exist.

## Limits

The evaluation used one L4 VM, two passes per arm, and one judge. The adapter was trained inside a Pi coding/terminal loop with a turn and token budget, not on web research; it speeds up the research loop and cuts token use, but on this small suite its timeout rate rose and its answer score point estimate fell. The 6.2 pp accuracy difference is within sampling noise (3 net attempts), so this is a reliability-led keep, not proof that the adapter is worse in the long run. A larger suite or a coding-task benchmark would be needed to choose Pi070 for other workloads.
