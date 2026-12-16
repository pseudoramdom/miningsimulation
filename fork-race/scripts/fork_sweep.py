#!/usr/bin/env python3
import argparse
import copy
import itertools
import json
import math
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time


ROOT = Path(__file__).resolve().parents[1]
BINARY_PATH = ROOT / "fork-race"
ENGINE_SOURCES = ("fork_race.cpp", "fork_race.h", "fork_race_options.h", "../xoroshiro128++.h")
SOURCE_PATHS = [ROOT / name for name in ENGINE_SOURCES]
MODEL_VERSION = 7
MAX_SCENARIOS = 128
MAX_TOTAL_TRIALS = 2_000_000
MAX_WORK_SCORE = 252_000_000  # One million one-hour forks on a three-miner line.
MAX_TIME_MS = 86_400_000
NETWORK_WORK_MULTIPLIERS = {"direct": 1, "forwarding": 4}
BUILD_LOCK = threading.Lock()
MINER_METADATA_KEYS = {"minerNames", "minerOrder", "baselineHashrates"}
DEFAULTS = {
    "hashrates": [30],
    "fetchMs": [1000],
    "persistenceRule": "strict",
    "persistenceMs": [60000],
    "otherWeights": [1, 1],
    "initialDeficit": 0,
    "publicChildMs": None,
    "jobSwitchMs": 0,
    "submitDelayMs": 0,
    "tiePolicy": "first-seen",
    "firstSeen": "b",
    "blockReward": 1,
    "skipEqualWorkFetch": False,
    "cachedMiners": [1],
    "relayMiners": "all",
    "fetchMiners": None,
    "serveMiners": None,
    "privateMiners": [],
    "privatePropagationMs": 10,
    "comparePrivateRelay": False,
    "networkModels": ["direct"],
    "peerLinks": "line",
    "staleSourcePeers": [1],
    "runs": 10000,
    "seed": "1",
    "horizonSeconds": 3600,
    "propagationMs": 100,
    "staleHeaderMs": 100,
    "validationMs": 50,
    "maxDeficit": 1,
}


class SweepError(ValueError):
    pass


class Cancelled(Exception):
    pass


def integer(value, name, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise SweepError(f"{name} must be an integer between {minimum} and {maximum}")
    return value


def positive_number(value, name):
    if type(value) not in (int, float):
        raise SweepError(f"{name} must contain positive finite numbers")
    try:
        number = float(value)
    except OverflowError as exc:
        raise SweepError(f"{name} must contain positive finite numbers") from exc
    if not math.isfinite(number) or number <= 0:
        raise SweepError(f"{name} must contain positive finite numbers")
    return number


def dimension(value, name, parser):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SCENARIOS:
        raise SweepError(f"{name} must be a non-empty array with at most {MAX_SCENARIOS} values")
    result = [parser(item, name) for item in value]
    if len(set(result)) != len(result):
        raise SweepError(f"{name} cannot contain duplicate values")
    return sorted(result)


def miner_ids(value, name, count):
    if value == "all":
        return list(range(count))
    if value == "none":
        return []
    if not isinstance(value, list):
        raise SweepError(f"{name} must be a miner ID array, 'all', or 'none'")
    if len(value) > count:
        raise SweepError(f"{name} contains too many miner IDs")
    ids = [integer(item, name, 0, count - 1) for item in value]
    if len(set(ids)) != len(ids):
        raise SweepError(f"{name} cannot contain duplicate miner IDs")
    return sorted(ids)


def peer_links(value, count):
    if isinstance(value, str):
        if value == "complete":
            value = [[left, right] for left in range(count) for right in range(left + 1, count)]
        elif value in ("line", "ring"):
            ring = value == "ring"
            value = [[index, index + 1] for index in range(count - 1)]
            if ring and count > 2:
                value.append([0, count - 1])
        else:
            raise SweepError("peerLinks must be 'line', 'ring', 'complete', or an array of miner-ID pairs")
    if not isinstance(value, list) or len(value) > count * (count - 1) // 2:
        raise SweepError("peerLinks must be an array of distinct undirected miner-ID pairs")
    edges, neighbors = set(), [set() for _ in range(count)]
    for pair in value:
        if not isinstance(pair, list) or len(pair) != 2:
            raise SweepError("Each peerLinks edge must contain two miner IDs")
        left, right = sorted(integer(endpoint, "peerLinks", 0, count - 1) for endpoint in pair)
        if left == right or (left, right) in edges:
            raise SweepError("peerLinks cannot contain self-links or duplicate undirected edges")
        edges.add((left, right))
        neighbors[left].add(right)
        neighbors[right].add(left)
    seen, pending = {0}, [0]
    while pending:
        for neighbor in neighbors[pending.pop()]:
            if neighbor not in seen:
                seen.add(neighbor)
                pending.append(neighbor)
    if len(seen) != count:
        raise SweepError("peerLinks must connect every miner")
    return [list(edge) for edge in sorted(edges)]


def trial_work_score(config, network_model):
    return ((1 + config["horizonSeconds"] / 600) * (len(config["otherWeights"]) + 1) ** 2
            * NETWORK_WORK_MULTIPLIERS[network_model])


def miner_shares(hashrate, weights):
    largest = max(weights)
    relative = [value / largest for value in weights]
    total = math.fsum(relative)
    remaining = 100.0 - hashrate
    miners = [hashrate, *(remaining * value / total for value in relative)]
    miners[-1] = 100.0 - math.fsum(miners[:-1])
    if any(not math.isfinite(value) or value <= 0 for value in miners):
        raise SweepError("Hashrates and otherWeights must give every miner a positive representable share")
    return miners


def validate_miner_metadata(config, count):
    present = MINER_METADATA_KEYS.intersection(config)
    if not present:
        return
    if present != MINER_METADATA_KEYS:
        raise SweepError("minerNames, minerOrder, and baselineHashrates must be provided together")
    names = config["minerNames"]
    if not isinstance(names, list) or len(names) != count or any(
        not isinstance(name, str) or not 1 <= len(name.strip()) <= 80 for name in names
    ):
        raise SweepError("minerNames must contain one non-empty name of at most 80 characters per miner")
    config["minerNames"] = [name.strip() for name in names]
    order = config["minerOrder"]
    if not isinstance(order, list) or len(order) != count or any(type(index) is not int for index in order) or sorted(order) != list(range(count)):
        raise SweepError("minerOrder must map each miner to a distinct row from 0 through the miner count minus 1")
    baseline = config["baselineHashrates"]
    if not isinstance(baseline, list) or len(baseline) != count:
        raise SweepError("baselineHashrates must contain one hash share per miner")
    baseline = [positive_number(value, "baselineHashrates") for value in baseline]
    if any(value >= 100 for value in baseline) or not math.isclose(math.fsum(baseline), 100, rel_tol=0, abs_tol=1e-8):
        raise SweepError("baselineHashrates must sum to 100")
    expected = miner_shares(baseline[0], config["otherWeights"])
    if any(not math.isclose(actual, share, rel_tol=1e-10, abs_tol=1e-8) for actual, share in zip(baseline, expected)):
        raise SweepError("baselineHashrates for the other miners must be proportional to otherWeights")
    config["baselineHashrates"] = baseline


def validate_payload(payload):
    if not isinstance(payload, dict):
        raise SweepError("Sweep configuration must be a JSON object")
    unknown = set(payload) - set(DEFAULTS) - MINER_METADATA_KEYS - {"trialOffset"}
    if unknown:
        raise SweepError("Unknown sweep option: " + ", ".join(sorted(map(str, unknown))))
    config = copy.deepcopy(DEFAULTS)
    config.update(copy.deepcopy(payload))
    config["hashrates"] = dimension(config["hashrates"], "hashrates", positive_number)
    if any(value >= 100 for value in config["hashrates"]):
        raise SweepError("Target hashrates must be greater than 0 and less than 100")
    for name in ("fetchMs", "persistenceMs"):
        config[name] = dimension(config[name], name, lambda value, key: integer(value, key, 0, MAX_TIME_MS))
    config["blockReward"] = positive_number(config["blockReward"], "blockReward")
    if config["blockReward"] > 1_000_000:
        raise SweepError("blockReward must not exceed 1000000")
    if config["tiePolicy"] not in ("first-seen", "own-block-first"):
        raise SweepError("tiePolicy must be 'first-seen' or 'own-block-first'")
    if config["firstSeen"] not in ("a", "b"):
        raise SweepError("firstSeen must be 'a' or 'b'")
    if config["persistenceRule"] not in ("strict", "resolve-tie", "unlimited"):
        raise SweepError("persistenceRule must be 'strict', 'resolve-tie', or 'unlimited'")
    if config["persistenceRule"] == "unlimited":
        if len(config["persistenceMs"]) > 1:
            raise SweepError("Cannot sweep persistenceMs without a deadline")
        config["persistenceMs"] = [0]
    weights = config["otherWeights"]
    if not isinstance(weights, list) or not 1 <= len(weights) <= 31:
        raise SweepError("otherWeights must contain between 1 and 31 positive weights")
    config["otherWeights"] = [positive_number(value, "otherWeights") for value in weights]
    count = len(weights) + 1
    validate_miner_metadata(config, count)
    for name in ("cachedMiners", "relayMiners", "privateMiners", "staleSourcePeers"):
        config[name] = miner_ids(config[name], name, count)
    for name in ("fetchMiners", "serveMiners"):
        if config[name] is not None:
            config[name] = miner_ids(config[name], name, count)
    if type(config["skipEqualWorkFetch"]) is not bool:
        raise SweepError("skipEqualWorkFetch must be true or false")
    models = config["networkModels"]
    if (not isinstance(models, list) or not 1 <= len(models) <= len(NETWORK_WORK_MULTIPLIERS)
            or any(not isinstance(model, str) or model not in NETWORK_WORK_MULTIPLIERS for model in models)
            or len(set(models)) != len(models)):
        raise SweepError("networkModels must contain distinct 'direct' or 'forwarding' values")
    config["peerLinks"] = peer_links(config["peerLinks"], count)
    if len(config["privateMiners"]) == 1:
        raise SweepError("privateMiners must be empty or contain at least two miners")
    if type(config["comparePrivateRelay"]) is not bool:
        raise SweepError("comparePrivateRelay must be true or false")
    if config["comparePrivateRelay"] and not config["privateMiners"]:
        raise SweepError("Choose at least two privateMiners to compare private relay enabled and disabled")
    for name in ("propagationMs", "staleHeaderMs", "validationMs", "privatePropagationMs", "jobSwitchMs", "submitDelayMs"):
        config[name] = integer(config[name], name, 0, MAX_TIME_MS)
    config["initialDeficit"] = integer(config["initialDeficit"], "initialDeficit", 0, 1)
    config["maxDeficit"] = integer(config["maxDeficit"], "maxDeficit", 0, 100)
    config["horizonSeconds"] = integer(config["horizonSeconds"], "horizonSeconds", 1, 86400)
    if config["publicChildMs"] is not None:
        config["publicChildMs"] = integer(config["publicChildMs"], "publicChildMs", 0, config["horizonSeconds"] * 1000 - 1)
        if config["initialDeficit"] != 0:
            raise SweepError("A scheduled public child requires an equal-work starting fork")
    config["runs"] = integer(config["runs"], "runs", 1, 1_000_000)
    if "trialOffset" in config:
        config["trialOffset"] = integer(config["trialOffset"], "trialOffset", 0, 1_000_000 - config["runs"])
    seed = config["seed"]
    if type(seed) is int and 0 <= seed <= 2**53 - 1:
        seed = str(seed)
    if not isinstance(seed, str) or not seed or not seed.isascii() or not seed.isdecimal() or len(seed) > 20:
        raise SweepError("seed must be a decimal unsigned 64-bit integer string")
    if int(seed) > 2**64 - 1:
        raise SweepError("seed must fit an unsigned 64-bit integer")
    config["seed"] = str(int(seed))
    base_scenarios = math.prod(len(config[key]) for key in ("hashrates", "fetchMs", "persistenceMs"))
    base_scenarios *= 2 if config["comparePrivateRelay"] else 1
    total_scenarios = base_scenarios * len(models)
    if total_scenarios > MAX_SCENARIOS:
        raise SweepError(f"Sweep has {total_scenarios} scenarios; reduce the grid to at most {MAX_SCENARIOS}")
    total_trials = total_scenarios * config["runs"]
    if total_trials > MAX_TOTAL_TRIALS:
        raise SweepError(f"Sweep has {total_trials} trials; reduce the grid or runs to at most {MAX_TOTAL_TRIALS} total trials")
    score = base_scenarios * config["runs"] * sum(trial_work_score(config, model) for model in models)
    if score > MAX_WORK_SCORE:
        raise SweepError("Sweep exceeds the work limit; reduce the grid, runs, horizon, or number of miners")
    for hashrate in config["hashrates"]:
        miner_shares(hashrate, config["otherWeights"])
    return config


def scenarios(config):
    private_modes = [False, True] if config["comparePrivateRelay"] else [bool(config["privateMiners"])]
    combinations = itertools.product(config["hashrates"], config["fetchMs"], config["persistenceMs"], private_modes, config["networkModels"])
    return [
        {
            "id": f"scenario-{index:03d}",
            "parameters": {"hashrate": hashrate, "fetchMs": fetch, "persistenceMs": persistence,
                           "privateRelay": private, "networkModel": network},
            "miners": miner_shares(hashrate, config["otherWeights"]),
        }
        for index, (hashrate, fetch, persistence, private, network) in enumerate(combinations, 1)
    ]


def check_cancelled(cancel_event):
    if cancel_event is not None and cancel_event.is_set():
        raise Cancelled()


def stop_process(process):
    def signal_group(value):
        try:
            os.killpg(process.pid, value)
        except ProcessLookupError:
            pass

    if os.name == "posix":
        signal_group(signal.SIGTERM)
    elif process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        if os.name == "posix":
            signal_group(signal.SIGKILL)
        else:
            process.kill()
        process.wait(timeout=2)
    finally:
        if os.name == "posix":
            # A compiler frontend can survive its driver, even after the driver has exited.
            signal_group(signal.SIGKILL)


def run_command(command, timeout, cancel_event=None):
    check_cancelled(cancel_event)
    started = time.monotonic()
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        try:
            process = subprocess.Popen(command, cwd=ROOT, stdout=stdout, stderr=stderr,
                                       start_new_session=os.name == "posix")
        except OSError as exc:
            raise SweepError(f"Unable to start {Path(command[0]).name}: {exc}") from exc
        try:
            while process.poll() is None:
                check_cancelled(cancel_event)
                if time.monotonic() - started > timeout:
                    raise SweepError(f"{Path(command[0]).name} exceeded its {timeout}-second time limit")
                if cancel_event is None:
                    time.sleep(0.05)
                else:
                    cancel_event.wait(0.05)
            check_cancelled(cancel_event)
        finally:
            stop_process(process)
        stderr.seek(0)
        error = stderr.read(8192).decode("utf-8", errors="replace").strip()
        if process.returncode != 0:
            raise SweepError(f"{Path(command[0]).name} failed: {error or 'exit code ' + str(process.returncode)}")
        if stdout.tell() > 32 * 1024 * 1024:
            raise SweepError("Simulation output exceeded 32 MiB")
        stdout.seek(0)
        return stdout.read().decode("utf-8")


def find_compiler():
    candidates = [os.environ["CXX"]] if os.environ.get("CXX") else []
    candidates.extend(["clang++", "clang++-19", "g++"])
    for candidate in candidates:
        try:
            parts = shlex.split(candidate)
        except ValueError as exc:
            raise SweepError("CXX must contain a valid compiler command") from exc
        if parts and shutil.which(parts[0]):
            return parts
    raise SweepError("No C++ compiler found. Install clang++ or set CXX.")


def ensure_binary(cancel_event=None):
    while not BUILD_LOCK.acquire(timeout=0.05):
        check_cancelled(cancel_event)
    try:
        check_cancelled(cancel_event)
        latest_source = max(path.stat().st_mtime_ns for path in SOURCE_PATHS)
        if BINARY_PATH.is_file() and BINARY_PATH.stat().st_mtime_ns >= latest_source:
            return
        descriptor, name = tempfile.mkstemp(prefix=".fork-race-build-", dir=ROOT)
        os.close(descriptor)
        output = Path(name)
        try:
            command = [*find_compiler(), "-O3", "-std=c++20", "fork_race.cpp", "-o", str(output)]
            run_command(command, 120, cancel_event)
            check_cancelled(cancel_event)
            output.replace(BINARY_PATH)
        finally:
            output.unlink(missing_ok=True)
    except OSError as exc:
        raise SweepError(f"Unable to build fork-race: {exc}") from exc
    finally:
        BUILD_LOCK.release()


def scenario_command(config, scenario):
    parameters = scenario["parameters"]
    private_miners = config["privateMiners"] if parameters["privateRelay"] else []
    optional = []
    if config["persistenceRule"] != "unlimited":
        optional.extend(["--persistence-ms", str(parameters["persistenceMs"])])
    if "trialOffset" in config:
        optional.extend(["--trial-offset", str(config["trialOffset"])])
    if config["publicChildMs"] is not None:
        optional.extend(["--public-child-ms", str(config["publicChildMs"])])
    for name, flag in (("fetchMiners", "--fetch-miners"), ("serveMiners", "--serve-miners")):
        if config[name] is not None:
            optional.extend([flag, ",".join(map(str, config[name])) or "none"])
    return [
        str(BINARY_PATH), "--json", "--runs", str(config["runs"]), "--seed", config["seed"],
        "--miners", ",".join(format(value, ".17g") for value in scenario["miners"]),
        "--initial-deficit", str(config["initialDeficit"]),
        "--job-switch-ms", str(config["jobSwitchMs"]),
        "--submit-delay-ms", str(config["submitDelayMs"]),
        "--tie-policy", config["tiePolicy"], "--first-seen", config["firstSeen"],
        "--block-reward", str(config["blockReward"]),
        "--skip-equal-work-fetch", str(int(config["skipEqualWorkFetch"])),
        *optional,
        "--cached-miners", ",".join(map(str, config["cachedMiners"])) or "none",
        "--relay-miners", ",".join(map(str, config["relayMiners"])) or "none",
        "--private-miners", ",".join(map(str, private_miners)) or "none",
        "--private-propagation-ms", str(config["privatePropagationMs"]),
        "--network-model", parameters["networkModel"],
        "--peer-links", ",".join(f"{left}-{right}" for left, right in config["peerLinks"]),
        "--stale-source-peers", ",".join(map(str, config["staleSourcePeers"])) or "none",
        "--horizon-seconds", str(config["horizonSeconds"]),
        "--propagation-ms", str(config["propagationMs"]),
        "--stale-header-ms", str(config["staleHeaderMs"]),
        "--validation-ms", str(config["validationMs"]),
        "--fetch-ms", str(parameters["fetchMs"]),
        "--persistence-rule", config["persistenceRule"],
        "--max-deficit", str(config["maxDeficit"]),
    ]


def reject_constant(value):
    raise ValueError(f"Non-finite JSON number: {value}")


def run_sweep(config, on_progress=None, cancel_event=None):
    config = validate_payload(config)
    planned = scenarios(config)
    started = time.monotonic()
    result = {
        "schema_version": 1,
        "experiment": "fork-race-sweep",
        "config": config,
        "scenario_count": len(planned),
        "total_trials": len(planned) * config["runs"],
        "completed_scenarios": 0,
        "elapsed_ms": 0,
        "status": "running",
        "scenarios": [],
    }

    def progress():
        result["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        if on_progress is not None:
            on_progress(copy.deepcopy(result))

    progress()
    try:
        ensure_binary(cancel_event)
        for scenario in planned:
            check_cancelled(cancel_event)
            raw = run_command(scenario_command(config, scenario), 600, cancel_event)
            try:
                data = json.loads(raw, parse_constant=reject_constant)
            except (ValueError, TypeError) as exc:
                raise SweepError("fork-race returned invalid JSON") from exc
            if (not isinstance(data, dict) or data.get("model") != "conditional-fork-race"
                    or data.get("model_version") != MODEL_VERSION or data.get("schema_version") != 2
                    or not isinstance(data.get("cases"), list) or len(data["cases"]) != 6 or not isinstance(data.get("comparisons"), list)):
                raise SweepError("fork-race returned an unexpected result format")
            result["scenarios"].append({**scenario, "result": data})
            result["completed_scenarios"] += 1
            progress()
        result["status"] = "complete"
    except (Cancelled, KeyboardInterrupt):
        if cancel_event is not None:
            cancel_event.set()
        result["status"] = "cancelled"
    progress()
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run a reproducible parameter sweep of the fork-race experiment.")
    parser.add_argument("--config", type=Path, help="JSON configuration; defaults to a single scenario")
    parser.add_argument("--output", type=Path, help="Write result JSON to this file instead of stdout")
    args = parser.parse_args(argv)
    cancelled = threading.Event()
    try:
        config = json.loads(args.config.read_text()) if args.config else {}

        def report(result):
            print(f"{result['completed_scenarios']}/{result['scenario_count']} scenarios: {result['status']}", file=sys.stderr)

        result = run_sweep(config, report, cancelled)
        encoded = json.dumps(result, allow_nan=False, indent=2) + "\n"
        if args.output:
            args.output.write_text(encoded)
        else:
            sys.stdout.write(encoded)
        return 0 if result["status"] == "complete" else 130
    except KeyboardInterrupt:
        cancelled.set()
        print("Sweep interrupted", file=sys.stderr)
        return 130
    except (OSError, ValueError) as exc:
        print(f"fork-sweep: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
