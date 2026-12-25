#!/usr/bin/env python3
"""Paired comparison of two frames.mjs result files (base vs pi070)."""
import json, statistics, sys

def load(path):
    d = json.load(open(path))
    models = d.get("models", {})
    if len(models) != 1:
        raise SystemExit(f"{path}: expected one model, got {list(models)}")
    mid = next(iter(models))
    return mid, models[mid]["results"]

def med(xs):
    return statistics.median(xs) if xs else None

def p90(xs):
    if not xs: return None
    s = sorted(xs)
    return s[min(len(s) - 1, int(0.9 * (len(s) - 1)))]

def summarize(results, label):
    answered = [r for r in results if not r.get("error") and (r.get("answer") or "").strip()]
    scored = [r for r in results if r.get("judge")]
    correct = sum(1 for r in scored if r["judge"].get("correct"))
    lat = [r["duration_ms"] for r in answered]
    turns = [r["stats"].get("turns", 0) for r in answered if r.get("stats")]
    tools = [r["stats"].get("tool_calls", 0) for r in answered if r.get("stats")]
    ptok = [r["stats"].get("prompt_tokens", 0) for r in answered if r.get("stats")]
    ctok = [r["stats"].get("completion_tokens", 0) for r in answered if r.get("stats")]
    cacc = [r["stats"].get("cached_tokens", 0) for r in answered if r.get("stats")]
    timeouts = sum(1 for r in results if "timeout" in (r.get("error") or "").lower() or "aborted" in (r.get("error") or "").lower())
    return {
        "label": label, "n": len(results), "answered": len(answered), "errors": len(results) - len(answered),
        "timeouts": timeouts, "judged": len(scored), "correct": correct,
        "accuracy_pct": round(100 * correct / len(results), 1) if results else 0,
        "answered_accuracy_pct": round(100 * correct / len(scored), 1) if scored else 0,
        "median_latency_ms": round(med(lat)) if lat else None,
        "mean_latency_ms": round(statistics.mean(lat)) if lat else None,
        "p90_latency_ms": round(p90(lat)) if lat else None,
        "mean_turns": round(statistics.mean(turns), 2) if turns else None,
        "median_turns": med(turns),
        "mean_tool_calls": round(statistics.mean(tools), 2) if tools else None,
        "mean_prompt_tokens": round(statistics.mean(ptok)) if ptok else None,
        "mean_completion_tokens": round(statistics.mean(ctok)) if ctok else None,
        "mean_cached_tokens": round(statistics.mean(cacc)) if cacc else None,
    }

def main():
    if len(sys.argv) < 3:
        raise SystemExit("usage: analyze.py base.json pi070.json [out.json]")
    bmid, base = load(sys.argv[1])
    pmid, pi = load(sys.argv[2])
    bsum, psum = summarize(base, bmid), summarize(pi, pmid)
    bmap = {r["row"]: r for r in base}
    pmap = {r["row"]: r for r in pi}
    rows = []
    for row in sorted(set(bmap) & set(pmap)):
        b, p = bmap[row], pmap[row]
        bc = bool(b.get("judge") and b["judge"].get("correct"))
        pc = bool(p.get("judge") and p["judge"].get("correct"))
        rows.append({
            "row": row,
            "base_correct": bc, "pi070_correct": pc,
            "base_error": b.get("error"), "pi070_error": p.get("error"),
            "base_ms": b.get("duration_ms"), "pi070_ms": p.get("duration_ms"),
            "base_turns": (b.get("stats") or {}).get("turns"),
            "pi070_turns": (p.get("stats") or {}).get("turns"),
            "base_tool_calls": (b.get("stats") or {}).get("tool_calls"),
            "pi070_tool_calls": (p.get("stats") or {}).get("tool_calls"),
            "base_prompt_tokens": (b.get("stats") or {}).get("prompt_tokens"),
            "pi070_prompt_tokens": (p.get("stats") or {}).get("prompt_tokens"),
            "base_completion_tokens": (b.get("stats") or {}).get("completion_tokens"),
            "pi070_completion_tokens": (p.get("stats") or {}).get("completion_tokens"),
        })
    out = {"models": [bmid, pmid], "base": bsum, "pi070": psum,
           "delta": {k: (round(psum[k] - bsum[k], 2) if isinstance(psum.get(k), (int, float)) and isinstance(bsum.get(k), (int, float)) else None)
                     for k in ("correct", "accuracy_pct", "answered_accuracy_pct", "median_latency_ms",
                               "mean_latency_ms", "p90_latency_ms", "mean_turns", "mean_tool_calls",
                               "mean_prompt_tokens", "mean_completion_tokens", "timeouts", "errors")},
           "rows": rows}
    if len(sys.argv) > 3:
        json.dump(out, open(sys.argv[3], "w"), indent=2)
    print(json.dumps({"base": bsum, "pi070": psum, "delta": out["delta"]}, indent=2))
    print("\nrow\tbase_ok\tpi_ok\tbase_s\tpi_s\tbase_turns\tpi_turns\tbase_tools\tpi_tools\tbase_prompt\tpi_prompt\tbase_comp\tpi_comp")
    for r in rows:
        print("\t".join(str(x) if x is not None else "-" for x in [
            r["row"], r["base_correct"], r["pi070_correct"],
            round(r["base_ms"] / 1000) if r["base_ms"] else "-",
            round(r["pi070_ms"] / 1000) if r["pi070_ms"] else "-",
            r["base_turns"], r["pi070_turns"], r["base_tool_calls"], r["pi070_tool_calls"],
            r["base_prompt_tokens"], r["pi070_prompt_tokens"], r["base_completion_tokens"], r["pi070_completion_tokens"]]))

if __name__ == "__main__":
    main()
