#!/usr/bin/env python3
"""Analyze the dipsearch Qwen4-35B-A3B L4 eval: built-in MTP vs DFlash2 drafter.

Usage:
    analyze.py <mtp_p1.json> <dflash2_p1.json> <dflash2_p2.json> <mtp_p2.json> <out_summary.json>
    analyze.py --help

Input files follow the bench/frames.mjs schema:
    {"models": {"<model-id>": {"results": [
        {"row", "reasoning_types", "problem", "gold", "answer", "trace",
         "stats": {"turns", "tool_calls", "mcp_tool_ms", "prompt_tokens",
                   "completion_tokens", "cached_tokens"},
         "duration_ms", "error", "judge": {"correct", "explanation"}, "judge_error"?}
    ]}}}

Definitions:
- answered: no error and non-empty (after strip) answer.
- timeout: error matches /timeout|aborted/i.
- judge_error: record carries a truthy judge_error; excluded from correctness
  numerator/denominator (even when frames.mjs also stored judge.correct=false),
  still included in answered/latency stats.
- judged: record has a judge object and no judge_error.
- accuracy_pct = correct / (n - judge_errors); answered_accuracy_pct =
  correct / judged.
- llm_wall_ms = duration_ms - stats.mcp_tool_ms (mcp_tool_ms treated as 0 if
  missing); latency excluding mcp time uses the same values.
- effective_llm_tok_s = sum(completion_tokens) / sum(llm_wall_ms) * 1000 over
  answered attempts.
- Delta signs in paired comparisons are (DFlash2 - MTP): positive means DFlash2
  is slower/larger. Pooled arms are p1+p2 (48 attempts each); pass pairs use
  the matching row on the same pass.

Outputs: JSON summary to <out_summary.json> and printed to stdout, plus a
per-row TSV table. Stdlib only.
"""

import difflib
import json
import re
import statistics
import sys

USAGE = __doc__.split("\n\n")[1] if __doc__ else ""

TIMEOUT_RE = re.compile(r"timeout|aborted", re.I)
WS_RE = re.compile(r"\s+")
PASS_NAMES = ("p1", "p2")


def load(path):
    """Load one frames.mjs result file; return (model_id, {row: result})."""
    with open(path) as f:
        d = json.load(f)
    models = d.get("models", {})
    if len(models) != 1:
        raise SystemExit(f"{path}: expected one model, got {list(models)}")
    mid = next(iter(models))
    by_row = {}
    for r in models[mid].get("results", []):
        by_row[r["row"]] = r
    return mid, by_row


def med(xs):
    return statistics.median(xs) if xs else None


def p90(xs):
    if not xs:
        return None
    s = sorted(xs)
    return s[min(len(s) - 1, int(0.9 * (len(s) - 1)))]


def rnd(x, nd=1):
    return round(x, nd) if x is not None else None


def answer_text(r):
    return (r.get("answer") or "") if r else ""


def is_answered(r):
    return bool(r) and not r.get("error") and bool(answer_text(r).strip())


def is_timeout(r):
    return bool(r) and bool(TIMEOUT_RE.search(r.get("error") or ""))


def is_judge_error(r):
    return bool(r) and bool(r.get("judge_error"))


def is_judged(r):
    return bool(r) and isinstance(r.get("judge"), dict) and not is_judge_error(r)


def is_correct(r):
    return is_judged(r) and bool(r["judge"].get("correct"))


def stats_of(r):
    return (r or {}).get("stats") or {}


def duration_ms(r):
    return (r or {}).get("duration_ms")


def mcp_ms(r):
    return stats_of(r).get("mcp_tool_ms") or 0


def llm_wall_ms(r):
    d = duration_ms(r)
    return None if d is None else d - mcp_ms(r)


def norm_text(s):
    return WS_RE.sub(" ", (s or "").strip())


def summarize(results):
    """Aggregate stats for a list of result records."""
    answered = [r for r in results if is_answered(r)]
    timeouts = sum(1 for r in results if is_timeout(r))
    judge_errors = sum(1 for r in results if is_judge_error(r))
    judged = [r for r in results if is_judged(r)]
    correct = sum(1 for r in judged if r["judge"].get("correct"))
    denom = len(results) - judge_errors

    lat = [duration_ms(r) for r in answered if duration_ms(r) is not None]
    walls = [llm_wall_ms(r) for r in answered if llm_wall_ms(r) is not None]
    turns = [stats_of(r).get("turns", 0) for r in answered]
    tools = [stats_of(r).get("tool_calls", 0) for r in answered]
    mcp = [mcp_ms(r) for r in answered]
    ptok = [stats_of(r).get("prompt_tokens", 0) for r in answered]
    ctok = [stats_of(r).get("completion_tokens", 0) for r in answered]
    cacc = [stats_of(r).get("cached_tokens", 0) for r in answered]

    sum_wall_ms = sum(walls)
    sum_comp = sum(ctok)
    eff_tok_s = (sum_comp / (sum_wall_ms / 1000.0)) if sum_wall_ms > 0 else None

    return {
        "n": len(results),
        "answered": len(answered),
        "errors": len(results) - len(answered),
        "timeouts": timeouts,
        "judge_errors": judge_errors,
        "judged": len(judged),
        "correct": correct,
        "accuracy_pct": rnd(100.0 * correct / denom) if denom > 0 else None,
        "answered_accuracy_pct": rnd(100.0 * correct / len(judged)) if judged else None,
        "median_latency_ms": rnd(med(lat)),
        "mean_latency_ms": rnd(statistics.mean(lat)) if lat else None,
        "p90_latency_ms": rnd(p90(lat)),
        "mean_turns": rnd(statistics.mean(turns), 2) if turns else None,
        "median_turns": rnd(med(turns)),
        "mean_tool_calls": rnd(statistics.mean(tools), 2) if tools else None,
        "mean_prompt_tokens": rnd(statistics.mean(ptok)) if ptok else None,
        "mean_completion_tokens": rnd(statistics.mean(ctok)) if ctok else None,
        "mean_cached_tokens": rnd(statistics.mean(cacc)) if cacc else None,
        "mean_mcp_tool_ms": rnd(statistics.mean(mcp)) if mcp else None,
        "mean_llm_wall_ms": rnd(statistics.mean(walls)) if walls else None,
        "median_llm_wall_ms": rnd(med(walls)),
        "effective_llm_tok_s": rnd(eff_tok_s),
        "mean_latency_excl_mcp_ms": rnd(statistics.mean(walls)) if walls else None,
        "median_latency_excl_mcp_ms": rnd(med(walls)),
        "mean_completion_tokens_per_s": rnd(eff_tok_s),
    }


def paired_metrics_pairs(mtp_map, df_map):
    """Return list of (key, mtp_rec, df_rec) where both answered with no error."""
    pairs = []
    for row in sorted(set(mtp_map) & set(df_map), key=str):
        m, d = mtp_map[row], df_map[row]
        if is_answered(m) and is_answered(d):
            pairs.append(((row,), m, d))
    return pairs


def paired_comparison(pairs):
    """Delta metrics on paired answered attempts (delta = dflash2 - mtp)."""
    out = {}
    for metric, fn in (
        ("duration_ms", duration_ms),
        ("llm_wall_ms", llm_wall_ms),
        ("turns", lambda r: stats_of(r).get("turns", 0)),
        ("tool_calls", lambda r: stats_of(r).get("tool_calls", 0)),
        ("completion_tokens", lambda r: stats_of(r).get("completion_tokens", 0)),
        ("prompt_tokens", lambda r: stats_of(r).get("prompt_tokens", 0)),
    ):
        deltas = []
        for _, m, d in pairs:
            mv, dv = fn(m), fn(d)
            if mv is None or dv is None:
                continue
            deltas.append(dv - mv)
        faster = sum(1 for x in deltas if x < 0)
        slower = sum(1 for x in deltas if x > 0)
        same = sum(1 for x in deltas if x == 0)
        out[metric] = {
            "n": len(deltas),
            "mean_delta": rnd(statistics.mean(deltas), 1) if deltas else None,
            "median_delta": rnd(med(deltas), 1),
            "faster": faster,
            "slower": slower,
            "same": same,
            "deltas": deltas,
        }
    return out


def strip_deltas(cmp_block):
    """Drop raw delta lists when serializing."""
    return {k: {kk: vv for kk, vv in v.items() if kk != "deltas"} for k, v in cmp_block.items()}


def text_consistency(records_a, records_b):
    """Compare answer text for key-matched records.

    records_a/b are maps keyed by comparable key. Only pairs where both sides
    are answered (non-empty, no error) count in n_pairs; timeout counts are
    over all matched keys regardless of answered status.
    """
    keys = [k for k in sorted(set(records_a) & set(records_b), key=str)]
    n_pairs = 0
    exact = 0
    norm = 0
    ratios = []
    one_timeout = 0
    both_timeout = 0
    for k in keys:
        a, b = records_a[k], records_b[k]
        ta, tb = is_timeout(a), is_timeout(b)
        if ta and tb:
            both_timeout += 1
        elif ta or tb:
            one_timeout += 1
        if not (is_answered(a) and is_answered(b)):
            continue
        n_pairs += 1
        sa, sb = answer_text(a), answer_text(b)
        if sa == sb:
            exact += 1
            norm += 1
        else:
            if norm_text(sa) == norm_text(sb):
                norm += 1
            ratios.append(difflib.SequenceMatcher(None, sa, sb).ratio())
    return {
        "n_matched": len(keys),
        "n_pairs": n_pairs,
        "exact_equal": exact,
        "exact_equal_pct": rnd(100.0 * exact / n_pairs) if n_pairs else None,
        "normalized_equal": norm,
        "normalized_equal_pct": rnd(100.0 * norm / n_pairs) if n_pairs else None,
        "mean_char_ratio_nonexact": rnd(statistics.mean(ratios), 3) if ratios else None,
        "n_nonexact_ratio": len(ratios),
        "one_timed_out": one_timeout,
        "both_timed_out": both_timeout,
        "any_timed_out": one_timeout + both_timeout,
    }


def evaluate_judge(rec):
    """Return 'correct', 'wrong', or 'unjudged' (missing judge or judge_error)."""
    if not is_judged(rec):
        return "unjudged"
    return "correct" if rec["judge"].get("correct") else "wrong"


def discordant_table(pairs):
    """Pooled correctness combinations (base=MTP vs dflash2)."""
    combos = {
        "both_correct": 0,
        "base_only": 0,
        "dflash2_only": 0,
        "both_wrong": 0,
    }
    discordant = []
    unjudged = []
    for row, pas, m, d in pairs:
        me, de = evaluate_judge(m), evaluate_judge(d)
        if me == "unjudged" or de == "unjudged":
            unjudged.append({
                "row": row, "pass": pas,
                "base_judge_error": m.get("judge_error"),
                "dflash2_judge_error": d.get("judge_error"),
                "base_error": m.get("error"),
                "dflash2_error": d.get("error"),
                "base_judged": me != "unjudged",
                "dflash2_judged": de != "unjudged",
            })
            continue
        mc, dc = me == "correct", de == "correct"
        if mc and dc:
            combos["both_correct"] += 1
        elif mc and not dc:
            combos["base_only"] += 1
            discordant.append({
                "row": row, "pass": pas,
                "base_correct": True, "dflash2_correct": False,
                "base_explanation": (m.get("judge") or {}).get("explanation", ""),
                "dflash2_explanation": (d.get("judge") or {}).get("explanation", ""),
            })
        elif not mc and dc:
            combos["dflash2_only"] += 1
            discordant.append({
                "row": row, "pass": pas,
                "base_correct": False, "dflash2_correct": True,
                "base_explanation": (m.get("judge") or {}).get("explanation", ""),
                "dflash2_explanation": (d.get("judge") or {}).get("explanation", ""),
            })
        else:
            combos["both_wrong"] += 1
    combos["n_pairs"] = len(pairs)
    combos["unjudged_pairs"] = len(unjudged)
    return combos, discordant, unjudged


def build_pairs(mtp_passes, df_passes, passes):
    """Return paired attempt list of (row, pass, mtp_rec, df_rec) for given passes."""
    out = []
    for p in passes:
        mm, dm = mtp_passes[p], df_passes[p]
        for row in sorted(set(mm) & set(dm), key=str):
            out.append((row, p, mm[row], dm[row]))
    return out


def answered_pairs(records):
    return [
        ((row, pas), m, d)
        for row, pas, m, d in records
        if is_answered(m) and is_answered(d)
    ]


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if not argv or argv[0] in ("-h", "--help"):
        print(USAGE.strip())
        return 0
    if len(argv) != 5:
        raise SystemExit(
            "usage: analyze.py <mtp_p1.json> <dflash2_p1.json> "
            "<dflash2_p2.json> <mtp_p2.json> <out_summary.json>"
        )
    mtp_p1_path, df_p1_path, df_p2_path, mtp_p2_path, out_path = argv

    mtp_id_p1, mtp_p1 = load(mtp_p1_path)
    df_id_p1, df_p1 = load(df_p1_path)
    df_id_p2, df_p2 = load(df_p2_path)
    mtp_id_p2, mtp_p2 = load(mtp_p2_path)

    mtp_passes = {"p1": mtp_p1, "p2": mtp_p2}
    df_passes = {"p1": df_p1, "p2": df_p2}

    # Per-pass stats for all 4 files.
    per_pass = {
        "mtp_p1": {"model": mtp_id_p1, "file": mtp_p1_path, **summarize(list(mtp_p1.values()))},
        "dflash2_p1": {"model": df_id_p1, "file": df_p1_path, **summarize(list(df_p1.values()))},
        "dflash2_p2": {"model": df_id_p2, "file": df_p2_path, **summarize(list(df_p2.values()))},
        "mtp_p2": {"model": mtp_id_p2, "file": mtp_p2_path, **summarize(list(mtp_p2.values()))},
    }

    # Per-arm pooled 48-attempt stats.
    mtp_all = list(mtp_p1.values()) + list(mtp_p2.values())
    df_all = list(df_p1.values()) + list(df_p2.values())
    pooled = {
        "mtp": {"model": mtp_id_p1, **summarize(mtp_all)},
        "dflash2": {"model": df_id_p1, **summarize(df_all)},
    }
    pooled["delta"] = {
        k: (rnd(pooled["dflash2"][k] - pooled["mtp"][k], 2)
            if isinstance(pooled["dflash2"].get(k), (int, float))
            and isinstance(pooled["mtp"].get(k), (int, float)) else None)
        for k in ("correct", "accuracy_pct", "answered_accuracy_pct",
                  "median_latency_ms", "mean_latency_ms", "p90_latency_ms",
                  "mean_turns", "mean_tool_calls", "mean_prompt_tokens",
                  "mean_completion_tokens", "mean_llm_wall_ms",
                  "effective_llm_tok_s", "errors", "timeouts",
                  "judge_errors")
    }

    # Paired comparisons: p1, p2, pooled (delta = dflash2 - mtp).
    cmp_p1 = paired_comparison(paired_metrics_pairs(mtp_p1, df_p1))
    cmp_p2 = paired_comparison(paired_metrics_pairs(mtp_p2, df_p2))
    pooled_answered = answered_pairs(build_pairs(mtp_passes, df_passes, PASS_NAMES))
    cmp_pooled = paired_comparison(pooled_answered)
    paired_comparison_out = {
        "p1": strip_deltas(cmp_p1),
        "p2": strip_deltas(cmp_p2),
        "pooled": strip_deltas(cmp_pooled),
    }

    # Verbatim answer consistency.
    consistency = {
        "mtp_p1_vs_mtp_p2": text_consistency(mtp_p1, mtp_p2),
        "dflash2_p1_vs_dflash2_p2": text_consistency(df_p1, df_p2),
        "mtp_p1_vs_dflash2_p1": text_consistency(mtp_p1, df_p1),
        "mtp_p2_vs_dflash2_p2": text_consistency(mtp_p2, df_p2),
        "pooled_cross_arm": text_consistency(
            {(p, row): rec for p in PASS_NAMES for row, rec in mtp_passes[p].items()},
            {(p, row): rec for p in PASS_NAMES for row, rec in df_passes[p].items()},
        ),
    }

    # Discordant judge table over pooled 48 paired attempts.
    pooled_all = build_pairs(mtp_passes, df_passes, PASS_NAMES)
    combos, discordant, unjudged = discordant_table(pooled_all)

    summary = {
        "models": {"mtp": mtp_id_p1, "dflash2": df_id_p1},
        "inputs": {
            "mtp_p1": mtp_p1_path, "dflash2_p1": df_p1_path,
            "dflash2_p2": df_p2_path, "mtp_p2": mtp_p2_path,
        },
        "per_pass": per_pass,
        "pooled": pooled,
        "paired_comparison": paired_comparison_out,
        "text_consistency": consistency,
        "judge_table": {
            "combinations": combos,
            "discordant": discordant,
            "unjudged": unjudged,
        },
    }

    with open(out_path, "w") as f:
        json.dump(summary, f, indent=2)

    # ---- stdout ----
    print("=== Per-pass stats ===")
    print(json.dumps(per_pass, indent=2))
    print("\n=== Pooled 48-attempt stats ===")
    print(json.dumps(pooled, indent=2))
    print("\n=== Paired comparisons (delta = dflash2 - mtp, answered pairs) ===")
    print(json.dumps(paired_comparison_out, indent=2))
    print("\n=== Answer-text consistency ===")
    print(json.dumps(consistency, indent=2))
    print("\n=== Judge table (pooled paired attempts) ===")
    print(json.dumps(summary["judge_table"], indent=2))

    # Per-row TSV.
    print("\n=== Per-row table ===")
    cols = [
        "row",
        "mtp_p1_ok", "dflash2_p1_ok", "mtp_p2_ok", "dflash2_p2_ok",
        "mtp_p1_s", "dflash2_p1_s", "mtp_p2_s", "dflash2_p2_s",
        "mtp_p1_turns", "dflash2_p1_turns", "mtp_p2_turns", "dflash2_p2_turns",
        "mtp_p1_comp", "dflash2_p1_comp", "mtp_p2_comp", "dflash2_p2_comp",
        "exact_match_p1", "exact_match_p2",
    ]
    print("\t".join(cols))

    def ok_cell(rec):
        if rec is None:
            return "-"
        if is_judge_error(rec):
            return "je"
        if not is_judged(rec):
            return "-"
        return "T" if rec["judge"].get("correct") else "F"

    def sec_cell(rec):
        if rec is None:
            return "-"
        if is_answered(rec) and duration_ms(rec) is not None:
            return str(round(duration_ms(rec) / 1000))
        if is_timeout(rec):
            return "TO"
        return "ERR" if rec.get("error") else "-"

    def val_cell(rec, key, default=None):
        if rec is None:
            return "-"
        v = stats_of(rec).get(key, default)
        return "-" if v is None else str(v)

    def exact_cell(a, b):
        if is_answered(a) and is_answered(b):
            return "T" if answer_text(a) == answer_text(b) else "F"
        return "-"

    all_rows = sorted(
        set(mtp_p1) | set(df_p1) | set(mtp_p2) | set(df_p2), key=str
    )
    for row in all_rows:
        m1, d1 = mtp_p1.get(row), df_p1.get(row)
        d2, m2 = df_p2.get(row), mtp_p2.get(row)
        cells = [
            str(row),
            ok_cell(m1), ok_cell(d1), ok_cell(m2), ok_cell(d2),
            sec_cell(m1), sec_cell(d1), sec_cell(m2), sec_cell(d2),
            val_cell(m1, "turns"), val_cell(d1, "turns"),
            val_cell(m2, "turns"), val_cell(d2, "turns"),
            val_cell(m1, "completion_tokens"), val_cell(d1, "completion_tokens"),
            val_cell(m2, "completion_tokens"), val_cell(d2, "completion_tokens"),
            exact_cell(m1, d1), exact_cell(m2, d2),
        ]
        print("\t".join(cells))
    return 0


if __name__ == "__main__":
    sys.exit(main())
