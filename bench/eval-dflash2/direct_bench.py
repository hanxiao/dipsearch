#!/usr/bin/env python3
"""Direct llama-server greedy benchmark for built-in MTP vs DFlash2 drafter.

Sends a fixed prompt set to /v1/chat/completions with greedy decoding and saves
per-prompt outputs, content hashes and llama-server timings (including draft_n /
draft_n_accepted speculative decoding counters when present).

Prompts file schema (optional): {"prompts": [{"key": "...", "prompt": "..."}]}
or a bare list of such objects, or a {key: prompt} mapping.
"""
import argparse
import concurrent.futures
import hashlib
import json
import statistics
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
FRAMES_FILE = REPO_ROOT / "bench" / "frames-24.json"
DEFAULT_PROMPT_ROWS = [52, 103, 115, 129, 355, 485, 496, 705]

EMBEDDED_PROMPTS = [
    {
        "key": "code-python-merge-sort",
        "prompt": (
            "Write a Python function merge_sort(items) that returns a new list with the "
            "elements of items sorted in ascending order using merge sort. It must not "
            "mutate its input. Output only the Python code in one fenced code block."
        ),
    },
    {
        "key": "json-extract-invoice",
        "prompt": (
            "Extract the fields from this invoice text and reply with only a JSON object "
            "with keys vendor, invoice_number, total_usd (number), due_date (YYYY-MM-DD). "
            "Text: 'Northwind Traders, Invoice #INV-2048, issued 2026-02-03, payment due "
            "2026-03-05, amount due USD 1,249.50.'"
        ),
    },
]


def load_default_prompts():
    with open(FRAMES_FILE) as f:
        data = json.load(f)
    by_row = {}
    for item in data.get("items", data.get("results", [])):
        if "row" in item:
            by_row[item["row"]] = item
    prompts = []
    for row in DEFAULT_PROMPT_ROWS:
        if row not in by_row:
            raise SystemExit(f"{FRAMES_FILE}: row {row} not found")
        problem = by_row[row].get("problem")
        if not problem:
            raise SystemExit(f"{FRAMES_FILE}: row {row} has no problem text")
        prompts.append({"key": f"frames24-row-{row}", "prompt": problem})
    prompts.extend(dict(p) for p in EMBEDDED_PROMPTS)
    return prompts


def load_prompts_file(path):
    with open(path) as f:
        data = json.load(f)
    if isinstance(data, dict) and "prompts" in data:
        data = data["prompts"]
    if isinstance(data, dict):
        data = [{"key": k, "prompt": v} for k, v in data.items()]
    if not isinstance(data, list):
        raise SystemExit(f"{path}: expected list of {{key, prompt}} or {{prompts: [...]}}")
    prompts = []
    for i, item in enumerate(data):
        if not isinstance(item, dict) or "prompt" not in item:
            raise SystemExit(f"{path}: entry {i} needs a prompt field")
        prompts.append({"key": str(item.get("key", f"prompt-{i}")), "prompt": str(item["prompt"])})
    return prompts


def scrub(text, secret):
    if secret:
        text = text.replace(secret, "<redacted>")
    return text


def one_request(args, prompt):
    url = args.base_url.rstrip("/") + "/v1/chat/completions"
    body = {
        "model": args.model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0,
        "top_k": 1,
        "seed": 42,
        "max_tokens": args.max_tokens,
        "stream": False,
        "cache_prompt": False,
    }
    if args.thinking == "off":
        body["chat_template_kwargs"] = {"enable_thinking": False}
    headers = {"Content-Type": "application/json"}
    if args.api_key:
        headers["Authorization"] = f"Bearer {args.api_key}"
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=args.timeout) as resp:
            raw = resp.read()
        payload = json.loads(raw)
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:2000]
        except Exception:
            pass
        return {
            "content": "", "reasoning_content": "", "finish_reason": None,
            "checksum": None, "reasoning_checksum": None, "full_checksum": None,
            "timings": None, "usage": None,
            "error": scrub(f"HTTPError {e.code}: {e.reason}: {detail}", args.api_key),
            "wall_ms": round((time.monotonic() - t0) * 1000),
        }
    except Exception as e:
        return {
            "content": "", "reasoning_content": "", "finish_reason": None,
            "checksum": None, "reasoning_checksum": None, "full_checksum": None,
            "timings": None, "usage": None,
            "error": scrub(f"{type(e).__name__}: {e}", args.api_key),
            "wall_ms": round((time.monotonic() - t0) * 1000),
        }
    choice = (payload.get("choices") or [{}])[0]
    msg = choice.get("message") or {}
    content = msg.get("content")
    if content is None:
        content = choice.get("text") or ""
    if not isinstance(content, str):
        content = json.dumps(content, ensure_ascii=False)
    reasoning = msg.get("reasoning_content") or ""
    if not isinstance(reasoning, str):
        reasoning = json.dumps(reasoning, ensure_ascii=False)
    return {
        "content": content,
        "reasoning_content": reasoning,
        "finish_reason": choice.get("finish_reason"),
        "checksum": hashlib.sha256(content.encode("utf-8")).hexdigest(),
        "reasoning_checksum": hashlib.sha256(reasoning.encode("utf-8")).hexdigest(),
        "full_checksum": hashlib.sha256((reasoning + "\x00" + content).encode("utf-8")).hexdigest(),
        "timings": payload.get("timings"),
        "usage": payload.get("usage"),
        "error": None,
        "wall_ms": round((time.monotonic() - t0) * 1000),
    }


def weighted_median(values, weights):
    pairs = sorted((v, w) for v, w in zip(values, weights) if v is not None and w and w > 0)
    if not pairs:
        return None
    total = sum(w for _, w in pairs)
    acc = 0.0
    for v, w in pairs:
        acc += w
        if acc >= total / 2:
            return v
    return pairs[-1][0]


def summarize(results):
    ok = [r for r in results if not r.get("error")]
    ttft = []
    pps_pairs = []  # (predicted_per_second, predicted_n)
    prompt_pps = []
    draft_ratios = []
    draft_fields = False
    pred_tokens = 0.0
    pred_seconds = 0.0
    for r in ok:
        t = r.get("timings") or {}
        pps = t.get("predicted_per_second")
        pn = t.get("predicted_n")
        if pps is not None and pn:
            pps_pairs.append((float(pps), float(pn)))
            pred_tokens += float(pn)
            pred_seconds += float(pn) / float(pps)
        pps_in = t.get("prompt_per_second")
        if pps_in is not None:
            prompt_pps.append(float(pps_in))
        if "draft_n" in t or "draft_n_accepted" in t:
            draft_fields = True
        dn = t.get("draft_n")
        da = t.get("draft_n_accepted")
        if dn:
            draft_ratios.append(float(da or 0) / float(dn))
    vals = [v for v, _ in pps_pairs]
    wts = [w for _, w in pps_pairs]
    summary = {
        "n": len(results),
        "errors": len(results) - len(ok),
        "mean_predicted_per_second_weighted": (
            round(sum(v * w for v, w in pps_pairs) / sum(wts), 3) if wts else None
        ),
        "median_predicted_per_second_weighted": (
            round(weighted_median(vals, wts), 3) if wts else None
        ),
        "total_predicted_tokens": round(pred_tokens, 3) if pred_tokens else 0,
        "total_predicted_seconds": round(pred_seconds, 6) if pred_seconds else 0,
        "aggregate_predicted_tokens_per_second": (
            round(pred_tokens / pred_seconds, 3) if pred_seconds > 0 else None
        ),
        "mean_prompt_per_second": (
            round(statistics.mean(prompt_pps), 3) if prompt_pps else None
        ),
        "mean_draft_acceptance_rate": (
            round(statistics.mean(draft_ratios), 4) if draft_ratios else None
        ),
        "draft_fields_present": draft_fields,
        "draft_acceptance_overall": (
            round(sum((r.get("timings") or {}).get("draft_n_accepted") or 0 for r in ok)
                  / sum((r.get("timings") or {}).get("draft_n") or 0 for r in ok), 4)
            if sum((r.get("timings") or {}).get("draft_n") or 0 for r in ok) else None
        ),
        "sha256": [r.get("full_sha256") for r in results],
    }
    return summary


def main():
    p = argparse.ArgumentParser(
        description="Greedy direct llama-server benchmark (MTP vs DFlash2 drafter).",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--base-url", required=True, help="llama-server base URL, e.g. http://IP:8080")
    p.add_argument("--api-key", default="", help="Bearer API key (never printed)")
    p.add_argument("--label", required=True, help="arm/run name")
    p.add_argument("--out", default=None, help="output JSON path")
    p.add_argument("--model", default="qwen4-35b-a3b-dflash2", help="model field sent to llama-server")
    p.add_argument("--concurrency", type=int, default=1, help="parallel requests")
    p.add_argument("--max-tokens", type=int, default=512)
    p.add_argument("--thinking", choices=["on", "off"], default="on",
                   help="on: default chat template; off: chat_template_kwargs.enable_thinking=false")
    p.add_argument("--timeout", type=float, default=300.0, help="per-request timeout seconds")
    p.add_argument("--prompts-file", default=None, help="custom prompt set JSON")
    p.add_argument("--no-spec-check", type=int, choices=[0, 1], default=0,
                   help="1 disables the check that speculative decoding counters appear in timings")
    args = p.parse_args()
    if args.concurrency < 1:
        raise SystemExit("--concurrency must be >= 1")

    prompts = load_prompts_file(args.prompts_file) if args.prompts_file else load_default_prompts()

    def work(item):
        res = one_request(args, item["prompt"])
        out = {
            "key": item["key"],
            "prompt_chars": len(item["prompt"]),
            "content": res["content"],
            "reasoning_content": res["reasoning_content"],
            "finish_reason": res["finish_reason"],
            "sha256": res["checksum"],
            "reasoning_sha256": res["reasoning_checksum"],
            "full_sha256": res["full_checksum"],
            "timings": res["timings"],
            "usage": res["usage"],
            "wall_ms": res["wall_ms"],
            "error": res["error"],
        }
        return out

    t0 = time.monotonic()
    if args.concurrency == 1:
        results = []
        for item in prompts:
            r = work(item)
            print(f"[{len(results) + 1}/{len(prompts)}] {item['key']} "
                  f"{'ERROR ' + (r['error'] or '') if r['error'] else 'ok'}",
                  file=sys.stderr, flush=True)
            results.append(r)
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as ex:
            results = list(ex.map(work, prompts))

    summary = summarize(results)
    summary["label"] = args.label
    summary["model"] = args.model
    summary["elapsed_s"] = round(time.monotonic() - t0, 3)

    exit_code = 0
    if args.no_spec_check == 0 and summary["n"] > summary["errors"]:
        if not summary["draft_fields_present"]:
            print("spec check failed: no draft_n/draft_n_accepted fields in any timing response; "
                  "speculative decoding may not be running on the server", file=sys.stderr)
            exit_code = 2
    if args.no_spec_check == 1:
        summary.pop("draft_fields_present", None)

    out = {
        "label": args.label,
        "model": args.model,
        "base_url": args.base_url,
        "max_tokens": args.max_tokens,
        "temperature": 0,
        "top_k": 1,
        "seed": 42,
        "concurrency": args.concurrency,
        "thinking": args.thinking,
        "results": results,
        "summary": summary,
    }
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        with open(args.out, "w") as f:
            json.dump(out, f, indent=2)
    print(json.dumps(summary, indent=2))
    if exit_code:
        sys.exit(exit_code)


if __name__ == "__main__":
    main()
