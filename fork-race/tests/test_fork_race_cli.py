import json
import math
from pathlib import Path
import statistics
import subprocess
import unittest


BINARY = Path(__file__).resolve().parents[1] / "fork-race"
CASE_ORDER = [(relay, policy) for relay in ("off", "headers", "blocks") for policy in ("honest", "persist")]


def comparison_weights():
    weights = {}
    for mode in ("off", "headers", "blocks"):
        weights["persist_minus_honest_" + mode] = {(mode, "persist"): 1, (mode, "honest"): -1}
    for later, earlier in (("headers", "off"), ("blocks", "headers"), ("blocks", "off")):
        for policy in ("honest", "persist"):
            weights[f"{later}_minus_{earlier}_{policy}"] = {(later, policy): 1, (earlier, policy): -1}
    for baseline in ("headers", "off"):
        weights["added_persistence_incentive_blocks_vs_" + baseline] = {
            ("blocks", "persist"): 1, ("blocks", "honest"): -1,
            (baseline, "persist"): -1, (baseline, "honest"): 1,
        }
    return {name: [values.get(case, 0) for case in CASE_ORDER] for name, values in weights.items()}


class ForkRaceCLI(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not BINARY.is_file():
            raise RuntimeError("Build fork-race before running the CLI tests; see FORK_RACE.md")
        cls.arguments = [
            "--json", "--runs", "5", "--seed", "42", "--initial-deficit", "1",
            "--cached-miners", "none", "--propagation-ms", "10000",
            "--fetch-ms", "120000", "--persistence-ms", "600000",
        ]
        cls.traced_text = cls.invoke(*cls.arguments, "--trace-trials", "5").stdout
        cls.traced = json.loads(cls.traced_text)

    @staticmethod
    def invoke(*arguments, success=True):
        result = subprocess.run(
            [str(BINARY), *arguments], capture_output=True, text=True, timeout=30,
        )
        if success and result.returncode != 0:
            raise AssertionError(result.stderr)
        return result

    def assert_moments(self, actual, values, paired=False):
        if paired:
            for label, sign in (("positive", 1), ("negative", -1)):
                changed = [value for value in values if sign * value > 0]
                self.assertEqual(actual[label + "_trials"], len(changed))
                self.assertAlmostEqual(actual[label + "_sum"], sum(changed))
        self.assertEqual(actual["count"], len(values))
        if not values:
            self.assertIsNone(actual["mean"])
        else:
            self.assertAlmostEqual(actual["mean"], statistics.mean(values), places=8)
        if len(values) < 2:
            self.assertIsNone(actual["se"])
            self.assertIsNone(actual["ci95"])
        else:
            mean = statistics.mean(values)
            se = statistics.stdev(values) / math.sqrt(len(values))
            self.assertAlmostEqual(actual["se"], se, places=8)
            if paired and sum(v != 0 for v in values) < 30:
                self.assertIsNone(actual["ci95"])
                return
            self.assertAlmostEqual(actual["ci95"][0], mean - 1.96 * se, places=8)
            self.assertAlmostEqual(actual["ci95"][1], mean + 1.96 * se, places=8)

    def test_reproducible_json_and_trace_independence(self):
        repeated = self.invoke(*self.arguments, "--trace-trials", "5")
        self.assertEqual(repeated.stdout, self.traced_text)
        plain = json.loads(self.invoke(*self.arguments).stdout)
        expected = dict(self.traced, traces=[])
        self.assertEqual(plain, expected)
        for trace in self.traced["traces"]:
            for case in trace["cases"]:
                for miner in case["result"]["miners"]:
                    for field in ("headers", "bodies", "validated"):
                        self.assertTrue(all(type(value) is bool for value in miner[field]))

    def test_aggregates_from_traces(self):
        self.assertEqual(len(self.traced["traces"]), self.traced["trials"])
        for case in self.traced["cases"]:
            key = case["relay"], case["policy"]
            results = [
                next(c["result"] for c in trace["cases"] if (c["relay"], c["policy"]) == key)
                for trace in self.traced["traces"]
            ]
            values = {
                "target_rewards": [r["rewards"][0] for r in results],
                "target_new_rewards": [r["new_rewards"][0] for r in results],
                "accepted_rewards": [sum(r["rewards"]) for r in results],
                "new_accepted_rewards": [sum(r["new_rewards"]) for r in results],
                "stale_blocks": [r["stale_blocks"] for r in results],
                "new_stale_blocks": [r["new_stale_blocks"] for r in results],
                "unresolved_blocks": [r["unresolved_blocks"] for r in results],
                "new_unresolved_blocks": [r["new_unresolved_blocks"] for r in results],
                "settled_ms": [r["settled_ms"] for r in results],
                "network_settled_ms": [r["network_settled_ms"] for r in results],
                "event_queue_drained_ms": [r["event_queue_drained_ms"] for r in results],
                "lower_work_job_ms": [r["lower_work_job_ms"] for r in results],
                "first_displacement_ms": [r["first_displacement_ms"] for r in results if r["first_displacement_ms"] is not None],
                "weighted_switch_ms": [r["weighted_switch_ms"] for r in results if r["weighted_switch_ms"] is not None],
                "cached_hashrate_at_child_pct": [r["cached_hashrate_at_child_pct"] for r in results if r["cached_hashrate_at_child_pct"] is not None],
                "convergence_ms_including_settlement": [
                    r["convergence_ms_including_settlement"] for r in results
                    if r["convergence_ms_including_settlement"] is not None
                ],
            }
            for name, samples in values.items():
                with self.subTest(case=key, metric=name):
                    self.assert_moments(case["metrics"][name], samples)
            for name in ("rescued", "rescue_unresolved", "unresolved"):
                actual = case["metrics"][name]
                successes = sum(r[name] for r in results)
                self.assertEqual(actual["count"], len(results))
                self.assertEqual(actual["successes"], successes)
                self.assertAlmostEqual(actual["probability"], successes / len(results))
                self.assertLessEqual(actual["ci95"][0], actual["probability"])
                self.assertGreaterEqual(actual["ci95"][1], actual["probability"])

    def test_reward_shares_and_joint_moments_from_traces(self):
        self.assertEqual(self.traced["schema_version"], 2)
        comparisons = {c["name"]: c for c in self.traced["comparisons"]}
        for rewards, share, joint_name in (
            ("rewards", "target_reward_share", "reward_joint_moments"),
            ("new_rewards", "target_new_reward_share", "new_reward_joint_moments"),
        ):
            samples = []
            for trace in self.traced["traces"]:
                cases = {(c["relay"], c["policy"]): c["result"] for c in trace["cases"]}
                samples.append([value for case in CASE_ORDER for value in
                                (cases[case][rewards][0], sum(cases[case][rewards]))])
            means = [statistics.mean(column) for column in zip(*samples)]
            joint = self.traced[joint_name]
            self.assertEqual(joint["count"], len(samples))
            for i in range(12):
                self.assertAlmostEqual(joint["mean"][i], means[i])
                for j in range(12):
                    m2 = math.fsum((row[i] - means[i]) * (row[j] - means[j]) for row in samples)
                    self.assertAlmostEqual(joint["m2"][i][j], m2)
            checks = [(case["metrics"][share], [int(j == i) for j in range(6)])
                      for i, case in enumerate(self.traced["cases"])]
            checks.extend((comparisons[name][share + "_difference"], weights)
                          for name, weights in comparison_weights().items())
            for actual, weights in checks:
                with self.subTest(share=share, weights=weights):
                    estimate = math.fsum(w * means[2*i] / means[2*i+1]
                                         for i, w in enumerate(weights) if w)
                    influences = [math.fsum(
                        w * (row[2*i] - means[2*i] / means[2*i+1] * row[2*i+1]) / means[2*i+1]
                        for i, w in enumerate(weights) if w) for row in samples]
                    se = statistics.stdev(influences) / math.sqrt(len(samples))
                    self.assertEqual(actual["count"], len(samples))
                    self.assertAlmostEqual(actual["mean"], estimate)
                    self.assertAlmostEqual(actual["se"], se)
                    self.assertAlmostEqual(actual["ci95"][0], estimate - 1.96 * se)
                    self.assertAlmostEqual(actual["ci95"][1], estimate + 1.96 * se)

    def assert_paired_outcomes(self, data):
        pairs = {pair["name"]: pair for pair in data["paired_outcomes"]}
        weights_by_name = {name: weights for name, weights in comparison_weights().items()
                           if sum(w != 0 for w in weights) == 2}
        self.assertEqual(set(pairs), set(weights_by_name))
        for name, weights in weights_by_name.items():
            positive, negative = weights.index(1), weights.index(-1)
            actual = pairs[name]
            counts = {prefix + "_" + status: 0 for prefix in
                      ("both", "positive_only", "negative_only", "neither")
                      for status in ("converged", "resolved", "switched")}
            values = {metric: [] for metric in (
                "convergence_difference_ms_both", "weighted_switch_difference_ms_both", "stale_blocks_difference", "new_stale_blocks_difference",
                "stale_blocks_difference_both_resolved", "new_stale_blocks_difference_both_resolved",
            )}
            for trace in data["traces"]:
                results = {(c["relay"], c["policy"]): c["result"] for c in trace["cases"]}
                p, n = results[CASE_ORDER[positive]], results[CASE_ORDER[negative]]
                convergence = "convergence_ms_including_settlement"
                for status, p_ok, n_ok in (
                    ("converged", p[convergence] is not None, n[convergence] is not None),
                    ("resolved", not p["unresolved"], not n["unresolved"]),
                    ("switched", p["weighted_switch_ms"] is not None, n["weighted_switch_ms"] is not None),
                ):
                    prefix = "both" if p_ok and n_ok else "positive_only" if p_ok else "negative_only" if n_ok else "neither"
                    counts[prefix + "_" + status] += 1
                if p[convergence] is not None and n[convergence] is not None:
                    values["convergence_difference_ms_both"].append(p[convergence] - n[convergence])
                if p["weighted_switch_ms"] is not None and n["weighted_switch_ms"] is not None:
                    values["weighted_switch_difference_ms_both"].append(p["weighted_switch_ms"] - n["weighted_switch_ms"])
                for field in ("stale_blocks", "new_stale_blocks"):
                    difference = p[field] - n[field]
                    values[field + "_difference"].append(difference)
                    if not p["unresolved"] and not n["unresolved"]:
                        values[field + "_difference_both_resolved"].append(difference)
            with self.subTest(comparison=name):
                for field, expected in counts.items():
                    self.assertEqual(actual[field], expected)
                for field, samples in values.items():
                    self.assert_moments(actual[field], samples)

    def test_paired_outcomes_from_traces(self):
        datasets = [self.traced]
        for seed, deficit in ((1, 0), (39, 1)):
            datasets.append(json.loads(self.invoke(
                "--json", "--runs=5", "--trace-trials=5", f"--seed={seed}", f"--initial-deficit={deficit}",
                "--horizon-seconds=600", "--propagation-ms=10000", "--fetch-ms=300000",
                "--persistence-ms=600000", "--cached-miners=none",
            ).stdout))
        for data in datasets:
            self.assert_paired_outcomes(data)
            expected = {name: [0, 0, 0] for name in ("both", "headers_only", "blocks_only", "neither")}
            for trace in data["traces"]:
                cases = {(case["relay"], case["policy"]): case["result"] for case in trace["cases"]}
                statuses = []
                for relay in ("headers", "blocks"):
                    time = cases[relay, "honest"]["first_displacement_ms"]
                    self.assertEqual(time, cases[relay, "persist"]["first_displacement_ms"])
                    statuses.append(time is not None)
                group = {(True, True): "both", (True, False): "headers_only", (False, True): "blocks_only", (False, False): "neither"}[tuple(statuses)]
                expected[group][0] += 1
                for i, key in enumerate(("rewards", "new_rewards"), 1):
                    gaps = [cases[relay, "persist"][key][0] - cases[relay, "honest"][key][0] for relay in ("headers", "blocks")]
                    expected[group][i] += gaps[1] - gaps[0]
            self.assertEqual(expected, {g["name"]: [g["trials"], g["target_reward_difference_sum"], g["target_new_reward_difference_sum"]]
                                        for g in data["displacement_groups"]})
        for status in ("converged", "resolved"):
            for prefix in ("both", "positive_only", "negative_only", "neither"):
                self.assertTrue(any(pair[prefix + "_" + status] for data in datasets for pair in data["paired_outcomes"]))

    def test_zero_accepted_rewards_have_no_share_estimate(self):
        data = json.loads(self.invoke("--json", "--runs=2", "--seed=1", "--horizon-seconds=1", "--trace-trials=2").stdout)
        self.assertTrue(all(not trace["discoveries"] for trace in data["traces"]))
        for case in data["cases"]:
            for field in ("target_reward_share", "target_new_reward_share"):
                self.assertEqual(case["metrics"][field], {"count": 2, "mean": None, "se": None, "ci95": None})
        for comparison in data["comparisons"]:
            for field in ("target_reward_share_difference", "target_new_reward_share_difference"):
                self.assertEqual(comparison[field], {"count": 2, "mean": None, "se": None, "ci95": None})

    def test_identical_paired_cases_have_zero_share_uncertainty(self):
        data = json.loads(self.invoke(
            "--json", "--runs=3", "--seed=1", "--horizon-seconds=600", "--cached-miners=0,1,2",
        ).stdout)
        for comparison in data["comparisons"]:
            for field in ("target_reward_share_difference", "target_new_reward_share_difference"):
                self.assertEqual(comparison[field], {"count": 3, "mean": 0, "se": 0, "ci95": [0, 0]})

    def test_paired_comparisons_from_traces(self):
        comparisons = {c["name"]: c for c in self.traced["comparisons"]}
        for reward_field, metric, count_field in (
            ("rewards", "target_reward_difference", "nonzero_reward_trials"),
            ("new_rewards", "target_new_reward_difference", "nonzero_new_reward_trials"),
        ):
            expected = {}
            for trace in self.traced["traces"]:
                rewards = {(c["relay"], c["policy"]): c["result"][reward_field][0] for c in trace["cases"]}
                advantages = {mode: rewards[mode, "persist"] - rewards[mode, "honest"] for mode in ("off", "headers", "blocks")}
                differences = {"persist_minus_honest_" + mode: value for mode, value in advantages.items()}
                for later, earlier in (("headers", "off"), ("blocks", "headers"), ("blocks", "off")):
                    for policy in ("honest", "persist"):
                        differences[f"{later}_minus_{earlier}_{policy}"] = rewards[later, policy] - rewards[earlier, policy]
                for baseline in ("headers", "off"):
                    differences["added_persistence_incentive_blocks_vs_" + baseline] = advantages["blocks"] - advantages[baseline]
                for name, value in differences.items():
                    expected.setdefault(name, []).append(value)
            self.assertEqual(set(comparisons), set(expected))
            self.assertTrue(any(value != 0 for values in expected.values() for value in values))
            for name, values in expected.items():
                with self.subTest(reward=reward_field, comparison=name):
                    self.assert_moments(comparisons[name][metric], values, paired=True)
                    self.assertEqual(comparisons[name][count_field], sum(value != 0 for value in values))

    def test_estimate_with_frequent_changes_keeps_interval(self):
        data = json.loads(self.invoke("--json", "--runs=300", "--seed=42", "--initial-deficit=1",
                                      "--persistence-rule=unlimited").stdout)
        comparison = next(row for row in data["comparisons"] if row["name"] == "persist_minus_honest_headers")
        self.assertGreaterEqual(comparison["nonzero_reward_trials"], 30)
        gap = comparison["target_reward_difference"]
        self.assertAlmostEqual(gap["ci95"][0], gap["mean"] - 1.96 * gap["se"])
        self.assertAlmostEqual(gap["ci95"][1], gap["mean"] + 1.96 * gap["se"])

    def test_single_trial_and_custom_miners(self):
        data = json.loads(self.invoke(
            "--json", "--runs=1", "--trace-trials=1", "--relay-miners=all", "--miners=10,20,30,40",
        ).stdout)
        self.assertEqual(data["config"]["relay_miners"], [0, 1, 2, 3])
        for case in data["cases"]:
            for metric in case["metrics"].values():
                if "mean" in metric:
                    self.assertIsNone(metric["se"])
                    self.assertIsNone(metric["ci95"])
        for comparison in data["comparisons"]:
            for name in ("target_reward_difference", "target_new_reward_difference"):
                self.assertIsNone(comparison[name]["se"])
                self.assertIsNone(comparison[name]["ci95"])
        for case in data["traces"][0]["cases"]:
            self.assertEqual(len(case["result"]["miners"]), 4)

    def test_filtered_trace_selection_and_cap(self):
        arguments = [*self.arguments, "--runs=1000", "--initial-deficit=0", "--fetch-ms=300000"]
        plain = json.loads(self.invoke(*arguments).stdout)
        encoded = self.invoke(*arguments, "--trace-differences=100").stdout
        self.assertEqual(encoded, self.invoke(*arguments, "--trace-differences=100").stdout)
        selected = json.loads(encoded)
        capped = json.loads(self.invoke(*arguments, "--trace-differences=2").stdout)
        for result in (selected, capped):
            comparable = {key: value for key, value in result.items() if key != "trace_selection"}
            comparable["traces"] = []
            self.assertEqual(comparable, plain)
            selection = result["trace_selection"]
            self.assertEqual(selection["captured"], len(result["traces"]))
            self.assertEqual(selection["matched"], selected["trace_selection"]["matched"])
        self.assertGreater(selected["trace_selection"]["matched"], 2)
        self.assertFalse(selected["trace_selection"]["truncated"])
        self.assertTrue(capped["trace_selection"]["truncated"])
        self.assertEqual(capped["traces"], selected["traces"][:2])
        differences = []
        for trace in selected["traces"]:
            self.assertEqual(trace["master_seed"], selected["seed"])
            self.assertEqual(len(trace["cases"]), 6)
            pair = []
            for field, metric in (("rewards", "target_reward_difference"), ("new_rewards", "target_new_reward_difference")):
                rewards = {(case["relay"], case["policy"]): case["result"][field][0] for case in trace["cases"]}
                difference = rewards["blocks", "persist"] - rewards["blocks", "honest"] - rewards["headers", "persist"] + rewards["headers", "honest"]
                self.assertEqual(trace[metric], difference)
                pair.append(difference)
            self.assertTrue(any(pair))
            differences.append(pair)
        self.assertTrue(any(pair[0] < 0 for pair in differences))
        self.assertTrue(any(pair[0] > 0 for pair in differences))
        comparison = next(c for c in selected["comparisons"] if c["name"] == selected["trace_selection"]["comparison"])
        for index, field in enumerate(("nonzero_reward_trials", "nonzero_new_reward_trials")):
            self.assertEqual(comparison[field], sum(pair[index] != 0 for pair in differences))
        for trace in capped["traces"]:
            replayed = json.loads(self.invoke(
                *arguments, "--runs=1", f"--trial-offset={trace['trial_index']}", "--trace-trials=1",
            ).stdout)
            self.assertEqual(replayed["traces"], [trace])

        control = json.loads(self.invoke(*arguments, "--cached-miners=0,1,2", "--trace-differences=2").stdout)
        self.assertEqual(control["traces"], [])
        self.assertEqual(control["trace_selection"]["matched"], 0)
        self.assertFalse(control["trace_selection"]["truncated"])

    def test_trial_offsets_preserve_trial_stream(self):
        first = json.loads(self.invoke(*self.arguments, "--runs=2", "--trace-trials=2").stdout)
        second = json.loads(self.invoke(*self.arguments, "--runs=3", "--trial-offset=2", "--trace-trials=3").stdout)
        self.assertEqual(first["trial_offset"], 0)
        self.assertEqual(second["trial_offset"], 2)
        self.assertEqual(first["traces"] + second["traces"], self.traced["traces"])

    def test_economic_metrics_from_traces(self):
        args = ["--json", "--seed=42", "--runs=5", "--trace-trials=5", "--initial-deficit=1",
                "--persistence-rule=unlimited", "--trial-offset=100"]
        unit = json.loads(self.invoke(*args).stdout)
        for rho in (0.5, 1, 2.125):
            data = json.loads(self.invoke(*args, f"--block-reward={rho}").stdout)
            self.assertEqual(data["traces"], unit["traces"])
            self.assertEqual(data["config"]["block_reward"], rho)
            targets, totals = [], []
            for index, case in enumerate(data["cases"]):
                results = [trace["cases"][index]["result"] for trace in data["traces"]]
                targets.append([r["rewards"][0] + (rho - 1) * r["rescued"] for r in results])
                totals.append([sum(r["rewards"]) + (rho - 1) * r["rescued"] for r in results])
                self.assert_moments(case["metrics"]["target_value"], targets[-1])
                self.assert_moments(case["metrics"]["accepted_value"], totals[-1])
            for row in data["comparisons"]:
                weights = comparison_weights()[row["name"]]
                gains = [sum(w * v for w, v in zip(weights, values)) for values in zip(*targets)]
                self.assert_moments(row["target_value_difference"], gains, paired=True)
                self.assertEqual(row["nonzero_value_trials"], sum(v != 0 for v in gains))
                network = [sum(w * v for w, v in zip(weights, values)) for values in zip(*totals)]
                p = data["config"]["hashrates_pct"][0] / 100
                marginal = [gain - p * change for gain, change in zip(gains, network)]
                self.assert_moments(row["marginal_share_incentive"], marginal, paired=True)
                self.assertEqual(row["nonzero_marginal_trials"], sum(v != 0 for v in marginal))

    def test_persistence_rules(self):
        args = ["--json", "--runs=5", "--trace-trials=5", "--initial-deficit=1"]
        baseline = json.loads(self.invoke(*args).stdout)
        self.assertEqual(baseline["config"]["persistence_rule"], "strict")
        self.assertEqual(json.loads(self.invoke(*args, "--persistence-rule=strict").stdout), baseline)
        for rule, deadline in (("resolve-tie", 60000), ("unlimited", None)):
            result = json.loads(self.invoke(*args, "--persistence-rule", rule).stdout)
            self.assertEqual(result["config"]["persistence_rule"], rule)
            self.assertEqual(result["config"]["persistence_ms"], deadline)
            for trial, original in zip(result["traces"], baseline["traces"]):
                self.assertEqual(trial["discoveries"], original["discoveries"])
                self.assertEqual(trial["cases"][::2], original["cases"][::2])

    def test_private_relay_configuration_and_traces(self):
        arguments = [*self.arguments, "--private-miners=0,2", "--private-propagation-ms=10"]
        encoded = self.invoke(*arguments, "--trace-trials=5").stdout
        self.assertEqual(encoded, self.invoke(*arguments, "--trace-trials=5").stdout)
        result = json.loads(encoded)
        self.assertEqual(result["model_version"], 7)
        self.assertEqual(result["config"]["private_miners"], [0, 2])
        self.assertEqual(result["config"]["private_propagation_ms"], 10)
        self.assertEqual(json.loads(self.invoke(*arguments).stdout), dict(result, traces=[]))
        self.assertEqual([trace["discoveries"] for trace in result["traces"]],
                         [trace["discoveries"] for trace in self.traced["traces"]])
        for trace in result["traces"]:
            for case in trace["cases"]:
                deliveries = [event for event in case["result"]["events"] if event["kind"] == "private_arrival"]
                self.assertTrue(deliveries)
                for event in deliveries:
                    self.assertIn(event["miner"], [0, 2])
                    self.assertIn(event["peer_miner"], [0, 2])
                    self.assertNotEqual(event["miner"], event["peer_miner"])
        explicit_off = self.invoke(*self.arguments, "--private-miners=none", "--trace-trials=5").stdout
        self.assertEqual(explicit_off, self.traced_text)
        all_members = json.loads(self.invoke("--json", "--runs=1", "--private-miners=all").stdout)
        self.assertEqual(all_members["config"]["private_miners"], [0, 1, 2])

    def test_network_configuration_and_direct_control(self):
        explicit = json.loads(self.invoke(
            *self.arguments, "--network-model=direct", "--peer-links=2-0,1-2", "--stale-source-peers=all", "--trace-trials=5",
        ).stdout)
        self.assertEqual(explicit["config"]["network_model"], "direct")
        self.assertEqual(explicit["config"]["peer_links"], [[0, 2], [1, 2]])
        self.assertEqual(explicit["config"]["stale_source_peers"], [0, 1, 2])
        explicit["config"] = self.traced["config"]
        self.assertEqual(explicit, self.traced)
        for graph, expected in (("line", [[0, 1], [1, 2], [2, 3]]),
                                ("ring", [[0, 1], [0, 3], [1, 2], [2, 3]]),
                                ("complete", [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]])):
            data = json.loads(self.invoke(
                "--json", "--runs=1", "--miners=10,20,30,40", "--network-model=forwarding", f"--peer-links={graph}",
                "--stale-source-peers=none",
            ).stdout)
            self.assertEqual(data["config"]["network_model"], "forwarding")
            self.assertEqual(data["config"]["peer_links"], expected)
            self.assertEqual(data["config"]["stale_source_peers"], [])
        ring = json.loads(self.invoke("--json", "--runs=1", "--miners=40,60", "--peer-links=ring").stdout)
        self.assertEqual(ring["config"]["peer_links"], [[0, 1]])

    def test_forwarding_traces_and_aggregation(self):
        arguments = [*self.arguments, "--network-model=forwarding", "--peer-links=line", "--stale-source-peers=2"]
        encoded = self.invoke(*arguments, "--trace-trials=5").stdout
        self.assertEqual(encoded, self.invoke(*arguments, "--trace-trials=5").stdout)
        result = json.loads(encoded)
        self.assertEqual(json.loads(self.invoke(*arguments).stdout), dict(result, traces=[]))
        self.assert_paired_outcomes(result)
        self.assertEqual([t["discoveries"] for t in result["traces"]], [t["discoveries"] for t in self.traced["traces"]])
        kinds = {event["kind"] for trace in result["traces"] for case in trace["cases"] for event in case["result"]["events"]}
        self.assertTrue({"peer_send", "peer_arrival", "stale_send", "stale_arrival", "fetch", "fetch_arrival"} <= kinds)

    def test_invalid_arguments(self):
        cases = [
            ["--persistence-rule=unknown"], ["--persistence-ms=5000", "--persistence-rule=unlimited"],
            ["--unknown=1"], ["--runs"], ["--runs=0"], ["--runs=1000001"],
            ["--seed=-1"], ["--seed=18446744073709551616"],
            ["--miners=30,35"], ["--miners=30,nan,70"], ["--miners=30,,70"],
            ["--cached-miners=1,1"], ["--relay-miners=3"],
            ["--private-miners=0"], ["--private-miners=0,0"], ["--private-miners=0,3"],
            ["--private-propagation-ms=-1"], ["--private-propagation-ms=86400001"],
            ["--network-model=unknown"], ["--peer-links=0-1"], ["--peer-links=0-0,0-1,1-2"],
            ["--peer-links=0-1,1-0,1-2"], ["--peer-links=0-1,1-3"], ["--peer-links=none"],
            ["--peer-links=0-1,"], ["--peer-links=0--1,1-2"], ["--stale-source-peers=3"], ["--stale-source-peers=1,1"],
            ["--block-reward=0"], ["--block-reward=-1"], ["--block-reward=1000001"],
            ["--block-reward=NaN"], ["--block-reward=inf"], ["--block-reward=2abc"],
            ["--first-seen=c"], ["--tie-policy=unknown"],
            ["--submit-delay-ms=-1"], ["--submit-delay-ms=86400001"],
            ["--horizon-seconds=0"], ["--fetch-ms=-1"], ["--initial-deficit=2"],
            ["--json", "--runs=1", "--trace-trials=2"], ["--trace-trials=1"],
            ["--trace-differences=1"], ["--json", "--trace-differences=101"],
            ["--json", "--trace-trials=1", "--trace-differences=1"],
            ["--trial-offset=-1"], ["--trial-offset=1000001"], ["--trial-offset=1000000", "--runs=1"],
        ]
        for arguments in cases:
            with self.subTest(arguments=arguments):
                result = self.invoke(*arguments, success=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(result.stderr.strip())
                self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
