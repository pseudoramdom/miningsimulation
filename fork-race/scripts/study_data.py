"""Select matched estimates for the browser from the relay incentives study.

Payoffs are per supplied fork. Paired changes are downloads minus headers,
but threshold reductions are headers minus downloads. Missing interval
bounds mean that the archive withheld the interval for insufficient support.
In the network comparison, zero records whether *no* draw changed the metric.
"""

import csv
import math
from pathlib import Path


RESULTS = Path(__file__).resolve().parents[1] / "experiments/relay-incentives/results"
RULES = {"strict": "strict", "tie": "resolve-tie", "open": "unlimited"}
METRICS = ("D", "M")


def _table(name, *keys):
    rows = {}
    with (RESULTS / f"{name}.csv").open(newline="") as source:
        for row in csv.DictReader(source):
            key = tuple(row[k] for k in keys)
            if key in rows:
                raise ValueError(f"Duplicate {name} row for {key}")
            rows[key] = row
    return rows


def _interval(row, key="mean"):
    prefix = "" if key == "mean" else key + "_"
    low, high = row[prefix + "low"], row[prefix + "high"]
    if bool(low) != bool(high) or (low and float(low) > float(high)):
        raise ValueError(f"Invalid interval for {key} in {row}")
    return dict(mean=float(row[key]), low=float(low) if low else None, high=float(high) if high else None)


def _threshold(row):
    result = {key: _interval(row, key) for key in ("headers", "downloads", "shift")}
    if not math.isclose(result["headers"]["mean"] - result["downloads"]["mean"],
                        result["shift"]["mean"], abs_tol=1e-12):
        raise ValueError(f"Inconsistent threshold reduction in {row}")
    return dict(result, status=row["status"])


def study_data():
    conditions = _table("conditions", "group", "name")
    main = _table("main-summary", "name", "comparison", "metric")
    network = _table("network-summary", "name", "comparison", "metric")
    preference = _table("preference", "positive", "negative", "comparison", "metric")
    roots = _table("thresholds", "rule", "metric", "variable")

    def options(group, name, rule="open", pct=30, ms=1000, hours=1, direct=False):
        row = conditions[group, name]
        fields = row["options"].split()
        flags = dict(zip(fields[::2], fields[1::2]))
        if (row["method"] != ("direct" if direct else "conditional")
                or int(row["last_seed"]) - int(row["first_seed"]) != 19
                or flags["--persistence-rule"] != RULES[rule]
                or (rule != "open" and flags["--persistence-ms"] != "60000")
                or flags["--horizon-seconds"] != str(hours * 3600)
                or flags["--fetch-ms"] != str(ms)
                or flags["--miners"].split(",")[0] != str(pct)
                or flags.get("--public-child-ms") != (None if group == "equal" else "2000")):
            raise ValueError(f"Unexpected experimental condition for {name}")
        return flags

    def gaps(name, metric):
        means = {k: float(main[name, k, metric]["mean"]) for k in ("off", "headers", "downloads")}
        delta = _interval(main[name, "delta", metric])
        if not math.isclose(means["downloads"] - means["headers"], delta["mean"], abs_tol=1e-12):
            raise ValueError(f"Inconsistent paired result for {name}, {metric}")
        return dict(means, delta=delta)

    reference, delays, grid, thresholds = {}, {}, {}, {}
    for rule in RULES:
        name = f"horizon-{rule}-6"
        options("main", name, rule, hours=6)
        reference[rule] = {m: gaps(name, m) for m in METRICS}

        delays[rule] = []
        for ms in (1000, 5000):
            weighted, raw = f"time-{rule}-60-{ms}", f"raw-{rule}-{ms}"
            if options("main", weighted, rule, ms=ms) != options("main", raw, rule, ms=ms, direct=True):
                raise ValueError(f"Unmatched direct sample for {weighted}")
            counts = {}
            for m in METRICS:
                row = main[raw, "delta", m]
                if row["method"] != "direct" or int(row["n"]) != 1_000_000:
                    raise ValueError(f"Unexpected sample for {raw}")
                counts[m] = int(row["positive"]) + int(row["negative"])
            estimates = {m: _interval(main[weighted, "delta", m]) for m in METRICS}
            delays[rule].append(dict(ms=ms, counts=counts, **estimates))

        grid[rule] = {m: [] for m in METRICS}
        for pct in range(26, 53):
            name = f"grid-{rule}-{pct}"
            options("main", name, rule, pct=pct)
            for m in METRICS:
                point = gaps(name, m)
                del point["off"]
                grid[rule][m].append(dict(pct=pct, **point))

        thresholds[rule] = {}
        for m in METRICS:
            reward = _threshold(roots[rule, m, "reward_multiplier"])
            crossing = None if (rule, m) == ("strict", "D") else _threshold(roots[rule, m, "hash_pct"])
            thresholds[rule][m] = dict(hash=crossing, reward=reward)

    equal = []
    for timing in ("instant-workers", "submit", "job", "both", "slow"):
        own, first = f"own-{timing}", f"a-{timing}"
        flags = options("equal", own)
        if (flags.pop("--tie-policy") != "own-block-first" or flags["--first-seen"] != "a"
                or flags != options("equal", first)):
            raise ValueError(f"Unmatched policy contrast for {timing}")
        contrast = {m: _interval(preference[own, first, "switch", m]) for m in METRICS}
        equal.append(dict(submit=int(flags["--submit-delay-ms"]), job=int(flags["--job-switch-ms"]), **contrast))

    networks = []
    for group, name in conditions:
        if group != "network" or not name.startswith("child-"):
            continue
        options(group, name)
        entry = dict(name=name[6:], n=int(network[name, "delta", "D"]["n"]))
        for m in METRICS:
            row = network[name, "delta", m]
            entry[m] = dict(_interval(row), zero=int(row["positive"]) + int(row["negative"]) == 0)
        networks.append(entry)

    return dict(reference=reference, delays=delays, grid=grid, thresholds=thresholds,
                equal=equal, network=networks)
