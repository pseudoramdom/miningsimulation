import copy
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import fork_sweep as sweep


def fake_result(command):
    return json.dumps({
        "schema_version": 2,
        "model": "conditional-fork-race",
        "model_version": 7,
        "seed": command[command.index("--seed") + 1],
        "trials": int(command[command.index("--runs") + 1]),
        "cases": [{"relay": relay, "policy": policy} for relay in ("off", "headers", "blocks") for policy in ("honest", "persist")],
        "comparisons": [],
        "traces": [],
    })


class ValidationTests(unittest.TestCase):
    def test_controlled_fork_and_participant_preferences(self):
        config = sweep.validate_payload({"networkModels": ["forwarding"], "publicChildMs": 0,
                                         "jobSwitchMs": 250, "submitDelayMs": 80, "skipEqualWorkFetch": True,
                                         "fetchMiners": "none", "serveMiners": [1]})
        command = sweep.scenario_command(config, sweep.scenarios(config)[0])
        for flag, expected in (("--public-child-ms", "0"), ("--job-switch-ms", "250"), ("--skip-equal-work-fetch", "1"),
                               ("--submit-delay-ms", "80"), ("--fetch-miners", "none"), ("--serve-miners", "1")):
            self.assertEqual(command[command.index(flag) + 1], expected)
        inherited = sweep.validate_payload({})
        defaults = sweep.scenario_command(inherited, sweep.scenarios(inherited)[0])
        self.assertNotIn("--fetch-miners", defaults)
        self.assertNotIn("--public-child-ms", defaults)
        for invalid in ({"initialDeficit": 1, "publicChildMs": 0}, {"horizonSeconds": 1, "publicChildMs": 1000},
                        {"jobSwitchMs": -1}, {"submitDelayMs": 86400001}, {"skipEqualWorkFetch": 1}, {"fetchMiners": [3]}):
            with self.subTest(invalid=invalid), self.assertRaises(sweep.SweepError):
                sweep.validate_payload(invalid)

    def test_original_block_reward(self):
        for reward in (0.25, 1, 2.06751, 1_000_000):
            config = sweep.validate_payload({"blockReward": reward})
            command = sweep.scenario_command(config, sweep.scenarios(config)[0])
            self.assertEqual(float(command[command.index("--block-reward") + 1]), reward)

    def test_equal_work_policy_and_arrival_order(self):
        for policy in ("first-seen", "own-block-first"):
            for first in ("a", "b"):
                config = sweep.validate_payload({"tiePolicy": policy, "firstSeen": first})
                command = sweep.scenario_command(config, sweep.scenarios(config)[0])
                self.assertEqual(command[command.index("--tie-policy") + 1], policy)
                self.assertEqual(command[command.index("--first-seen") + 1], first)

    def test_persistence_rules_and_deadlines(self):
        for rule, deadlines in (("strict", [0, 60000]), ("resolve-tie", [0, 60000]), ("unlimited", [60000])):
            config = sweep.validate_payload({"persistenceRule": rule, "persistenceMs": deadlines})
            self.assertEqual(sweep.validate_payload(config), config)
            self.assertEqual(config["persistenceMs"], [0] if rule == "unlimited" else [0, 60000])
            for scenario in sweep.scenarios(config):
                command = sweep.scenario_command(config, scenario)
                self.assertEqual(command[command.index("--persistence-rule") + 1], rule)
                if rule == "unlimited":
                    self.assertNotIn("--persistence-ms", command)
                else:
                    self.assertEqual(int(command[command.index("--persistence-ms") + 1]), scenario["parameters"]["persistenceMs"])

    def test_defaults_and_input_isolation(self):
        original = {"hashrates": [40, 20, 30], "otherWeights": [2, 1], "seed": "00042"}
        untouched = copy.deepcopy(original)
        config = sweep.validate_payload(original)
        self.assertEqual(original, untouched)
        self.assertEqual(config["hashrates"], [20, 30, 40])
        self.assertEqual(config["seed"], "42")
        self.assertEqual(config["tiePolicy"], "first-seen")
        self.assertEqual(config["firstSeen"], "b")
        self.assertEqual(config["blockReward"], 1)
        self.assertEqual(config["persistenceRule"], "strict")
        self.assertEqual(config["cachedMiners"], [1])
        self.assertEqual(config["relayMiners"], [0, 1, 2])
        self.assertEqual(config["privateMiners"], [])
        self.assertFalse(config["comparePrivateRelay"])
        self.assertEqual(config["networkModels"], ["direct"])
        self.assertEqual(config["peerLinks"], [[0, 1], [1, 2]])
        self.assertEqual(config["staleSourcePeers"], [1])
        self.assertTrue(sweep.MINER_METADATA_KEYS.isdisjoint(config))
        config["fetchMs"].append(42)
        self.assertEqual(sweep.DEFAULTS["fetchMs"], [1000])

    def test_cartesian_product_and_miners(self):
        config = sweep.validate_payload({
            "hashrates": [40, 20], "fetchMs": [5000, 100], "persistenceMs": [60000, 0],
            "otherWeights": [2, 1], "cachedMiners": "none", "relayMiners": [2, 0],
        })
        scenarios = sweep.scenarios(config)
        self.assertEqual(len(scenarios), 8)
        expected = [(h, f, p, False, "direct") for h in (20, 40) for f in (100, 5000) for p in (0, 60000)]
        self.assertEqual([tuple(s["parameters"].values()) for s in scenarios], expected)
        self.assertEqual([s["id"] for s in scenarios], [f"scenario-{i:03d}" for i in range(1, 9)])
        self.assertEqual(config["cachedMiners"], [])
        self.assertEqual(config["relayMiners"], [0, 2])
        for scenario in scenarios:
            miners = scenario["miners"]
            self.assertAlmostEqual(math.fsum(miners), 100)
            self.assertEqual(miners[0], scenario["parameters"]["hashrate"])
            self.assertAlmostEqual(miners[1] / miners[2], 2)
        extreme = sweep.validate_payload({"otherWeights": [1e308, 1e308]})
        self.assertEqual(sweep.scenarios(extreme)[0]["miners"], [30, 35, 35])

    def test_private_relay_comparison_pairs_and_commands(self):
        config = sweep.validate_payload({"hashrates": [20, 40], "privateMiners": [2, 0],
                                         "privatePropagationMs": 7, "comparePrivateRelay": True, "seed": "42"})
        planned = sweep.scenarios(config)
        self.assertEqual(len(planned), 4)
        self.assertEqual(config["privateMiners"], [0, 2])
        for disabled, enabled in zip(planned[::2], planned[1::2]):
            self.assertEqual(disabled["miners"], enabled["miners"])
            self.assertEqual(disabled["parameters"], {**enabled["parameters"], "privateRelay": False})
            self.assertTrue(enabled["parameters"]["privateRelay"])
            for scenario, expected in ((disabled, "none"), (enabled, "0,2")):
                command = sweep.scenario_command(config, scenario)
                self.assertEqual(command[command.index("--private-miners") + 1], expected)
                self.assertEqual(command[command.index("--private-propagation-ms") + 1], "7")
                self.assertEqual(command[command.index("--seed") + 1], "42")
        for members, expected in (("none", False), ("all", True)):
            single = sweep.validate_payload({"privateMiners": members})
            self.assertEqual(len(sweep.scenarios(single)), 1)
            self.assertEqual(sweep.scenarios(single)[0]["parameters"]["privateRelay"], expected)
        with patch.object(sweep, "ensure_binary"), patch.object(sweep, "run_command", side_effect=lambda args, *_: fake_result(args)):
            result = sweep.run_sweep({**config, "runs": 2})
        self.assertEqual(result["scenario_count"], 4)
        self.assertEqual(result["total_trials"], 8)

    def test_network_models_topologies_and_paired_commands(self):
        original = {"networkModels": ["forwarding", "direct"], "peerLinks": [[2, 1], [1, 0]],
                    "staleSourcePeers": [2, 0], "relayMiners": [1], "runs": 2, "seed": "42"}
        untouched = copy.deepcopy(original)
        config = sweep.validate_payload(original)
        self.assertEqual(original, untouched)
        self.assertEqual(sweep.validate_payload(config), config)
        self.assertEqual(config["peerLinks"], [[0, 1], [1, 2]])
        self.assertEqual(config["staleSourcePeers"], [0, 2])
        self.assertEqual(config["relayMiners"], [1])
        planned = sweep.scenarios(config)
        self.assertEqual([item["parameters"]["networkModel"] for item in planned], ["forwarding", "direct"])
        for item in planned:
            command = sweep.scenario_command(config, item)
            for flag, expected in (("--network-model", item["parameters"]["networkModel"]),
                                   ("--peer-links", "0-1,1-2"), ("--stale-source-peers", "0,2"),
                                   ("--relay-miners", "1"), ("--seed", "42")):
                self.assertEqual(command[command.index(flag) + 1], expected)
        for count in (2, 3, 5):
            for preset in ("line", "ring", "complete"):
                normalized = sweep.validate_payload({"otherWeights": [1] * (count - 1), "peerLinks": preset})
                expected = count - 1 if preset == "line" or count == 2 else count if preset == "ring" else count * (count - 1) // 2
                self.assertEqual(len(normalized["peerLinks"]), expected)
                self.assertTrue(all(a < b for a, b in normalized["peerLinks"]))
        for source, expected in (("none", []), ("all", [0, 1, 2])):
            self.assertEqual(sweep.validate_payload({"staleSourcePeers": source})["staleSourcePeers"], expected)
        with patch.object(sweep, "ensure_binary"), patch.object(sweep, "run_command", side_effect=lambda args, *_: fake_result(args)):
            result = sweep.run_sweep(config)
        self.assertEqual(result["scenario_count"], 2)
        self.assertEqual(result["total_trials"], 4)

    def test_network_validation_and_work_bounds(self):
        invalid = [
            {"networkModels": value} for value in (None, "forwarding", [], ["unknown"], ["direct", "direct"], [False], [["direct"]])
        ] + [
            {"peerLinks": value} for value in (None, "tree", [], [[0, 1]], [[0, 0], [1, 2]],
                                               [[0, 1], [1, 0]], [[0, 1], [1, 3]], [[0, 1], [1, -1]],
                                               [[0, 1], [True, 2]], [[0, 1], [1.0, 2]], [[0, 1, 2]])
        ] + [{"staleSourcePeers": value} for value in ([0, 0], [3], [False])]
        invalid += [{"networkModels": ["direct", "forwarding"], "hashrates": list(range(1, 66)), "runs": 1},
                    {"networkModels": ["direct", "forwarding"], "hashrates": [30, 40], "runs": 600000},
                    {"networkModels": ["forwarding"], "runs": 1000000, "horizonSeconds": 3601},
                    {"trialOffset": 999999, "runs": 2},
                    {"networkModels": ["direct", "forwarding"], "runs": 1000000}]
        for config in invalid:
            with self.subTest(config=config), self.assertRaises(sweep.SweepError):
                sweep.validate_payload(config)
        direct = sweep.validate_payload({"runs": 1000000})
        forwarding = sweep.validate_payload({"networkModels": ["forwarding"], "runs": 1000000})
        self.assertEqual(sweep.trial_work_score(forwarding, "forwarding"), 4 * sweep.trial_work_score(direct, "direct"))

    def test_miner_metadata_validation_and_isolation(self):
        original = {
            "hashrates": [20, 40], "otherWeights": [2, 1],
            "minerNames": [" Target ", "Public branch", "Third miner"],
            "minerOrder": [2, 0, 1], "baselineHashrates": [25, 50, 25],
        }
        untouched = copy.deepcopy(original)
        config = sweep.validate_payload(original)
        self.assertEqual(original, untouched)
        self.assertEqual(config["minerNames"], ["Target", "Public branch", "Third miner"])
        self.assertEqual(config["minerOrder"], [2, 0, 1])
        self.assertEqual(config["baselineHashrates"], [25, 50, 25])
        self.assertEqual(sweep.validate_payload(config), config)
        without_metadata = {key: value for key, value in config.items() if key not in sweep.MINER_METADATA_KEYS}
        self.assertEqual(sweep.scenarios(config), sweep.scenarios(without_metadata))
        for scenario in sweep.scenarios(config):
            self.assertEqual(sweep.scenario_command(config, scenario), sweep.scenario_command(without_metadata, scenario))
        for key in sweep.MINER_METADATA_KEYS:
            incomplete = copy.deepcopy(original)
            del incomplete[key]
            with self.subTest(missing=key), self.assertRaises(sweep.SweepError):
                sweep.validate_payload(incomplete)
        invalid = {
            "minerNames": [None, "Target", ["Only one"], ["", "Public", "Other"], [" " * 4, "Public", "Other"], [1, "Public", "Other"], ["X" * 81, "Public", "Other"]],
            "minerOrder": [None, "2,0,1", [0, 1], [0, 1, 1], [0, 1, 3], [-1, 0, 1], [False, 1, 2], [0, 1, 2.0]],
            "baselineHashrates": [None, [25, 75], [25, 50, 24], [25, 25, 50], [True, 50, 49], [0, 50, 50], [-1, 51, 50], [float("nan"), 50, 50], [float("inf"), 50, 50], [1e308, 1e308, 1e308]],
        }
        for key, values in invalid.items():
            for value in values:
                with self.subTest(key=key, value=value), self.assertRaises(sweep.SweepError):
                    sweep.validate_payload({**original, key: value})

    def test_rejects_invalid_and_excessive_work(self):
        bad = [
            [], {"unused": 1}, {"hashrates": []}, {"hashrates": [20, 20]},
            {"hashrates": [True]}, {"hashrates": [float("nan")]}, {"hashrates": [100]},
            {"hashrates": [10**500]}, {"fetchMs": [1.5]}, {"fetchMs": [-1]},
            {"tiePolicy": "other"}, {"tiePolicy": True}, {"firstSeen": "c"}, {"firstSeen": None},
            {"blockReward": -1}, {"blockReward": 0}, {"blockReward": 1_000_001}, {"blockReward": True},
            {"blockReward": "2"}, {"blockReward": float("inf")}, {"blockReward": float("nan")},
            {"persistenceRule": "other"}, {"persistenceRule": None}, {"persistenceRule": ["strict"]},
            {"persistenceRule": "unlimited", "persistenceMs": [1000, 60000]},
            {"persistenceMs": [False]}, {"otherWeights": []}, {"otherWeights": [0]},
            {"otherWeights": [float("inf")]}, {"otherWeights": [1e-300, 1e300]},
            {"cachedMiners": [3]}, {"relayMiners": [1, 1]}, {"cachedMiners": [False]},
            {"privateMiners": [0]}, {"privateMiners": [0, 3]}, {"privateMiners": [0, 0]},
            {"privatePropagationMs": -1}, {"privatePropagationMs": 1.5}, {"privatePropagationMs": True},
            {"comparePrivateRelay": True}, {"comparePrivateRelay": 1},
            {"privateMiners": "all", "comparePrivateRelay": True, "hashrates": list(range(1, 66)), "runs": 1},
            {"privateMiners": "all", "comparePrivateRelay": True, "hashrates": [20, 40], "runs": 600000},
            {"initialDeficit": 2}, {"runs": 0}, {"runs": 1_000_001}, {"horizonSeconds": 0},
            {"seed": True}, {"seed": 2**53}, {"seed": "18446744073709551616"},
            {"seed": "-1"}, {"seed": "１"}, {"seed": 1.5},
            {"hashrates": list(range(1, 7)), "fetchMs": list(range(6)), "persistenceMs": list(range(4))},
            {"hashrates": [20, 30, 40], "runs": 1_000_000},
            {"runs": 1_000_000, "horizonSeconds": 86400},
        ]
        for payload in bad:
            with self.subTest(payload=payload), self.assertRaises(sweep.SweepError):
                sweep.validate_payload(payload)
        config = sweep.validate_payload({"seed": "18446744073709551615"})
        self.assertEqual(config["seed"], "18446744073709551615")


class RunnerTests(unittest.TestCase):
    def test_pairing_progress_and_preserved_results(self):
        calls, snapshots = [], []

        def command(args, timeout, cancel_event):
            calls.append(args)
            self.assertEqual(timeout, 600)
            return fake_result(args)

        config = sweep.validate_payload({
            "hashrates": [40, 20], "fetchMs": [100, 5000], "runs": 2, "seed": "42",
            "minerNames": ["Target", "Public branch", "Third miner"],
            "minerOrder": [2, 0, 1], "baselineHashrates": [30, 35, 35],
        })
        with patch.object(sweep, "ensure_binary") as build, patch.object(sweep, "run_command", side_effect=command):
            result = sweep.run_sweep(config, snapshots.append)
        build.assert_called_once_with(None)
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["completed_scenarios"], 4)
        self.assertEqual(result["total_trials"], 8)
        self.assertEqual(result["config"], config)
        self.assertEqual([s["completed_scenarios"] for s in snapshots], [0, 1, 2, 3, 4, 4])
        self.assertEqual(snapshots[0]["scenarios"], [])
        self.assertEqual(snapshots[1]["status"], "running")
        self.assertEqual(result["scenarios"][0]["result"], json.loads(fake_result(calls[0])))
        for command_args in calls:
            self.assertEqual(command_args[command_args.index("--seed") + 1], "42")
            self.assertEqual(command_args[command_args.index("--runs") + 1], "2")
            self.assertNotIn("--trace-trials", command_args)
        snapshots[1]["config"]["hashrates"].append(90)
        snapshots[1]["config"]["minerNames"][0] = "Changed"
        self.assertEqual(result["config"]["hashrates"], [20, 40])
        self.assertEqual(result["config"]["minerNames"][0], "Target")

    def test_cancellation_preserves_completed_scenarios(self):
        event = threading.Event()
        snapshots = []

        def progress(result):
            snapshots.append(result)
            if result["completed_scenarios"] == 1:
                event.set()

        with patch.object(sweep, "ensure_binary"), patch.object(sweep, "run_command", side_effect=lambda args, *_: fake_result(args)) as command:
            result = sweep.run_sweep({"hashrates": [20, 30, 40]}, progress, event)
        self.assertEqual(command.call_count, 1)
        self.assertEqual(result["status"], "cancelled")
        self.assertEqual(result["completed_scenarios"], 1)
        self.assertEqual(len(result["scenarios"]), 1)
        self.assertEqual(snapshots[-1]["status"], "cancelled")

    def test_cancelled_before_build_and_failed_child(self):
        event = threading.Event()
        event.set()
        with patch.object(sweep, "run_command") as command:
            result = sweep.run_sweep({}, cancel_event=event)
        command.assert_not_called()
        self.assertEqual(result["status"], "cancelled")
        self.assertEqual(result["completed_scenarios"], 0)
        for output in ("not json", '{"x":NaN}', '{}'):
            with self.subTest(output=output), patch.object(sweep, "ensure_binary"), patch.object(sweep, "run_command", return_value=output):
                with self.assertRaises(sweep.SweepError):
                    sweep.run_sweep({})

    def test_cancel_and_timeout_reap_child(self):
        processes = []
        popen = subprocess.Popen

        def launch(*args, **kwargs):
            process = popen(*args, **kwargs)
            processes.append(process)
            return process

        event = threading.Event()
        timer = threading.Timer(0.1, event.set)
        timer.start()
        try:
            with patch.object(sweep.subprocess, "Popen", side_effect=launch), self.assertRaises(sweep.Cancelled):
                sweep.run_command([sys.executable, "-c", "import time; time.sleep(30)"], 10, event)
        finally:
            timer.join()
        self.assertIsNotNone(processes[-1].poll())
        with patch.object(sweep.subprocess, "Popen", side_effect=launch), self.assertRaisesRegex(sweep.SweepError, "time limit"):
            sweep.run_command([sys.executable, "-c", "import time; time.sleep(30)"], 0.05)
        self.assertIsNotNone(processes[-1].poll())
        with self.assertRaisesRegex(sweep.SweepError, "deliberate failure"):
            sweep.run_command([sys.executable, "-c", "import sys; print('deliberate failure', file=sys.stderr); sys.exit(7)"], 5)

    @unittest.skipUnless(os.name == "posix", "Compiler process groups use POSIX sessions")
    def test_cancellation_stops_compiler_descendants(self):
        with tempfile.TemporaryDirectory() as directory:
            heartbeat = Path(directory) / "heartbeat"
            event = threading.Event()
            child_code = (
                "import signal,sys,time; from pathlib import Path; "
                "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                "path=Path(sys.argv[1]); "
                "exec('while True:\\n path.write_text(str(time.monotonic_ns()))\\n time.sleep(0.01)')"
            )
            driver_code = (
                "import subprocess,sys,time; "
                "subprocess.Popen([sys.executable, '-c', sys.argv[1], sys.argv[2]]); "
                "time.sleep(30)"
            )

            def cancel_after_start():
                deadline = time.monotonic() + 2
                while not heartbeat.exists() and time.monotonic() < deadline:
                    time.sleep(0.01)
                event.set()

            waiter = threading.Thread(target=cancel_after_start)
            waiter.start()
            try:
                with self.assertRaises(sweep.Cancelled):
                    sweep.run_command([sys.executable, "-c", driver_code, child_code, str(heartbeat)], 5, event)
            finally:
                waiter.join()
            self.assertTrue(heartbeat.exists())
            last = heartbeat.read_text()
            time.sleep(0.1)
            self.assertEqual(heartbeat.read_text(), last)

    def test_atomic_build_and_failure_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root / "fork-race"
            source = root / "fork_race.cpp"
            binary.write_text("old binary")
            source.write_text("source")
            os.utime(binary, ns=(1, 1))
            with patch.object(sweep, "ROOT", root), patch.object(sweep, "BINARY_PATH", binary), patch.object(sweep, "SOURCE_PATHS", [source]), patch.object(sweep, "find_compiler", return_value=["compiler"]):
                with patch.object(sweep, "run_command", side_effect=sweep.SweepError("compile failed")):
                    with self.assertRaises(sweep.SweepError):
                        sweep.ensure_binary()
                self.assertEqual(binary.read_text(), "old binary")
                self.assertEqual(list(root.glob(".fork-race-build-*")), [])

                def compile_command(command, *_):
                    Path(command[-1]).write_text("new binary")
                    return ""

                with patch.object(sweep, "run_command", side_effect=compile_command) as compiler:
                    sweep.ensure_binary()
                    sweep.ensure_binary()
                self.assertEqual(compiler.call_count, 1)
                self.assertEqual(binary.read_text(), "new binary")
                self.assertEqual(list(root.glob(".fork-race-build-*")), [])


if __name__ == "__main__":
    unittest.main()
