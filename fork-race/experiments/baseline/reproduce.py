#!/usr/bin/env python3
import argparse
import json
import math
from pathlib import Path
import subprocess


HERE = Path(__file__).resolve().parent
BINARY = HERE.parents[1] / "fork-race"
ROUNDED = {"mean", "se", "m2", "ci95", "probability", "weighted_switch_ms", "cached_hashrate_at_child_pct"}


def verify(expected, actual, path, rounded=False):
    if isinstance(expected, dict) and isinstance(actual, dict) and expected.keys() == actual.keys():
        for key, value in expected.items():
            verify(value, actual[key], f"{path}.{key}", key in ROUNDED)
    elif isinstance(expected, list) and isinstance(actual, list) and len(expected) == len(actual):
        for i, value in enumerate(expected):
            verify(value, actual[i], f"{path}[{i}]", rounded)
    elif rounded and type(expected) in (int, float) and type(actual) in (int, float):
        if not math.isclose(expected, actual, rel_tol=1e-9, abs_tol=1e-12):
            raise SystemExit(f"{path}: expected {expected}, got {actual}")
    elif type(expected) is not type(actual) or expected != actual:
        raise SystemExit(f"{path}: result differs from the saved study")


def main():
    parser = argparse.ArgumentParser(description="Reproduce the million-fork baseline study.")
    parser.add_argument("--traces-only", action="store_true", help="skip the million-trial runs")
    parser.add_argument("--write", action="store_true", help="replace the saved results instead of checking them")
    args = parser.parse_args()
    config = json.loads((HERE / "config.json").read_text())
    if not BINARY.is_file():
        raise SystemExit(f"Build {BINARY} before running this study.")
    scenarios = config["scenarios"]
    jobs = {} if args.traces_only else scenarios.copy()
    for name, source in config["traces"].items():
        jobs[name] = {**scenarios[source], "runs": 1, "trial-offset": config["trial_offset"], "trace-trials": 1}

    for name, overrides in jobs.items():
        if Path(name).name != name or name == "config":
            raise SystemExit(f"Invalid study result name {name!r}")
        path = HERE / f"{name}.json"
        command = [BINARY, "--json"]
        for key, value in {**config["options"], **overrides}.items():
            command.extend([f"--{key}", str(value)])
        print(f"Reproducing {path.name} ...", flush=True)
        raw = subprocess.check_output(command)
        result = json.loads(raw)
        versions = config["model_version"], result["model_version"]
        verify_legacy = versions == (5, 7) and not args.write
        if versions[0] != versions[1] and not verify_legacy:
            raise SystemExit(f"{path.name}: model version differs from config.json")
        if args.write:
            path.write_bytes(raw)
        else:
            expected = json.loads(path.read_bytes())
            if verify_legacy and expected["model_version"] == 5:
                # The published model had only the strict deadline. Compare every other field.
                expected["model_version"] = 7
                expected["config"].update(submit_delay_ms=0, tie_policy="first-seen", first_seen="b")
                expected["config"]["block_reward"] = 1
                expected["config"]["persistence_rule"] = "strict"
                for case in expected["cases"]:
                    metrics = case["metrics"]
                    metrics.update(target_value=metrics["target_rewards"], accepted_value=metrics["accepted_rewards"])
                for row in expected["comparisons"]:
                    row.update(target_value_difference=row["target_reward_difference"],
                               nonzero_value_trials=row["nonzero_reward_trials"])
                # Model 5 has no paired distribution for marginal incentives.
                for row in result["comparisons"]:
                    row.pop("nonzero_marginal_trials")
                    row.pop("marginal_share_incentive")
                    for metric in ("target_reward_difference", "target_new_reward_difference", "target_value_difference"):
                        gap = row[metric]
                        changed = gap.pop("positive_trials") + gap.pop("negative_trials")
                        gap.pop("positive_sum")
                        gap.pop("negative_sum")
                        # Verify even the old normal intervals, reconstructed only for comparison.
                        if changed < 30 and gap["se"] is not None:
                            if gap["ci95"] is not None:
                                raise SystemExit(f"{path.name}: sparse gap has a normal interval")
                            width = 1.96 * gap["se"]
                            gap["ci95"] = [gap["mean"] - width, gap["mean"] + width]
            verify(expected, result, path.name)
    print(f"{'Wrote' if args.write else 'Verified'} {len(jobs)} results.")


if __name__ == "__main__":
    main()
