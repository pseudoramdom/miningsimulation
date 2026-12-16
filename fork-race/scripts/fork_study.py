#!/usr/bin/env python3
import argparse
import concurrent.futures
import copy
import csv
import functools
import hashlib
import json
import math
from pathlib import Path
import re
import statistics
import subprocess
import threading
import time

import fork_sweep as sweep
import fork_reporting as reporting


ROOT = sweep.ROOT
SOURCES = (*sweep.ENGINE_SOURCES, "scripts/fork_sweep.py", "scripts/fork_study.py", "scripts/fork_reporting.py")
PRIMARY = "added_persistence_incentive_blocks_vs_headers"
COMPARISONS = set(reporting.WEIGHTS)
NONZERO_COUNTS = {
    "target_reward_difference": "nonzero_reward_trials",
    "target_new_reward_difference": "nonzero_new_reward_trials",
    "target_value_difference": "nonzero_value_trials",
    "marginal_share_incentive": "nonzero_marginal_trials",
}
MIN_CHANGES = 30
T_CRITICAL = (None, 12.706204736, 4.302652730, 3.182446305, 2.776445105,
              2.570581836, 2.446911851, 2.364624252, 2.306004135, 2.262157163,
              2.228138852, 2.200985160, 2.178812830, 2.160368656, 2.144786688,
              2.131449546, 2.119905299, 2.109815578, 2.100922040, 2.093024054,
              2.085963447, 2.079613845, 2.073873068, 2.068657610, 2.063898562,
              2.059538553, 2.055529439, 2.051830516, 2.048407142, 2.045229642)


@functools.lru_cache(maxsize=4096)
def exact_binomial(k, n):
    """Two-sided 95% Clopper-Pearson limits for k changes in n independent trials."""
    if type(k) is not int or type(n) is not int or n <= 0 or not 0 <= k <= n:
        raise ValueError("Use integer counts with 0 <= k <= n and n > 0")
    alpha = 0.025
    if k == 0:
        return 0.0, -math.expm1(math.log(alpha) / n)
    if k == n:
        return math.exp(math.log(alpha) / n), 1.0

    r = min(k, n - k)
    if r < 100:
        log_choose = math.fsum(math.log((n - i) / (i + 1)) for i in range(r))
    else:
        log_choose = math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)

    def lower(hits):
        # Invert P(X >= hits) on the side of the mode where the terms decrease.
        lo, hi = 0.0, hits / n
        for _ in range(60):
            p = (lo + hi) / 2
            if p == lo or p == hi:
                break
            term = math.exp(log_choose + hits * math.log(p) + (n - hits) * math.log1p(-p))
            tail = term
            odds = p / (1 - p)
            for i in range(hits, n):
                if tail >= alpha or term <= tail * 1e-16:
                    break
                term *= (n - i) / (i + 1) * odds
                tail += term
            if tail < alpha:
                lo = p
            else:
                hi = p
        return (lo + hi) / 2

    return lower(k), 1 - lower(n - k)


def read_json(path):
    return json.loads(path.read_text(), parse_constant=sweep.reject_constant)


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, allow_nan=False, indent=2) + "\n")
    temporary.replace(path)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def validate_spec(payload):
    if not isinstance(payload, dict):
        raise ValueError("Study configuration must be an object")
    allowed = {"study", "seeds", "trials_per_seed", "workers", "trace_differences", "conditions", "analysis_plan", "condition_contrasts"}
    if set(payload) - allowed:
        raise ValueError("Unknown study options: " + ", ".join(sorted(set(payload) - allowed)))
    spec = copy.deepcopy(payload)
    if not isinstance(spec.get("study"), str) or not spec["study"].strip():
        raise ValueError("study must be a non-empty name")
    seeds = spec.get("seeds")
    if not isinstance(seeds, list) or not 2 <= len(seeds) <= 30:
        raise ValueError("Use 2 to 30 explicitly selected seeds")
    spec["seeds"] = [sweep.validate_payload({"seed": seed, "runs": 1})["seed"] for seed in seeds]
    if len(set(spec["seeds"])) != len(seeds):
        raise ValueError("Study seeds must be distinct")
    spec["trials_per_seed"] = sweep.integer(spec.get("trials_per_seed"), "trials_per_seed", 2, 1_000_000)
    spec["workers"] = sweep.integer(spec.get("workers", 2), "workers", 1, 8)
    spec["trace_differences"] = sweep.integer(spec.get("trace_differences", 0), "trace_differences", 0, 100)
    spec.setdefault("analysis_plan", {})
    if not isinstance(spec["analysis_plan"], dict):
        raise ValueError("analysis_plan must be an object")
    conditions = spec.get("conditions")
    if not isinstance(conditions, list) or not 1 <= len(conditions) <= 128:
        raise ValueError("Use 1 to 128 study conditions")
    ids = set()
    for condition in conditions:
        if not isinstance(condition, dict) or set(condition) - {"id", "label", "config", "batch_trials"}:
            raise ValueError("Each condition requires id, label, and config")
        name = condition.get("id")
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", name) or name in ids:
            raise ValueError("Condition IDs must be unique lowercase file-safe names")
        ids.add(name)
        if not isinstance(condition.get("label"), str) or not condition["label"].strip():
            raise ValueError("Each condition needs a non-empty label")
        config = condition.get("config")
        if not isinstance(config, dict):
            raise ValueError("Each condition needs a configuration object")
        if "trialOffset" in config:
            raise ValueError("The study assigns trial offsets when splitting a seed into batches")
        condition["config"] = sweep.validate_payload({**config, "runs": 1, "seed": spec["seeds"][0]})
        if "batch_trials" in condition:
            condition["batch_trials"] = sweep.integer(condition["batch_trials"], "batch_trials", 1, 1_000_000)
        if len(sweep.scenarios(condition["config"])) != 1:
            raise ValueError("Study conditions must each describe exactly one scenario")
    spec.setdefault("condition_contrasts", [])
    contrasts = spec["condition_contrasts"]
    if not isinstance(contrasts, list) or len(contrasts) > 128:
        raise ValueError("Use at most 128 condition contrasts")
    by_id = {condition["id"]: condition["config"] for condition in conditions}
    contrast_ids = set()
    for contrast in contrasts:
        if not isinstance(contrast, dict) or set(contrast) != {"id", "label", "positive", "negative", "comparison"}:
            raise ValueError("Each condition contrast requires id, label, positive, negative, and comparison")
        name = contrast["id"]
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", name) or name in contrast_ids:
            raise ValueError("Condition contrast IDs must be unique lowercase file-safe names")
        contrast_ids.add(name)
        if not isinstance(contrast["label"], str) or not contrast["label"].strip():
            raise ValueError("Each condition contrast needs a non-empty label")
        positive, negative = contrast["positive"], contrast["negative"]
        if (not isinstance(positive, str) or not isinstance(negative, str)
                or positive not in by_id or negative not in by_id or positive == negative):
            raise ValueError("Condition contrasts must name two distinct existing conditions")
        if not isinstance(contrast["comparison"], str) or contrast["comparison"] not in COMPARISONS:
            raise ValueError("Condition contrast names an unknown engine comparison")
        p, n = by_id[positive], by_id[negative]
        if (p["horizonSeconds"] != n["horizonSeconds"] or p["publicChildMs"] != n["publicChildMs"]
                or sweep.scenarios(p)[0]["miners"] != sweep.scenarios(n)[0]["miners"]):
            raise ValueError("Paired condition contrasts require identical miner shares, discovery horizons and scripted discoveries")
    return spec


def plan_jobs(spec):
    jobs = []
    for seed in spec["seeds"]:
        for condition in spec["conditions"]:
            config = condition["config"]
            cost = sweep.trial_work_score(config, config["networkModels"][0])
            size = min(spec["trials_per_seed"], condition.get("batch_trials", 1_000_000), math.floor(sweep.MAX_WORK_SCORE / cost))
            if size >= 10_000:
                size = size // 10_000 * 10_000
            if size < 1:
                raise ValueError("A condition exceeds the work limit even for one trial")
            for offset in range(0, spec["trials_per_seed"], size):
                batch = sweep.validate_payload({**config, "runs": min(size, spec["trials_per_seed"] - offset), "seed": seed})
                jobs.append({"id": f'{condition["id"]}-{seed}-{offset:07d}', "condition": condition["id"],
                             "seed": seed, "trial_offset": offset, "config": batch})
    return jobs


def prepare(spec, directory):
    spec = validate_spec(spec)
    directory = Path(directory)
    if directory.exists() and any(directory.iterdir()):
        raise ValueError("Study output directory must be empty; use run to resume an existing study")
    jobs = plan_jobs(spec)
    sweep.ensure_binary()
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip()
    manifest = {"schema_version": 1, "experiment": "fork-race-study", "spec": spec,
                "repo": str(ROOT), "git_commit": commit, "git_dirty": bool(dirty),
                "source_sha256": {name: digest(ROOT / name) for name in SOURCES},
                "binary_sha256": digest(sweep.BINARY_PATH), "jobs": jobs,
                "inference": {"primary_comparison": PRIMARY,
                              "paired_ci": "mean +/- 1.96 pooled paired standard errors",
                              "nonzero_ci": "Two-sided 95% Clopper-Pearson for the frequency of nonzero differences only",
                              "sparse_gaps": "Withhold paired and seed intervals for direct gaps below 30 nonzero trials",
                              "sparse_contrasts": "Withhold seed intervals if both component gaps are sparse or seed differences are constant",
                              "seed_ci": "Student t interval over equally sized master-seed means; chunks are not replicates",
                              "reward_share_ci": "Ratio of pooled rewards; delta-method interval from joint case moments. Arithmetic seed-ratio intervals are omitted",
                              "matched_outcomes": "Convergence differences use trials converging in both cases; resolved-only stale differences use trials resolved in both",
                              "condition_contrasts": "Positive minus negative condition, paired by master seed; Student t interval over seed differences, no trial-level covariance estimate",
                              "conditional_metrics": "Seed intervals omitted when contributing counts differ or are zero",
                              "stopping_rule": "Complete the frozen job list; trace limits do not stop sampling",
                              "scope": "Conditional supplied-fork model, immediate publication, fixed difficulty"}}
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "raw").mkdir(exist_ok=True)
    write_json(directory / "manifest.json", manifest)
    return manifest


def verify_manifest(manifest):
    if manifest.get("schema_version") != 1 or manifest.get("experiment") != "fork-race-study":
        raise ValueError("Unsupported study manifest")
    spec = validate_spec(manifest["spec"])
    if spec != manifest["spec"] or plan_jobs(spec) != manifest["jobs"]:
        raise ValueError("Manifest job plan does not match the frozen specification")
    if Path(manifest["repo"]) != ROOT:
        raise ValueError("Run this study from its recorded repository checkout")
    for name in SOURCES:
        if digest(ROOT / name) != manifest["source_sha256"].get(name):
            raise ValueError(f"Study source changed: {name}; prepare a separate study for changed code")
    if digest(sweep.BINARY_PATH) != manifest["binary_sha256"]:
        raise ValueError("Study binary changed; restore it or prepare a separate study")


def pool_moments(items):
    contributing = [item for item in items if item["count"]]
    count = sum(item["count"] for item in contributing)
    if not count:
        return {"count": 0, "mean": None, "se": None, "ci95": None}
    mean = math.fsum(item["count"] * item["mean"] for item in contributing) / count
    m2 = math.fsum((item["se"] or 0) ** 2 * item["count"] * (item["count"] - 1)
                   + item["count"] * (item["mean"] - mean) ** 2 for item in contributing)
    se = math.sqrt(max(0, m2) / (count * (count - 1))) if count > 1 else None
    return {"count": count, "mean": mean, "se": se,
            "ci95": [mean - 1.96 * se, mean + 1.96 * se] if se is not None else None}


def seed_interval(pooled, items):
    counts = {item["count"] for item in items}
    result = dict(pooled, seed_mean_ci95=None, seed_mean_se=None)
    if len(counts) != 1 or 0 in counts or not 2 <= len(items) <= 30:
        return result
    means = [item["mean"] for item in items]
    se = statistics.stdev(means) / math.sqrt(len(means))
    critical = T_CRITICAL[len(means) - 1]
    result.update(seed_mean_se=se, seed_mean_ci95=[pooled["mean"] - critical * se, pooled["mean"] + critical * se],
                  positive_seed_means=sum(value > 1e-15 for value in means),
                  negative_seed_means=sum(value < -1e-15 for value in means),
                  zero_seed_means=sum(abs(value) <= 1e-15 for value in means))
    return result


def pool_rates(items):
    count = sum(item["count"] for item in items)
    successes = sum(item["successes"] for item in items)
    if not count:
        return {"count": 0, "successes": 0, "probability": None, "ci95": None}
    p = successes / count
    z2 = 1.96 ** 2
    denominator = 1 + z2 / count
    center = (p + z2 / (2 * count)) / denominator
    width = 1.96 * math.sqrt(p * (1 - p) / count + z2 / (4 * count * count)) / denominator
    return {"count": count, "successes": successes, "probability": p,
            "ci95": [max(0, center - width), min(1, center + width)]}


def merge_results(batches, with_seed_intervals=False):
    def moments(items):
        pooled = pool_moments(items)
        return seed_interval(pooled, items) if with_seed_intervals else pooled

    comparisons = []
    names = [item["name"] for item in batches[0]["comparisons"]]
    if any([item["name"] for item in batch["comparisons"]] != names for batch in batches):
        raise ValueError("Comparison schemas differ between batches")
    for index, name in enumerate(names):
        items = [batch["comparisons"][index] for batch in batches]
        row = {"name": name}
        for metric, counter in NONZERO_COUNTS.items():
            gaps = [item[metric] for item in items]
            gap = moments(gaps)
            for key in ("positive_trials", "negative_trials"):
                gap[key] = sum(item[key] for item in gaps)
            for key in ("positive_sum", "negative_sum"):
                gap[key] = math.fsum(item[key] for item in gaps)
            changed = gap["positive_trials"] + gap["negative_trials"]
            gap["nonzero_probability"] = changed / gap["count"]
            gap["nonzero_ci95"] = list(exact_binomial(changed, gap["count"]))
            if changed < MIN_CHANGES:
                gap["ci95"] = None
                if with_seed_intervals:
                    gap["seed_mean_ci95"] = None
            row[metric] = gap
            row[counter] = changed
        comparisons.append(row)
    cases = []
    for case in batches[0]["cases"]:
        items = [next(item["metrics"] for item in batch["cases"] if (item["relay"], item["policy"]) == (case["relay"], case["policy"])) for batch in batches]
        metrics = {}
        for key, metric in items[0].items():
            if key in reporting.CASE_SHARE_FIELDS:
                continue
            values = [item[key] for item in items]
            metrics[key] = pool_rates(values) if "successes" in metric else moments(values)
        cases.append({"relay": case["relay"], "policy": case["policy"], "metrics": metrics})
    pairs = []
    for name in reporting.PAIR_WEIGHTS:
        items = [next(pair for pair in batch["paired_outcomes"] if pair["name"] == name) for batch in batches]
        pairs.append({"name": name,
                      **{key: sum(item[key] for item in items) for key in reporting.PAIR_COUNTS},
                      **{key: moments([item[key] for item in items]) for key in reporting.PAIR_METRICS}})
    result = {"trials": sum(batch["trials"] for batch in batches), "comparisons": comparisons, "cases": cases,
              "paired_outcomes": pairs,
              **{key: reporting.pool_joint([batch[key] for batch in batches]) for key in reporting.JOINT_FIELDS}}
    grouped = {name: {"name": name, **dict.fromkeys(reporting.GROUP_FIELDS, 0)} for name in reporting.GROUP_NAMES}
    for batch in batches:
        for group in batch["displacement_groups"]:
            totals = grouped[group["name"]]
            for field in reporting.GROUP_FIELDS:
                totals[field] += group[field]
    result["displacement_groups"] = list(grouped.values())
    reporting.apply_shares(result)
    return result


def engine_config(config):
    return {"hashrates_pct": sweep.scenarios(config)[0]["miners"], "initial_deficit": config["initialDeficit"],
            "public_child_ms": config["publicChildMs"], "job_switch_ms": config["jobSwitchMs"],
            "submit_delay_ms": config["submitDelayMs"],
            "tie_policy": config["tiePolicy"], "first_seen": config["firstSeen"],
            "block_reward": config["blockReward"],
            "skip_equal_work_fetch": config["skipEqualWorkFetch"],
            "fetch_miners": config["relayMiners"] if config["fetchMiners"] is None else config["fetchMiners"],
            "serve_miners": config["relayMiners"] if config["serveMiners"] is None else config["serveMiners"],
            "network_model": config["networkModels"][0], "peer_links": config["peerLinks"],
            "stale_source_peers": config["staleSourcePeers"],
            "cached_miners": config["cachedMiners"], "relay_miners": config["relayMiners"],
            "private_miners": config["privateMiners"], "private_propagation_ms": config["privatePropagationMs"],
            "horizon_ms": config["horizonSeconds"] * 1000, "propagation_ms": config["propagationMs"],
            "stale_header_ms": config["staleHeaderMs"], "fetch_ms": config["fetchMs"][0],
            "validation_ms": config["validationMs"], "persistence_rule": config["persistenceRule"],
            "persistence_ms": None if config["persistenceRule"] == "unlimited" else config["persistenceMs"][0],
            "max_deficit": config["maxDeficit"], "block_interval_ms": 600000, "target_miner": 0,
            "stale_parent": 2, "initial_stale_source": "external_non_mining_relay_with_full_block",
            "reward_per_block": 1, "difficulty": "fixed", "publication": "immediate"}


def validate_result(result, job, trace_limit=0):
    config = job["config"]
    if (result.get("schema_version") != 2 or result.get("model") != "conditional-fork-race"
            or result.get("model_version") != sweep.MODEL_VERSION or result.get("seed") != job["seed"]
            or result.get("trials") != config["runs"] or result.get("trial_offset", 0) != job["trial_offset"]):
        raise ValueError("Simulation result does not match the model version or planned seed, offset, or trial count")
    if result.get("config") != engine_config(config):
        raise ValueError("Simulation result configuration does not match its planned condition")
    expected = {(relay, policy) for relay in ("off", "headers", "blocks") for policy in ("honest", "persist")}
    if len(result.get("cases", [])) != 6 or {(case["relay"], case["policy"]) for case in result["cases"]} != expected:
        raise ValueError("Simulation result lacks the six paired cases")
    if len(result.get("comparisons", [])) != len(COMPARISONS) or {item["name"] for item in result["comparisons"]} != COMPARISONS:
        raise ValueError("Simulation result lacks the paired incentive comparisons")
    for comparison in result["comparisons"]:
        for metric, counter in NONZERO_COUNTS.items():
            if comparison.get(metric, {}).get("count") != config["runs"]:
                raise ValueError("Comparison count differs from planned trials")
            if type(comparison.get(counter)) is not int or not 0 <= comparison[counter] <= config["runs"]:
                raise ValueError("Invalid nonzero comparison count")
            gap = comparison[metric]
            for sign, direction in (("positive", 1), ("negative", -1)):
                count, total = gap.get(sign + "_trials"), gap.get(sign + "_sum")
                if (type(count) is not int or count < 0 or type(total) not in (int, float)
                        or not math.isfinite(total) or direction * total < 0 or (total == 0) != (count == 0)):
                    raise ValueError("Invalid signed change count or sum")
            if gap["positive_trials"] + gap["negative_trials"] != comparison[counter]:
                raise ValueError("Signed counts differ from the nonzero comparison count")
            absolute = gap["positive_sum"] - gap["negative_sum"]
            if not math.isclose(gap["positive_sum"] + gap["negative_sum"], config["runs"] * gap["mean"],
                                rel_tol=1e-9, abs_tol=1e-9 * absolute):
                raise ValueError("Signed sums differ from the paired estimate")
            if comparison[counter] < MIN_CHANGES and gap["ci95"] is not None:
                raise ValueError("Sparse comparison has a normal interval")
    for case in result["cases"]:
        for metric in ("target_rewards", "target_value", "accepted_value"):
            if case["metrics"].get(metric, {}).get("count") != config["runs"]:
                raise ValueError("Case count differs from planned trials")
    reporting.validate_reporting(result)
    traces = result.get("traces", [])
    if trace_limit:
        selection = result.get("trace_selection", {})
        matched = selection.get("matched")
        if (selection.get("comparison") != PRIMARY or selection.get("metric") != "total_or_new_reward_nonzero"
                or selection.get("limit") != trace_limit or type(matched) is not int or not 0 <= matched <= config["runs"]
                or selection.get("captured") != len(traces) or len(traces) != min(matched, trace_limit)
                or selection.get("truncated") != (matched > len(traces))):
            raise ValueError("Filtered tracing metadata does not match the study policy")
        indices = [trace.get("trial_index") for trace in traces]
        if (any(type(index) is not int or not job["trial_offset"] <= index < job["trial_offset"] + config["runs"] for index in indices)
                or len(set(indices)) != len(indices) or any(trace.get("master_seed") != job["seed"] for trace in traces)):
            raise ValueError("Captured traces do not belong to the planned seed and trial range")
    elif traces:
        raise ValueError("Unrequested traces in study result")


def write_csv(path, rows):
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", newline="") as output:
        writer = csv.DictWriter(output, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    temporary.replace(path)


def metric_row(condition, comparison, metric, scale=1):
    m = comparison[metric]
    ci = m["ci95"] or [None, None]
    seed_ci = m.get("seed_mean_ci95") or [None, None]
    multiply = lambda value: value * scale if value is not None else None
    return {"condition": condition, "comparison": comparison["name"], "metric": metric,
            "trials": m["count"], "mean": multiply(m["mean"]), "se": multiply(m["se"]),
            "ci95_low": multiply(ci[0]), "ci95_high": multiply(ci[1]),
            "seed_ci95_low": multiply(seed_ci[0]), "seed_ci95_high": multiply(seed_ci[1]),
            "nonzero_trials": comparison[NONZERO_COUNTS[metric]],
            "positive_trials": m["positive_trials"], "negative_trials": m["negative_trials"],
            "positive_sum": m["positive_sum"], "negative_sum": m["negative_sum"],
            "nonzero_probability": m["nonzero_probability"],
            "nonzero_ci95_low": m["nonzero_ci95"][0], "nonzero_ci95_high": m["nonzero_ci95"][1],
            "positive_seed_means": m.get("positive_seed_means"), "negative_seed_means": m.get("negative_seed_means")}


def condition_contrasts(spec, seed_results):
    contrasts = []
    for contrast in spec["condition_contrasts"]:
        output = {**contrast, "seeds": spec["seeds"], "trials_per_seed": spec["trials_per_seed"],
                  "interval_method": "Student t over paired master-seed differences"}
        for metric in NONZERO_COUNTS:
            differences = []
            changes = [0, 0]
            for seed in spec["seeds"]:
                values = []
                for side, condition in enumerate((contrast["positive"], contrast["negative"])):
                    matches = [item for item in seed_results[condition][seed]["comparisons"] if item["name"] == contrast["comparison"]]
                    if len(matches) != 1 or matches[0][metric]["count"] != spec["trials_per_seed"]:
                        raise ValueError("Condition contrast requires complete, matching seed comparisons")
                    values.append(matches[0][metric]["mean"])
                    changes[side] += matches[0][NONZERO_COUNTS[metric]]
                differences.append(values[0] - values[1])
            mean = statistics.mean(differences)
            se = statistics.stdev(differences) / math.sqrt(len(differences))
            width = T_CRITICAL[len(differences) - 1] * se
            # Only paired seed means are available across conditions, not trial-level contrasts.
            interval = [mean - width, mean + width] if max(changes) >= MIN_CHANGES and se > 0 else None
            output[metric] = {"mean": mean, "seed_replicates": len(differences), "seed_mean_se": se,
                              "seed_mean_ci95": interval,
                              "seed_differences": [{"seed": seed, "difference": value} for seed, value in zip(spec["seeds"], differences)]}
        contrasts.append(output)
    return contrasts


def contrast_rows(contrasts, scale=1):
    rows = []
    for contrast in contrasts:
        for metric in NONZERO_COUNTS:
            value = contrast[metric]
            rows.append({"contrast": contrast["id"], "label": contrast["label"],
                         "positive": contrast["positive"], "negative": contrast["negative"],
                         "comparison": contrast["comparison"], "metric": metric,
                         "seed_replicates": value["seed_replicates"], "trials_per_seed": contrast["trials_per_seed"],
                         "mean": value["mean"] * scale, "seed_mean_se": value["seed_mean_se"] * scale,
                         "seed_ci95_low": value["seed_mean_ci95"][0] * scale if value["seed_mean_ci95"] else None,
                         "seed_ci95_high": value["seed_mean_ci95"][1] * scale if value["seed_mean_ci95"] else None})
    return rows


def aggregate(manifest, records, directory):
    spec = manifest["spec"]
    summary = {"schema_version": 2, "experiment": "fork-race-study-summary", "study": spec["study"],
               "git_commit": manifest["git_commit"], "manifest": "manifest.json", "conditions": []}
    per_seed, rows, scaled = [], [], []
    report_rows, seed_report_rows = [], []
    seed_results = {}
    for condition in spec["conditions"]:
        seed_results[condition["id"]] = {}
        seeds = []
        for seed in spec["seeds"]:
            batches = [records[job["id"]]["result"] for job in manifest["jobs"] if job["condition"] == condition["id"] and job["seed"] == seed]
            merged = merge_results(batches)
            if merged["trials"] != spec["trials_per_seed"]:
                raise ValueError("Seed aggregation does not cover the planned trials")
            seeds.append(merged)
            seed_results[condition["id"]][seed] = merged
            seed_report_rows.extend({"seed": seed, **row} for row in reporting.report_rows(condition["id"], merged))
            for comparison in merged["comparisons"]:
                for metric in NONZERO_COUNTS:
                    per_seed.append({"seed": seed, **metric_row(condition["id"], comparison, metric)})
        result = merge_results(seeds, with_seed_intervals=True)
        summary["conditions"].append({**condition, "seeds": spec["seeds"], **result})
        report_rows.extend(reporting.report_rows(condition["id"], result))
        for comparison in result["comparisons"]:
            for metric in NONZERO_COUNTS:
                rows.append(metric_row(condition["id"], comparison, metric))
                scaled.append(metric_row(condition["id"], comparison, metric, 10000))
    summary["condition_contrasts"] = condition_contrasts(spec, seed_results)
    write_json(directory / "summary.json", summary)
    write_csv(directory / "per-seed.csv", per_seed)
    write_csv(directory / "summary.csv", rows)
    write_csv(directory / "results-per-10000.csv", scaled)
    write_csv(directory / "per-seed-reporting.csv", seed_report_rows)
    for kind, filename in (("case", "case-metrics.csv"), ("share_comparison", "share-comparisons.csv"),
                           ("paired_outcome", "paired-outcomes.csv"), ("paired_count", "paired-outcome-counts.csv"),
                           ("displacement_group", "displacement-groups.csv")):
        write_csv(directory / filename, [row for row in report_rows if row["kind"] == kind])
    if summary["condition_contrasts"]:
        write_csv(directory / "condition-contrasts.csv", contrast_rows(summary["condition_contrasts"]))
        write_csv(directory / "condition-contrasts-per-10000.csv", contrast_rows(summary["condition_contrasts"], 10000))
    return summary


def run(directory, cancel_event=None, on_progress=None):
    directory = Path(directory)
    manifest_path = directory / "manifest.json"
    manifest = read_json(manifest_path)
    verify_manifest(manifest)
    manifest_hash = digest(manifest_path)
    cancelled = cancel_event if cancel_event is not None else threading.Event()
    records = {}
    started = time.monotonic()
    jobs = manifest["jobs"]

    def report(status):
        state = {"status": status, "completed_jobs": len(records), "total_jobs": len(jobs),
                 "completed_trials": sum(record["result"]["trials"] for record in records.values()),
                 "total_trials": sum(job["config"]["runs"] for job in jobs), "elapsed_seconds": time.monotonic() - started}
        write_json(directory / "progress.json", state)
        if on_progress:
            on_progress(state)

    def execute(job):
        sweep.check_cancelled(cancelled)
        path = directory / "raw" / (job["id"] + ".json")
        if path.exists():
            record = read_json(path)
            if record.get("manifest_sha256") != manifest_hash or record.get("job") != job:
                raise ValueError(f"Saved batch does not match the manifest: {path.name}")
        else:
            command = sweep.scenario_command(job["config"], sweep.scenarios(job["config"])[0])
            command += ["--trial-offset", str(job["trial_offset"])]
            if manifest["spec"]["trace_differences"]:
                command += ["--trace-differences", str(manifest["spec"]["trace_differences"])]
            data = json.loads(sweep.run_command(command, 600, cancelled), parse_constant=sweep.reject_constant)
            validate_result(data, job, manifest["spec"]["trace_differences"])
            record = {"schema_version": 1, "experiment": "fork-race-study-batch",
                      "manifest_sha256": manifest_hash, "job": job, "result": data}
            write_json(path, record)
        validate_result(record["result"], job, manifest["spec"]["trace_differences"])
        return job["id"], record

    pool = concurrent.futures.ThreadPoolExecutor(max_workers=manifest["spec"]["workers"])
    pending = []
    try:
        report("running")
        pending = [pool.submit(execute, job) for job in jobs]
        for future in concurrent.futures.as_completed(pending):
            key, record = future.result()
            records[key] = record
            report("running")
        verify_manifest(manifest)
        if digest(manifest_path) != manifest_hash:
            raise ValueError("Study manifest changed while the run was in progress")
        summary = aggregate(manifest, records, directory)
        report("complete")
        return summary
    except BaseException as exc:
        cancelled.set()
        for future in pending:
            future.cancel()
        report("cancelled" if isinstance(exc, (KeyboardInterrupt, sweep.Cancelled)) else "failed")
        raise
    finally:
        pool.shutdown(wait=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Freeze and run independently seeded fork-race studies.")
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("prepare", help="Validate a study and freeze its jobs, seeds, and source hashes")
    create.add_argument("--config", type=Path, required=True)
    create.add_argument("--output", type=Path, required=True)
    execute = commands.add_parser("run", help="Run or resume the fixed study")
    execute.add_argument("directory", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command == "prepare":
            manifest = prepare(read_json(args.config), args.output)
            print(f'Prepared {len(manifest["jobs"])} batches in {args.output}')
        else:
            def progress(state):
                print(f'{state["completed_jobs"]}/{state["total_jobs"]} batches, '
                      f'{state["completed_trials"]}/{state["total_trials"]} trials: {state["status"]}', flush=True)
            run(args.directory, on_progress=progress)
        return 0
    except (KeyboardInterrupt, sweep.Cancelled):
        print("Study interrupted; completed batches are preserved.")
        return 130
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        print(f"fork-study: {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
