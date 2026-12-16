import copy
import csv
import json
import math
from pathlib import Path
import statistics
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fork_study as study
import fork_reporting as reporting


def moments(values):
    n = len(values)
    mean = statistics.mean(values) if n else None
    se = statistics.stdev(values) / math.sqrt(n) if n > 1 else None
    return {"count": n, "mean": mean, "se": se,
            "ci95": [mean - 1.96 * se, mean + 1.96 * se] if se is not None else None}


def paired_gap(values):
    positive = [v for v in values if v > 0]
    negative = [v for v in values if v < 0]
    metric = dict(moments(values), positive_trials=len(positive), negative_trials=len(negative),
                  positive_sum=sum(positive), negative_sum=sum(negative))
    if len(positive) + len(negative) < 30:
        metric["ci95"] = None
    return metric


def joint(rows):
    count = len(rows)
    mean = [statistics.mean(row[i] for row in rows) for i in range(12)] if count else [0.0] * 12
    return {"count": count, "mean": mean,
            "m2": [[math.fsum((row[i] - mean[i]) * (row[j] - mean[j]) for row in rows)
                    for j in range(12)] for i in range(12)]}


def result(values, seed="1", offset=0, convergence=None, unresolved=None, config=None):
    n = len(values)
    convergence = convergence or [[100 * value if value > 0 else None for value in values] for _ in range(6)]
    unresolved = unresolved or [[time is None for time in times] for times in convergence]
    targets = [[abs(value) + 2 + (value if index == 5 else 0) for value in values] for index in range(6)]
    accepted = [[target + 3 + abs(value) for target, value in zip(rewards, values)] for rewards in targets]
    stale = [[int(value <= 0) for value in values] for _ in range(6)]
    rows = [[item for index in range(6) for item in (targets[index][trial], accepted[index][trial])] for trial in range(n)]
    data = {"schema_version": 2, "model": "conditional-fork-race", "model_version": 7,
            "seed": seed, "trial_offset": offset, "trials": n,
            "config": study.engine_config(study.sweep.validate_payload({**(config or {}), "runs": n, "seed": seed})),
            "reward_joint_moments": joint(rows), "new_reward_joint_moments": joint(rows),
            "comparisons": [], "cases": [], "paired_outcomes": [], "traces": []}
    data["displacement_groups"] = [
        {"name": name, "trials": n if name == "both" else 0,
         "target_reward_difference_sum": sum(values) if name == "both" else 0,
         "target_new_reward_difference_sum": sum(values) if name == "both" else 0}
        for name in reporting.GROUP_NAMES]
    for index, (relay, policy) in enumerate(reporting.CASES):
        rate = {"count": n, "successes": sum(unresolved[index])}
        data["cases"].append({"relay": relay, "policy": policy, "metrics": {
            "target_rewards": moments(targets[index]), "target_new_rewards": moments(targets[index]),
            "target_value": moments(targets[index]), "accepted_value": moments(accepted[index]),
            "accepted_rewards": moments(accepted[index]), "new_accepted_rewards": moments(accepted[index]),
            "stale_blocks": moments(stale[index]), "new_stale_blocks": moments(stale[index]),
            "convergence_ms_including_settlement": moments([value for value in convergence[index] if value is not None]),
            "weighted_switch_ms": moments([value for value in convergence[index] if value is not None]),
            "displaced": {"count": n, "successes": n}, "first_displacement_ms": moments([0] * n),
            "lower_work_job_ms": moments([0] * n),
            "rescued": rate, "unresolved": rate, "rescue_unresolved": rate}})
    share = data["config"]["hashrates_pct"][0] / 100
    for name, weights in reporting.WEIGHTS.items():
        differences = [sum(weight * targets[index][trial] for index, weight in enumerate(weights)) for trial in range(n)]
        network = [sum(weight * accepted[index][trial] for index, weight in enumerate(weights)) for trial in range(n)]
        marginal = [d - share * c for d, c in zip(differences, network)]
        data["comparisons"].append({"name": name, "target_reward_difference": paired_gap(differences),
                                    "target_new_reward_difference": paired_gap(differences),
                                    "target_value_difference": paired_gap(differences),
                                    "marginal_share_incentive": paired_gap(marginal),
                                    "nonzero_marginal_trials": sum(value != 0 for value in marginal),
                                    "nonzero_value_trials": sum(value != 0 for value in differences),
                                    "nonzero_reward_trials": sum(value != 0 for value in differences),
                                    "nonzero_new_reward_trials": sum(value != 0 for value in differences)})
        if name not in reporting.PAIR_WEIGHTS:
            continue
        positive, negative = weights.index(1), weights.index(-1)
        pair = {"name": name}
        both = {}
        for outcome, flags in (("converged", [[value is not None for value in times] for times in convergence]),
                               ("switched", [[value is not None for value in times] for times in convergence]),
                               ("resolved", [[not value for value in flags] for flags in unresolved])):
            p, m = flags[positive], flags[negative]
            both[outcome] = [trial for trial in range(n) if p[trial] and m[trial]]
            pair.update({f"both_{outcome}": len(both[outcome]),
                         f"positive_only_{outcome}": sum(a and not b for a, b in zip(p, m)),
                         f"negative_only_{outcome}": sum(b and not a for a, b in zip(p, m)),
                         f"neither_{outcome}": sum(not a and not b for a, b in zip(p, m))})
        pair["convergence_difference_ms_both"] = moments([convergence[positive][trial] - convergence[negative][trial]
                                                         for trial in both["converged"]])
        pair["weighted_switch_difference_ms_both"] = dict(pair["convergence_difference_ms_both"])
        for key in ("stale_blocks_difference", "new_stale_blocks_difference"):
            pair[key] = moments([stale[positive][trial] - stale[negative][trial] for trial in range(n)])
            pair[key + "_both_resolved"] = moments([stale[positive][trial] - stale[negative][trial] for trial in both["resolved"]])
        data["paired_outcomes"].append(pair)
    reporting.apply_shares(data)
    return data


def spec(**updates):
    return {"study": "test study", "seeds": ["11", "22"], "trials_per_seed": 5, "workers": 1,
            "conditions": [{"id": "baseline", "label": "Baseline", "batch_trials": 2, "config": {}}], **updates}


class PlanningTests(unittest.TestCase):
    def test_validation_and_exact_nonoverlapping_batches(self):
        original = spec()
        frozen = copy.deepcopy(original)
        validated = study.validate_spec(original)
        self.assertEqual(original, frozen)
        jobs = study.plan_jobs(validated)
        self.assertEqual(len(jobs), 6)
        for seed in validated["seeds"]:
            selected = [job for job in jobs if job["seed"] == seed]
            self.assertEqual([job["trial_offset"] for job in selected], [0, 2, 4])
            self.assertEqual([job["config"]["runs"] for job in selected], [2, 2, 1])
            self.assertTrue(all(job["config"]["seed"] == seed for job in selected))
        for invalid in (spec(seeds=["01", "1"]), spec(seeds=["1"]), spec(workers=0),
                        spec(trials_per_seed=1_000_001), spec(trace_differences=101), spec(unknown=1)):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                study.validate_spec(invalid)
        for change in ({"id": "../escape"}, {"batch_trials": 0}, {"config": {"hashrates": [20, 30]}}):
            invalid = spec()
            invalid["conditions"][0].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                study.validate_spec(invalid)

    def test_batches_obey_work_limits_and_condition_caps(self):
        config = {"otherWeights": [19, 12, 11, 8, 5, 3, 1, 1], "hashrates": [40]}
        conditions = [{"id": f"h{hours}", "label": str(hours), "config": {**config, "horizonSeconds": hours * 3600}}
                      for hours in (1, 6, 24)]
        validated = study.validate_spec(spec(trials_per_seed=400000, conditions=conditions))
        jobs = study.plan_jobs(validated)
        for condition, expected in zip(conditions, (400000, 80000, 20000)):
            selected = [job for job in jobs if job["condition"] == condition["id"] and job["seed"] == "11"]
            self.assertEqual(selected[0]["config"]["runs"], expected)
            self.assertEqual(sum(job["config"]["runs"] for job in selected), 400000)
            for job in selected:
                self.assertEqual(study.sweep.validate_payload(job["config"]), job["config"])
        conditions[-1]["batch_trials"] = 2000
        capped = study.plan_jobs(study.validate_spec(spec(trials_per_seed=400000, conditions=conditions[-1:])))
        self.assertEqual(capped[0]["config"]["runs"], 2000)

    def test_network_conditions_freeze_topology_and_share_the_work_bound(self):
        conditions = [{"id": model, "label": model, "config": {
            "networkModels": [model], "peerLinks": "ring", "staleSourcePeers": [2], "horizonSeconds": 86400}}
            for model in ("direct", "forwarding")]
        validated = study.validate_spec(spec(trials_per_seed=400000, conditions=conditions))
        jobs = study.plan_jobs(validated)
        for condition in validated["conditions"]:
            config = condition["config"]
            self.assertEqual(config["peerLinks"], [[0, 1], [0, 2], [1, 2]])
            self.assertEqual(config["staleSourcePeers"], [2])
            selected = [job for job in jobs if job["condition"] == condition["id"] and job["seed"] == "11"]
            self.assertEqual(sum(job["config"]["runs"] for job in selected), 400000)
            for job in selected:
                self.assertEqual(study.sweep.validate_payload(job["config"]), job["config"])
                work = study.sweep.trial_work_score(job["config"], condition["id"]) * job["config"]["runs"]
                self.assertLessEqual(work, study.sweep.MAX_WORK_SCORE)
        direct = next(job for job in jobs if job["condition"] == "direct")
        forwarded = next(job for job in jobs if job["condition"] == "forwarding")
        self.assertGreater(direct["config"]["runs"], forwarded["config"]["runs"])
        conditions[0]["config"]["networkModels"] = ["direct", "forwarding"]
        with self.assertRaisesRegex(ValueError, "exactly one scenario"):
            study.validate_spec(spec(conditions=conditions))

    def test_condition_contrasts_require_matching_discoveries_and_known_comparisons(self):
        conditions = [{"id": "public", "label": "Public", "config": {}},
                      {"id": "private", "label": "Private", "config": {"privateMiners": [0, 1]}}]
        contrast = {"id": "interaction", "label": "Public effect with private relay minus without",
                    "positive": "private", "negative": "public", "comparison": study.PRIMARY}
        value = spec(conditions=conditions, condition_contrasts=[contrast])
        validated = study.validate_spec(value)
        self.assertEqual(validated["condition_contrasts"], [contrast])
        self.assertEqual(study.engine_config(validated["conditions"][1]["config"])["private_miners"], [0, 1])
        for change in ({"positive": "missing"}, {"positive": "public"}, {"comparison": "not_a_metric"},
                       {"id": "../bad"}, {"label": ""}, {"comparison": []}, {"positive": []}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                study.validate_spec({**value, "condition_contrasts": [{**contrast, **change}]})
        for invalid in (None, [contrast, contrast], [{"id": "incomplete"}]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                study.validate_spec({**value, "condition_contrasts": invalid})
        for config in ({"hashrates": [40]}, {"horizonSeconds": 7200}, {"otherWeights": [2, 1]}):
            changed = copy.deepcopy(value)
            changed["conditions"][1]["config"].update(config)
            with self.subTest(config=config), self.assertRaisesRegex(ValueError, "identical miner shares"):
                study.validate_spec(changed)
        changed = copy.deepcopy(value)
        changed["conditions"][1]["config"]["comparePrivateRelay"] = True
        with self.assertRaisesRegex(ValueError, "exactly one scenario"):
            study.validate_spec(changed)


class AggregationTests(unittest.TestCase):
    def test_joint_pool_and_ratio_intervals_match_raw_paired_samples(self):
        rows = [[target, accepted, target + extra, accepted + 2] + [target, accepted] * 4
                for target, accepted, extra in ((0, 2, 1), (1, 3, 0), (4, 8, 2), (2, 9, 1), (3, 5, 0))]
        expected = joint(rows)
        pooled = reporting.pool_joint([joint(rows[:1]), joint(rows[1:4]), joint(rows[4:]), joint([])])
        self.assertEqual(pooled["count"], len(rows))
        for actual, wanted in zip(pooled["mean"], expected["mean"]):
            self.assertAlmostEqual(actual, wanted)
        for actual_row, wanted_row in zip(pooled["m2"], expected["m2"]):
            for actual, wanted in zip(actual_row, wanted_row):
                self.assertAlmostEqual(actual, wanted)
        weights = [-1, 1, 0, 0, 0, 0]
        ratio = reporting.ratio_metric(pooled, weights)
        means = expected["mean"]
        expected_ratio = means[2] / means[3] - means[0] / means[1]
        influence = [-(row[0] - means[0] / means[1] * row[1]) / means[1]
                     + (row[2] - means[2] / means[3] * row[3]) / means[3] for row in rows]
        self.assertAlmostEqual(ratio["mean"], expected_ratio)
        self.assertAlmostEqual(ratio["se"], statistics.stdev(influence) / math.sqrt(len(rows)))
        naive = statistics.mean(row[2] / row[3] - row[0] / row[1] for row in rows)
        self.assertGreater(abs(ratio["mean"] - naive), 0.001)
        first = reporting.ratio_metric(pooled, [1, 0, 0, 0, 0, 0])
        second = reporting.ratio_metric(pooled, [0, 1, 0, 0, 0, 0])
        self.assertGreater(abs(ratio["se"] - math.hypot(first["se"], second["se"])), 0.001)

    def test_ratio_denominator_zero_and_single_observation_are_explicit(self):
        rows = [[0, 0] + [1, 2] * 5]
        undefined = reporting.ratio_metric(joint(rows), [1, 0, 0, 0, 0, 0])
        self.assertEqual(undefined, {"count": 1, "mean": None, "se": None, "ci95": None})
        defined = reporting.ratio_metric(joint(rows), [0, 1, 0, 0, 0, 0])
        self.assertEqual(defined, {"count": 1, "mean": 0.5, "se": None, "ci95": None})
        self.assertEqual(reporting.ratio_metric(joint([]), [1, 0, 0, 0, 0, 0])["count"], 0)

    def test_paired_covariance_nullspace_discards_only_roundoff(self):
        rows = [[target, accepted] * 6 for target, accepted in ((0, 1), (1, 2), (0, 1))]
        covariance = joint(rows)
        covariance["m2"][0][0] = math.nextafter(covariance["m2"][0][0], math.inf)
        metric = reporting.ratio_metric(covariance, [-1, 1, 0, 0, 0, 0])
        self.assertEqual(metric["mean"], 0)
        self.assertEqual(metric["se"], 0)
        self.assertEqual(metric["ci95"], [0, 0])
        rows[1][2] += 0.00001
        different = reporting.ratio_metric(joint(rows), [-1, 1, 0, 0, 0, 0])
        self.assertGreater(different["mean"], 0)
        self.assertGreater(different["se"], 0)

    def test_merged_shares_and_matched_outcomes_preserve_sample_scope(self):
        values = [0, 1, 4, 2, 7]
        convergence = [[100, 250, None, 500, None] for _ in range(6)]
        convergence[1] = [120, None, 450, 570, None]
        batches = [result(values[start:end], convergence=[row[start:end] for row in convergence])
                   for start, end in ((0, 1), (1, 3), (3, 5))]
        pooled = study.merge_results(batches, with_seed_intervals=True)
        reporting.validate_reporting(pooled)
        expected = result(values, convergence=convergence)
        for case, reference in zip(pooled["cases"], expected["cases"]):
            for key in reporting.CASE_SHARE_FIELDS:
                self.assertAlmostEqual(case["metrics"][key]["mean"], reference["metrics"][key]["mean"])
                self.assertAlmostEqual(case["metrics"][key]["se"], reference["metrics"][key]["se"])
                self.assertNotIn("seed_mean_ci95", case["metrics"][key])
        pair = next(pair for pair in pooled["paired_outcomes"] if pair["name"] == "persist_minus_honest_off")
        self.assertEqual([pair[key] for key in reporting.PAIR_COUNTS], [2, 1, 1, 1] * 3)
        self.assertEqual(pair["convergence_difference_ms_both"]["count"], 2)
        self.assertAlmostEqual(pair["convergence_difference_ms_both"]["mean"], 45)
        self.assertAlmostEqual(pair["convergence_difference_ms_both"]["se"], 25)
        self.assertIsNone(pair["convergence_difference_ms_both"]["seed_mean_ci95"])
        self.assertEqual(pair["stale_blocks_difference"]["count"], 5)
        self.assertEqual(pair["stale_blocks_difference_both_resolved"]["count"], 2)

    def test_moments_match_raw_values_across_uneven_chunks_and_empty_metrics(self):
        values = [0, 0, 1, 2, 0, 5, -1]
        pooled = study.pool_moments([moments(values[:2]), moments(values[2:6]), moments(values[6:]), moments([])])
        expected = moments(values)
        self.assertEqual(pooled["count"], expected["count"])
        self.assertAlmostEqual(pooled["mean"], expected["mean"])
        self.assertAlmostEqual(pooled["se"], expected["se"])
        self.assertEqual(study.pool_moments([moments([])]), moments([]))

    def test_exact_change_frequency_interval(self):
        for k, n in ((0, 9), (2, 9), (8, 9), (9, 9)):
            lo, hi = study.exact_binomial(k, n)
            def mass(i, p):
                return math.comb(n, i) * p**i * (1 - p)**(n - i)
            if k:
                self.assertAlmostEqual(sum(mass(i, lo) for i in range(k, n + 1)), 0.025)
            else:
                self.assertEqual(lo, 0)
            if k < n:
                self.assertAlmostEqual(sum(mass(i, hi) for i in range(k + 1)), 0.025)
            else:
                self.assertEqual(hi, 1)
        lo, hi = study.exact_binomial(1, 1_000_000)
        self.assertAlmostEqual(lo, 2.531780766e-8, places=15)
        self.assertAlmostEqual(hi, 5.571630655e-6, places=15)
        for invalid in ((-1, 5), (1, 0), (0, 0), (5, 4), (0.2, 4)):
            with self.assertRaises(ValueError):
                study.exact_binomial(*invalid)

    def test_payoff_metrics_pool_independent_nonzero_counts(self):
        batches = [result([1, 2]), result([3])]
        payoffs = {"target_value_difference": [1.25, 0, -0.5], "marginal_share_incentive": [0.95, 0.3, -0.8]}
        for metric, values in payoffs.items():
            for batch, sample in zip(batches, (values[:2], values[2:])):
                comparison = batch["comparisons"][0]
                comparison[metric] = paired_gap(sample)
                comparison[study.NONZERO_COUNTS[metric]] = sum(v != 0 for v in sample)
        pooled = study.merge_results(batches)["comparisons"][0]
        for metric, values in payoffs.items():
            row = study.metric_row("test", pooled, metric)
            self.assertEqual(row["nonzero_trials"], sum(v != 0 for v in values))
            self.assertAlmostEqual(row["mean"], statistics.mean(values))
            self.assertAlmostEqual(row["se"], moments(values)["se"])
            for field in ("positive_trials", "negative_trials", "positive_sum", "negative_sum"):
                self.assertAlmostEqual(row[field], paired_gap(values)[field])
            self.assertIsNone(row["ci95_low"])
            self.assertAlmostEqual(row["nonzero_probability"], row["nonzero_trials"] / len(values))
            self.assertEqual((row["nonzero_ci95_low"], row["nonzero_ci95_high"]),
                             study.exact_binomial(row["nonzero_trials"], len(values)))

    def test_seed_check_uses_full_seed_results_not_chunks(self):
        validated = study.validate_spec(spec())
        manifest = {"spec": validated, "jobs": study.plan_jobs(validated), "git_commit": "test"}
        values = {"11": [0, 0, 1, 2, 0], "22": [2, 0, 0, 0, 3]}
        records = {}
        for job in manifest["jobs"]:
            offset = job["trial_offset"]
            records[job["id"]] = {"result": result(values[job["seed"]][offset:offset + job["config"]["runs"]], job["seed"], offset)}
        with tempfile.TemporaryDirectory() as folder:
            summary = study.aggregate(manifest, records, Path(folder))
            self.assertTrue((Path(folder) / "results-per-10000.csv").exists())
            for filename in ("case-metrics.csv", "share-comparisons.csv", "paired-outcomes.csv", "paired-outcome-counts.csv", "per-seed-reporting.csv", "displacement-groups.csv"):
                self.assertTrue((Path(folder) / filename).exists())
            with (Path(folder) / "share-comparisons.csv").open() as output:
                share_rows = list(csv.DictReader(output))
            with (Path(folder) / "paired-outcome-counts.csv").open() as output:
                paired_rows = list(csv.DictReader(output))
        comparison = next(item for item in summary["conditions"][0]["comparisons"] if item["name"] == study.PRIMARY)
        metric = comparison["target_reward_difference"]
        share = next(row for row in share_rows if row["name"] == study.PRIMARY and row["metric"] == "target_reward_share_difference")
        self.assertEqual(share["unit"], "percentage points")
        self.assertAlmostEqual(float(share["mean"]), comparison["target_reward_share_difference"]["mean"] * 100)
        self.assertEqual(share["seed_ci95_low"], "")
        self.assertEqual(len(paired_rows), len(reporting.PAIR_WEIGHTS) * len(reporting.PAIR_COUNTS))
        self.assertTrue(all(row["unit"] == "trials" for row in paired_rows))
        expected = moments(values["11"] + values["22"])
        self.assertAlmostEqual(metric["se"], expected["se"])
        batch_se = statistics.stdev([0.6, 1.0]) / math.sqrt(2)
        self.assertAlmostEqual(metric["seed_mean_se"], batch_se)
        self.assertIsNone(metric["seed_mean_ci95"])
        self.assertIsNone(metric["ci95"])
        dense = study.merge_results([result(x * 8) for x in values.values()], with_seed_intervals=True)
        estimate = next(c["target_reward_difference"] for c in dense["comparisons"] if c["name"] == study.PRIMARY)
        self.assertAlmostEqual(estimate["seed_mean_ci95"][0], 0.8 - study.T_CRITICAL[1] * batch_se)
        self.assertIsNotNone(estimate["ci95"])
        conditional = summary["conditions"][0]["cases"][0]["metrics"]["convergence_ms_including_settlement"]
        self.assertEqual(conditional["count"], 4)
        self.assertAlmostEqual(conditional["mean"], 200)
        unequal = study.seed_interval(study.pool_moments([moments([1]), moments([2, 3])]), [moments([1]), moments([2, 3])])
        self.assertIsNone(unequal["seed_mean_ci95"])
        empty = study.seed_interval(moments([]), [moments([]), moments([])])
        self.assertIsNone(empty["seed_mean_ci95"])

    def test_condition_contrasts_preserve_seed_pairing_and_scale_outputs(self):
        contrast = {"id": "private_effect", "label": "Private minus public", "positive": "private",
                    "negative": "public", "comparison": study.PRIMARY}
        conditions = [{"id": name, "label": name, "config": {}, "batch_trials": size}
                      for name, size in (("public", 2), ("private", 3))]
        validated = study.validate_spec(spec(conditions=conditions, condition_contrasts=[contrast], trials_per_seed=15))
        manifest = {"spec": validated, "jobs": study.plan_jobs(validated), "git_commit": "test"}
        records = {}
        for job in manifest["jobs"]:
            seed = job["seed"]
            base = 0 if seed == "11" else 100
            delta = (1 if seed == "11" else 3) if job["condition"] == "private" else 0
            records[job["id"]] = {"result": result([base + delta] * job["config"]["runs"], seed, job["trial_offset"])}
        with tempfile.TemporaryDirectory() as folder:
            summary = study.aggregate(manifest, records, Path(folder))
            with (Path(folder) / "condition-contrasts-per-10000.csv").open() as output:
                scaled = list(csv.DictReader(output))
        measured = summary["condition_contrasts"][0]
        for metric in ("target_reward_difference", "target_new_reward_difference", "target_value_difference"):
            value = measured[metric]
            self.assertEqual(value["seed_replicates"], 2)
            self.assertEqual(value["mean"], 2)
            self.assertEqual(value["seed_mean_se"], 1)
            self.assertEqual(value["seed_differences"], [{"seed": "11", "difference": 1}, {"seed": "22", "difference": 3}])
            self.assertAlmostEqual(value["seed_mean_ci95"][0], 2 - study.T_CRITICAL[1])
            self.assertNotIn("ci95", value)
            self.assertNotIn("count", value)
        self.assertAlmostEqual(measured["marginal_share_incentive"]["mean"], 1.4)
        self.assertAlmostEqual(measured["marginal_share_incentive"]["seed_mean_se"], 0.7)
        self.assertEqual({row["metric"] for row in scaled}, set(study.NONZERO_COUNTS))
        self.assertEqual(float(scaled[0]["mean"]), 20000)
        self.assertEqual(float(scaled[0]["seed_mean_se"]), 10000)
        self.assertEqual(int(scaled[0]["trials_per_seed"]), 15)


class RunnerTests(unittest.TestCase):
    def create_study(self, directory, **updates):
        validated = study.validate_spec(spec(trace_differences=3, **updates))
        manifest = {"spec": validated, "jobs": study.plan_jobs(validated), "git_commit": "test"}
        (directory / "raw").mkdir()
        study.write_json(directory / "manifest.json", manifest)
        return manifest

    @staticmethod
    def command(args, timeout, event):
        self_values = {"--seed": "seed", "--trial-offset": "offset", "--runs": "runs"}
        parsed = {value: args[args.index(key) + 1] for key, value in self_values.items()}
        config = {"networkModels": [args[args.index("--network-model") + 1]],
                  "peerLinks": [[int(endpoint) for endpoint in edge.split("-")]
                                for edge in args[args.index("--peer-links") + 1].split(",")],
                  "staleSourcePeers": args[args.index("--stale-source-peers") + 1]}
        if config["staleSourcePeers"] != "none":
            config["staleSourcePeers"] = [int(value) for value in config["staleSourcePeers"].split(",")]
        data = result([1] * int(parsed["runs"]), parsed["seed"], int(parsed["offset"]), config=config)
        if "--trace-differences" in args:
            limit = int(args[args.index("--trace-differences") + 1])
            count = min(limit, data["trials"])
            data["traces"] = [{"master_seed": data["seed"], "trial_index": data["trial_offset"] + index} for index in range(count)]
            data["trace_selection"] = {"comparison": study.PRIMARY, "metric": "total_or_new_reward_nonzero",
                                       "limit": limit, "matched": data["trials"], "captured": count, "truncated": data["trials"] > count}
        return json.dumps(data)

    def test_resume_reuses_verified_jobs_and_rejects_mismatch(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            manifest = self.create_study(directory)
            with patch.object(study, "verify_manifest"), patch.object(study.sweep, "run_command", side_effect=self.command) as run:
                summary = study.run(directory)
                self.assertEqual(run.call_count, 6)
                self.assertEqual(summary["conditions"][0]["trials"], 10)
                self.assertTrue(all("--trace-differences" in call.args[0] for call in run.call_args_list))
                run.reset_mock()
                self.assertEqual(study.run(directory), summary)
                run.assert_not_called()
                path = directory / "raw" / (manifest["jobs"][0]["id"] + ".json")
                record = study.read_json(path)
                record["job"]["trial_offset"] = 99
                study.write_json(path, record)
                with self.assertRaisesRegex(ValueError, "Saved batch"):
                    study.run(directory)
                self.assertEqual(study.read_json(directory / "progress.json")["status"], "failed")

    def test_paired_network_study_preserves_each_model_and_resume_configuration(self):
        conditions = [{"id": model, "label": model, "batch_trials": batch,
                       "config": {"networkModels": [model], "peerLinks": "ring", "staleSourcePeers": "none"}}
                      for model, batch in (("direct", 2), ("forwarding", 3))]
        contrasts = [{"id": "network_effect", "label": "Forwarding minus direct", "positive": "forwarding",
                      "negative": "direct", "comparison": study.PRIMARY}]
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            manifest = self.create_study(directory, conditions=conditions, condition_contrasts=contrasts)
            with patch.object(study, "verify_manifest"), patch.object(study.sweep, "run_command", side_effect=self.command) as command:
                summary = study.run(directory)
                self.assertEqual(command.call_count, 10)
                for condition in summary["conditions"]:
                    self.assertEqual(condition["config"]["networkModels"], [condition["id"]])
                    self.assertEqual(condition["config"]["peerLinks"], [[0, 1], [0, 2], [1, 2]])
                    self.assertEqual(condition["config"]["staleSourcePeers"], [])
                    self.assertEqual(condition["trials"], 10)
                    reporting.validate_reporting(condition)
                self.assertEqual(summary["condition_contrasts"][0]["target_reward_difference"]["mean"], 0)
                command.reset_mock()
                self.assertEqual(study.run(directory), summary)
                command.assert_not_called()
                path = directory / "raw" / (manifest["jobs"][0]["id"] + ".json")
                record = study.read_json(path)
                record["result"]["config"]["stale_source_peers"] = [1]
                study.write_json(path, record)
                with self.assertRaisesRegex(ValueError, "configuration"):
                    study.run(directory)

    def test_study_checks_each_persistence_rule(self):
        conditions = [{"id": rule, "label": rule, "config": {"persistenceRule": rule}}
                      for rule in ("strict", "resolve-tie", "unlimited")]
        validated = study.validate_spec(spec(conditions=conditions))
        for job in study.plan_jobs(validated):
            config = study.engine_config(job["config"])
            self.assertEqual(config["persistence_rule"], job["condition"])
            self.assertEqual(config["persistence_ms"], None if job["condition"] == "unlimited" else 60000)

    def test_wrong_engine_configuration_and_trace_metadata_are_rejected(self):
        job = study.plan_jobs(study.validate_spec(spec()))[0]
        data = result([1, 1], job["seed"], job["trial_offset"])
        study.validate_result(data, job)
        for previous in range(1, study.sweep.MODEL_VERSION):
            data["model_version"] = previous
            with self.subTest(version=previous), self.assertRaisesRegex(ValueError, "model version"):
                study.validate_result(data, job)
        data["model_version"] = 7
        data["config"]["fetch_ms"] += 1
        with self.assertRaisesRegex(ValueError, "configuration"):
            study.validate_result(data, job)
        data["config"]["fetch_ms"] -= 1
        with self.assertRaisesRegex(ValueError, "tracing metadata"):
            study.validate_result(data, job, trace_limit=3)

    def test_invalid_joint_statistics_and_matched_counts_are_rejected(self):
        job = study.plan_jobs(study.validate_spec(spec()))[0]
        original = result([1, 2], job["seed"], job["trial_offset"])
        changes = [
            lambda data: data.pop("reward_joint_moments"),
            lambda data: data["cases"][0]["metrics"].pop("accepted_value"),
            lambda data: data["comparisons"][0].update(nonzero_value_trials=3),
            lambda data: data["comparisons"][0].pop("marginal_share_incentive"),
            lambda data: data["comparisons"][0]["marginal_share_incentive"].update(negative_sum=-1),
            lambda data: data["comparisons"][0]["target_value_difference"].update(positive_trials=1, positive_sum=1),
            lambda data: data["reward_joint_moments"].update(count=3),
            lambda data: data["reward_joint_moments"].update(mean=[0] * 11),
            lambda data: data["reward_joint_moments"]["m2"][0].__setitem__(1, 1000),
            lambda data: data["cases"][0]["metrics"]["accepted_rewards"].update(count=1),
            lambda data: data["cases"][0]["metrics"]["target_reward_share"].update(mean=0.9),
            lambda data: data["comparisons"][0]["target_reward_share_difference"].update(se=1),
            lambda data: data["paired_outcomes"][0].update(both_converged=1, positive_only_converged=1),
            lambda data: data["paired_outcomes"][0]["convergence_difference_ms_both"].update(count=1),
            lambda data: data["paired_outcomes"][0]["stale_blocks_difference"].update(mean=None),
        ]
        for index, change in enumerate(changes):
            data = copy.deepcopy(original)
            change(data)
            with self.subTest(index=index), self.assertRaises(ValueError):
                study.validate_result(data, job)

    def test_manifest_edit_during_execution_prevents_completion(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            manifest = self.create_study(directory)

            def edit(state):
                if state["completed_jobs"] == 1:
                    manifest["spec"]["analysis_plan"]["changed"] = True
                    study.write_json(directory / "manifest.json", manifest)

            with patch.object(study, "verify_manifest"), patch.object(study.sweep, "run_command", side_effect=self.command):
                with self.assertRaisesRegex(ValueError, "manifest changed"):
                    study.run(directory, on_progress=edit)
            self.assertFalse((directory / "summary.json").exists())

    def test_cancellation_does_not_run_children_or_discard_saved_batches(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            self.create_study(directory)
            cancelled = threading.Event()
            snapshots = []
            calls = []

            def command(*args):
                if calls:
                    cancelled.wait(2)
                    study.sweep.check_cancelled(cancelled)
                calls.append(args)
                return self.command(*args)

            def progress(state):
                snapshots.append(state)
                if state["completed_jobs"]:
                    cancelled.set()

            with patch.object(study, "verify_manifest"), patch.object(study.sweep, "run_command", side_effect=command):
                with self.assertRaises(study.sweep.Cancelled):
                    study.run(directory, cancel_event=cancelled, on_progress=progress)
            self.assertTrue(list((directory / "raw").glob("*.json")))
            self.assertEqual(snapshots[-1]["status"], "cancelled")
            with patch.object(study, "verify_manifest"), patch.object(study.sweep, "run_command") as command:
                with self.assertRaises(study.sweep.Cancelled):
                    study.run(directory, cancel_event=cancelled)
                command.assert_not_called()

    def test_source_and_manifest_changes_are_rejected(self):
        validated = study.validate_spec(spec())
        manifest = {"schema_version": 1, "experiment": "fork-race-study", "spec": validated,
                    "jobs": study.plan_jobs(validated), "repo": str(study.ROOT),
                    "source_sha256": {name: "abc" for name in study.SOURCES}, "binary_sha256": "abc"}
        with patch.object(study, "digest", return_value="abc"):
            study.verify_manifest(manifest)
            changed = copy.deepcopy(manifest)
            changed["jobs"][0]["trial_offset"] = 1
            with self.assertRaisesRegex(ValueError, "job plan"):
                study.verify_manifest(changed)
        with patch.object(study, "digest", return_value="changed"):
            with self.assertRaisesRegex(ValueError, "source changed"):
                study.verify_manifest(manifest)


if __name__ == "__main__":
    unittest.main()
