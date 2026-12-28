#!/usr/bin/env python3
"""Three-arm paired FRAMES analysis (base, pi070, superadapter; 2 passes each).

Usage:
  analyze.py <base_p1.json> <pi070_p1.json> <super_p1.json> <super_p2.json> <pi070_p2.json> <base_p2.json> [out_summary.json]

Stdlib only. Pools the two passes per arm (48 attempts) for overall metrics and
also reports per-pass metrics and paired arm comparisons matched on (pass, row).
"""
import json
import statistics
import sys

ARMS = ("base", "pi070", "superadapter")
# CLI order: base p1, pi070 p1, super p1, super p2, pi070 p2, base p2
INPUT_ORDER = (
    ("base", 1),
    ("pi070", 1),
    ("superadapter", 1),
    ("superadapter", 2),
    ("pi070", 2),
    ("base", 2),
)
COMPARISONS = (
    ("superadapter", "base"),
    ("superadapter", "pi070"),
    ("pi070", "base"),
)


def load(path):
    with open(path) as f:
        d = json.load(f)
    models = d.get("models", {})
    if len(models) != 1:
        raise SystemExit(f"{path}: expected one model, got {list(models)}")
    mid = next(iter(models))
    results = models[mid]["results"]
    return mid, results


def med(xs):
    return statistics.median(xs) if xs else None


def mean(xs):
    return statistics.mean(xs) if xs else None


def p90(xs):
    if not xs:
        return None
    s = sorted(xs)
    return s[min(len(s) - 1, int(0.9 * (len(s) - 1)))]


def is_timeout(error):
    e = (error or "").lower()
    return "timeout" in e or "aborted" in e


def is_answered(r):
    return not r.get("error") and bool((r.get("answer") or "").strip())


def has_judge_error(r):
    return bool(r.get("judge_error"))


def is_judged(r):
    return bool(r.get("judge")) and not has_judge_error(r)


def is_correct(r):
    return is_judged(r) and bool(r["judge"].get("correct"))


def stats_of(r):
    return r.get("stats") or {}


def llm_wall_ms(r):
    s = stats_of(r)
    dur = r.get("duration_ms")
    if dur is None:
        return None
    return dur - (s.get("mcp_tool_ms") or 0)


def summarize(results, label, pass_no=None):
    answered = [r for r in results if is_answered(r)]
    judged = [r for r in results if is_judged(r)]
    judge_errors = [r for r in results if has_judge_error(r)]
    correct = sum(1 for r in judged if r["judge"].get("correct"))
    n = len(results)

    lat = [r["duration_ms"] for r in answered if r.get("duration_ms") is not None]
    turns = [stats_of(r).get("turns", 0) for r in answered if r.get("stats")]
    tools = [stats_of(r).get("tool_calls", 0) for r in answered if r.get("stats")]
    ptok = [stats_of(r).get("prompt_tokens", 0) for r in answered if r.get("stats")]
    ctok = [stats_of(r).get("completion_tokens", 0) for r in answered if r.get("stats")]
    cacc = [stats_of(r).get("cached_tokens", 0) for r in answered if r.get("stats")]
    mcp = [stats_of(r).get("mcp_tool_ms", 0) for r in answered if r.get("stats")]
    llm = [llm_wall_ms(r) for r in answered if llm_wall_ms(r) is not None]

    # Output tokens per second over LLM wall time (duration minus MCP tool time).
    toks = []
    for r in answered:
        lw = llm_wall_ms(r)
        ct = stats_of(r).get("completion_tokens")
        if lw is not None and lw > 0 and ct is not None:
            toks.append(ct / (lw / 1000.0))

    return {
        "label": label,
        "pass": pass_no,
        "n": n,
        "correct": correct,
        "judged": len(judged),
        "judge_errors": len(judge_errors),
        "answered": len(answered),
        "errors": n - len(answered),
        "timeouts": sum(1 for r in results if is_timeout(r.get("error"))),
        "accuracy_pct": round(100 * correct / n, 1) if n else 0,
        "answered_accuracy_pct": round(100 * correct / len(judged), 1) if judged else 0,
        "median_latency_ms": round(med(lat)) if lat else None,
        "mean_latency_ms": round(mean(lat)) if lat else None,
        "p90_latency_ms": round(p90(lat)) if lat else None,
        "mean_turns": round(mean(turns), 2) if turns else None,
        "median_turns": med(turns),
        "mean_tool_calls": round(mean(tools), 2) if tools else None,
        "mean_prompt_tokens": round(mean(ptok)) if ptok else None,
        "mean_completion_tokens": round(mean(ctok)) if ctok else None,
        "mean_cached_tokens": round(mean(cacc)) if cacc else None,
        "mean_mcp_tool_ms": round(mean(mcp)) if mcp else None,
        "mean_llm_wall_ms": round(mean(llm)) if llm else None,
        "mean_output_tok_per_s_llm_wall": round(mean(toks), 2) if toks else None,
        "median_output_tok_per_s_llm_wall": round(med(toks), 2) if toks else None,
    }


PAIRED_METRICS = (
    ("latency_ms", lambda r: r.get("duration_ms")),
    ("turns", lambda r: stats_of(r).get("turns")),
    ("tool_calls", lambda r: stats_of(r).get("tool_calls")),
    ("prompt_tokens", lambda r: stats_of(r).get("prompt_tokens")),
    ("completion_tokens", lambda r: stats_of(r).get("completion_tokens")),
    ("cached_tokens", lambda r: stats_of(r).get("cached_tokens")),
    ("mcp_tool_ms", lambda r: stats_of(r).get("mcp_tool_ms")),
    ("llm_wall_ms", llm_wall_ms),
)


def compare(a_results, b_results, a_name, b_name):
    """Paired comparison on matching (pass, row) attempts; deltas are A minus B."""
    amap = {(r["pass"], r["row"]): r for r in a_results}
    bmap = {(r["pass"], r["row"]): r for r in b_results}
    keys = sorted(set(amap) | set(bmap))
    counts = {
        "paired_attempts": 0,
        "missing_in_one_arm": 0,
        "both_judged": 0,
        "a_correct_b_wrong": 0,
        "b_correct_a_wrong": 0,
        "both_correct": 0,
        "both_wrong": 0,
        "unjudged_in_pair": 0,
    }
    rows = []
    paired_answered = []
    for key in keys:
        a, b = amap.get(key), bmap.get(key)
        if a is None or b is None:
            counts["missing_in_one_arm"] += 1
            continue
        counts["paired_attempts"] += 1
        a_judged, b_judged = is_judged(a), is_judged(b)
        ac, bc = is_correct(a), is_correct(b)
        if a_judged and b_judged:
            counts["both_judged"] += 1
            if ac and bc:
                counts["both_correct"] += 1
            elif ac and not bc:
                counts["a_correct_b_wrong"] += 1
            elif bc and not ac:
                counts["b_correct_a_wrong"] += 1
            else:
                counts["both_wrong"] += 1
        else:
            counts["unjudged_in_pair"] += 1
        both_answered = is_answered(a) and is_answered(b)
        if both_answered:
            paired_answered.append((a, b))
        rows.append({
            "pass": key[0],
            "row": key[1],
            "a_correct": ac,
            "b_correct": bc,
            "a_judged": a_judged,
            "b_judged": b_judged,
            "a_error": a.get("error"),
            "b_error": b.get("error"),
            "a_ms": a.get("duration_ms"),
            "b_ms": b.get("duration_ms"),
            "both_answered": both_answered,
        })

    deltas = {}
    for name, getter in PAIRED_METRICS:
        # pair only when both sides have the metric
        pairs = [(getter(a), getter(b)) for a, b in paired_answered
                 if getter(a) is not None and getter(b) is not None]
        av = [x for x, _ in pairs]
        bv = [y for _, y in pairs]
        ad = [x - y for x, y in pairs]
        deltas[name] = {
            "n": len(pairs),
            "a_mean": round(mean(av), 2) if av else None,
            "b_mean": round(mean(bv), 2) if bv else None,
            "mean_delta": round(mean(ad), 2) if ad else None,
            "a_median": round(med(av), 2) if av else None,
            "b_median": round(med(bv), 2) if bv else None,
            "median_delta": round(med(ad), 2) if ad else None,
        }

    return {
        "a": a_name,
        "b": b_name,
        "delta_sign": "A_minus_B",
        "counts": counts,
        "paired_answered": len(paired_answered),
        "metric_deltas_on_both_answered": deltas,
        "rows": rows,
    }


def error_timeout_list(results):
    out = []
    for r in results:
        err = r.get("error")
        if err or not is_answered(r):
            out.append({
                "pass": r.get("pass"),
                "row": r.get("row"),
                "error": err,
                "timeout": is_timeout(err),
                "no_answer_no_error": not err and not is_answered(r),
                "duration_ms": r.get("duration_ms"),
                "judge_present": bool(r.get("judge")),
            })
    return out


def norm(s):
    return " ".join((s or "").strip().lower().split())


def judge_flags(results):
    """Deterministic spot-check flags on records whose judge/disposition looks off."""
    flags = []
    for r in results:
        reasons = []
        ans = r.get("answer") or ""
        gold = r.get("gold")
        j = r.get("judge")
        if has_judge_error(r):
            reasons.append("judge_error")
        if is_answered(r) and not j and not has_judge_error(r):
            reasons.append("answered_but_unjudged")
        if j and not is_answered(r):
            reasons.append("judged_without_answer")
        if is_answered(r) and r.get("error"):
            reasons.append("error_with_answer")
        if is_judged(r):
            c = bool(j.get("correct"))
            if c and not ans.strip():
                reasons.append("correct_but_empty_answer")
            if (not c) and gold is not None and norm(ans) == norm(str(gold)):
                reasons.append("marked_wrong_but_answer_equals_gold")
        if reasons:
            flags.append({
                "pass": r.get("pass"),
                "row": r.get("row"),
                "reasons": reasons,
                "judge_error": r.get("judge_error"),
                "judge_correct": (j or {}).get("correct") if j else None,
                "judge_explanation": (j or {}).get("explanation") if j else None,
                "answer_excerpt": ans[:120],
                "gold": str(gold)[:120] if gold is not None else None,
            })
    return flags


def fmt(v):
    return "-" if v is None else str(v)


def print_table(headers, rows):
    widths = [len(h) for h in headers]
    for r in rows:
        for i, c in enumerate(r):
            widths[i] = max(widths[i], len(str(c)))
    line = "  ".join(h.ljust(widths[i]) for i, h in enumerate(headers))
    print(line)
    print("  ".join("-" * widths[i] for i in range(len(headers))))
    for r in rows:
        print("  ".join(str(c).ljust(widths[i]) for i, c in enumerate(r)))


def main():
    if len(sys.argv) < 7 or len(sys.argv) > 8:
        raise SystemExit(
            "usage: analyze.py <base_p1.json> <pi070_p1.json> <super_p1.json> "
            "<super_p2.json> <pi070_p2.json> <base_p2.json> [out_summary.json]"
        )
    paths = sys.argv[1:7]
    out_path = sys.argv[7] if len(sys.argv) > 7 else None

    records = []  # flat list of results with arm/pass annotated
    models = {}
    per_file = {}
    for path, (arm, pass_no) in zip(paths, INPUT_ORDER):
        mid, results = load(path)
        models[f"{arm}_p{pass_no}"] = mid
        seen = set()
        annotated = []
        for r in results:
            row = r.get("row")
            if row in seen:
                raise SystemExit(f"{path}: duplicate row {row!r} in pass {pass_no}")
            seen.add(row)
            rr = dict(r)
            rr["arm"] = arm
            rr["pass"] = pass_no
            annotated.append(rr)
            records.append(rr)
        per_file[f"{arm}_p{pass_no}"] = annotated

    all_by_arm = {arm: [r for r in records if r["arm"] == arm] for arm in ARMS}

    arms_out = {}
    for arm in ARMS:
        pooled = all_by_arm[arm]
        per_pass = {
            f"p{p}": summarize([r for r in pooled if r["pass"] == p], f"{arm}_p{p}", p)
            for p in (1, 2)
        }
        arms_out[arm] = {
            "models": {f"p{p}": models[f"{arm}_p{p}"] for p in (1, 2)},
            "overall": summarize(pooled, arm),
            "per_pass": per_pass,
            "errors_timeouts": {
                f"p{p}": error_timeout_list([r for r in pooled if r["pass"] == p])
                for p in (1, 2)
            },
            "judge_flags": judge_flags(pooled),
        }

    comparisons = {}
    for a_name, b_name in COMPARISONS:
        key = f"{a_name}_vs_{b_name}"
        comparisons[key] = compare(
            all_by_arm[a_name], all_by_arm[b_name], a_name, b_name
        )

    out = {
        "inputs": {f"{arm}_p{p}": path for path, (arm, p) in zip(paths, INPUT_ORDER)},
        "models": models,
        "arms": arms_out,
        "comparisons": comparisons,
    }
    if out_path:
        with open(out_path, "w") as f:
            json.dump(out, f, indent=2)

    # ---- printed tables ----
    print("OVERALL (2 passes pooled per arm)")
    headers = ["arm", "n", "correct", "judged", "judge_err", "acc%", "answered", "ans_acc%",
               "errors", "timeouts", "med_ms", "mean_ms", "p90_ms", "mean_turns", "med_turns",
               "mean_tools", "mean_prompt", "mean_comp", "mean_cached", "mean_mcp_ms",
               "mean_llm_ms", "mean_tok/s"]
    rows = []
    for arm in ARMS:
        s = arms_out[arm]["overall"]
        rows.append([arm, s["n"], s["correct"], s["judged"], s["judge_errors"],
                     s["accuracy_pct"], s["answered"], s["answered_accuracy_pct"],
                     s["errors"], s["timeouts"], fmt(s["median_latency_ms"]),
                     fmt(s["mean_latency_ms"]), fmt(s["p90_latency_ms"]),
                     fmt(s["mean_turns"]), fmt(s["median_turns"]),
                     fmt(s["mean_tool_calls"]), fmt(s["mean_prompt_tokens"]),
                     fmt(s["mean_completion_tokens"]), fmt(s["mean_cached_tokens"]),
                     fmt(s["mean_mcp_tool_ms"]), fmt(s["mean_llm_wall_ms"]),
                     fmt(s["mean_output_tok_per_s_llm_wall"])])
    print_table(headers, rows)

    print("\nPER PASS")
    headers2 = ["arm", "pass", "n", "correct", "judged", "judge_err", "acc%", "answered",
                "ans_acc%", "errors", "timeouts", "med_ms", "mean_ms", "p90_ms",
                "mean_turns", "mean_tools", "mean_prompt", "mean_comp", "mean_cached",
                "mean_mcp_ms", "mean_llm_ms", "mean_tok/s"]
    rows2 = []
    for arm in ARMS:
        for p in (1, 2):
            s = arms_out[arm]["per_pass"][f"p{p}"]
            rows2.append([arm, p, s["n"], s["correct"], s["judged"], s["judge_errors"],
                          s["accuracy_pct"], s["answered"], s["answered_accuracy_pct"],
                          s["errors"], s["timeouts"], fmt(s["median_latency_ms"]),
                          fmt(s["mean_latency_ms"]), fmt(s["p90_latency_ms"]),
                          fmt(s["mean_turns"]), fmt(s["mean_tool_calls"]),
                          fmt(s["mean_prompt_tokens"]), fmt(s["mean_completion_tokens"]),
                          fmt(s["mean_cached_tokens"]), fmt(s["mean_mcp_tool_ms"]),
                          fmt(s["mean_llm_wall_ms"]), fmt(s["mean_output_tok_per_s_llm_wall"])])
    print_table(headers2, rows2)

    print("\nPAIRED COMPARISONS (A minus B, matched on pass+row)")
    for key, c in comparisons.items():
        cn = c["counts"]
        print(f"\n{c['a']} vs {c['b']}: paired={cn['paired_attempts']} both_judged={cn['both_judged']} "
              f"A_ok_B_wrong={cn['a_correct_b_wrong']} B_ok_A_wrong={cn['b_correct_a_wrong']} "
              f"both_ok={cn['both_correct']} both_wrong={cn['both_wrong']} "
              f"unjudged_pair={cn['unjudged_in_pair']} missing={cn['missing_in_one_arm']}")
        ph = ["metric", "n", "A_mean", "B_mean", "mean_delta", "A_med", "B_med", "med_delta"]
        pr = []
        for mname, md in c["metric_deltas_on_both_answered"].items():
            pr.append([mname, md["n"], fmt(md["a_mean"]), fmt(md["b_mean"]), fmt(md["mean_delta"]),
                       fmt(md["a_median"]), fmt(md["b_median"]), fmt(md["median_delta"])])
        print_table(ph, pr)

    print("\nERRORS / TIMEOUTS PER ARM PER PASS")
    any_err = False
    for arm in ARMS:
        for p in (1, 2):
            items = arms_out[arm]["errors_timeouts"][f"p{p}"]
            if items:
                any_err = True
                for it in items:
                    kind = "TIMEOUT" if it["timeout"] else ("NO_ANSWER" if it["no_answer_no_error"] else "ERROR")
                    print(f"{arm} p{p} row={it['row']} {kind} ms={fmt(it['duration_ms'])} error={it['error']!r}")
    if not any_err:
        print("(none)")

    print("\nJUDGE SPOT-CHECK FLAGS")
    any_flag = False
    for arm in ARMS:
        for fl in arms_out[arm]["judge_flags"]:
            any_flag = True
            print(f"{arm} p{fl['pass']} row={fl['row']} reasons={','.join(fl['reasons'])} "
                  f"judge_correct={fl['judge_correct']} judge_error={fl['judge_error']!r}")
    if not any_flag:
        print("(none)")


if __name__ == "__main__":
    main()
