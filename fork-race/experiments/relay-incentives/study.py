"""Execute a fixed design, retaining one CSV per independently seeded batch."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import csv
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from fork_study import exact_binomial, T_CRITICAL

RULES = {"strict": "strict", "tie": "resolve-tie", "open": "unlimited"}


def case(name, *, p=30, rule="open", seconds=60, fetch=1000, hours=1,
         draws=5000, cohort=82000, method="conditional", scheduled=True, **options):
    flags = dict(miners=f"{p},{(100-p)/2},{(100-p)/2}", network_model="forwarding",
                 cached_miners="none", fetch_ms=fetch, persistence_rule=RULES[rule],
                 horizon_seconds=3600 * hours)
    if scheduled:
        flags["public_child_ms"] = 2000
    if rule != "open":
        flags["persistence_ms"] = seconds * 1000
    flags.update(options)
    return dict(name=name, flags=flags, method=method, draws=draws, seeds=list(range(cohort, cohort + 20)))


def command(binary, c, seed):
    cmd = [str(binary), c["method"], "--seed", str(seed), "--runs", str(c["draws"])]
    for key, value in c["flags"].items():
        cmd.extend(["--" + key.replace("_", "-"), str(value)])
    return cmd


def execute(binary, directory, cases, workers):
    def batch(job):
        c, seed = job
        path = directory / f"{c['name']}-{seed}.csv"
        if not path.exists():
            raw = subprocess.check_output(command(binary, c, seed))
            temp = path.with_suffix(".tmp")
            temp.write_bytes(raw)
            temp.replace(path)
        rows = {}
        with path.open() as source:
            for row in csv.DictReader(source):
                key = row.pop("comparison"), row.pop("metric")
                rows[key] = {k: float(v) for k, v in row.items()}
        if len(rows) != 21 or not all(math.isfinite(v) for r in rows.values() for v in r.values()):
            raise ValueError(f"Invalid sample in {path}")
        for metric in ("D", "M", "W"):
            means = {k: r["mean"] for (k, m), r in rows.items() if m == metric}
            for a, b in (("downloads", "headers"), ("stay", "switch")):
                if abs(means[a] - means[b] - means["delta"]) > 1e-10:
                    raise ValueError(f"Inconsistent paired contrasts in {path}")
        return rows

    if len({c["name"] for c in cases}) != len(cases):
        raise ValueError("Duplicate condition name")
    directory.mkdir(parents=True, exist_ok=True)
    plan = directory / "plan.json"
    manifest = dict(binary=hashlib.sha256(binary.read_bytes()).hexdigest(), cases=cases)
    if plan.exists() and json.loads(plan.read_text()) != manifest:
        raise ValueError("Use a separate output path for a changed plan or binary")
    plan.write_text(json.dumps(manifest, indent=2) + "\n")
    data = {}
    with ThreadPoolExecutor(max_workers=workers) as pool:
        jobs = [(c, seed) for c in cases for seed in c["seeds"]]
        results = pool.map(batch, jobs)
        for i, c in enumerate(cases, 1):
            data[c["name"]] = [next(results) for _ in c["seeds"]]
            print(f"{i}/{len(cases)} {c['name']}", flush=True)
    return data


def save(path, rows):
    with path.open("w", newline="") as out:
        writer = csv.DictWriter(out, fieldnames=list(rows[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def estimate(c, rows):
    n = len(rows) * c["draws"]
    def total(key):
        return math.fsum(r[key] for r in rows)
    mean = total("mean") / len(rows)
    pos, neg = int(total("positive")), int(total("negative"))
    abs_sum = (total("up") - total("down")) * c["draws"]
    effective = abs_sum**2 / total("squared") if abs_sum else 0
    max_share = max(r["largest"] for r in rows) / abs_sum if abs_sum else 0
    se = math.sqrt(math.fsum((r["mean"] - mean)**2 for r in rows) / (len(rows) * (len(rows) - 1)))
    width = T_CRITICAL[len(rows)-1] * se
    reliable = effective >= 30 and max_share <= 0.1 and se > 0
    low, high = exact_binomial(pos + neg, n) if c["method"] == "direct" else (None, None)
    return dict(n=n, mean=mean, se=se, low=mean-width if reliable else None,
                high=mean+width if reliable else None, positive=pos, negative=neg,
                up=total("up")/len(rows), down=total("down")/len(rows),
                changed=total("mass")/len(rows), freq_low=low, freq_high=high,
                effective=effective, max_share=max_share)


def aggregate(cases, data, directory):
    summary, seeds = [], []
    for c in cases:
        name = c["name"]
        samples = data[name]
        for key in samples[0]:
            summary.append(dict(name=name, comparison=key[0], metric=key[1], method=c["method"],
                                **estimate(c, [r[key] for r in samples])))
        for seed, sample in zip(c["seeds"], samples):
            seeds.append(dict(name=name, seed=seed, **{"_".join(key): r["mean"] for key, r in sample.items()}))
    save(directory / "summary.csv", summary)
    save(directory / "seeds.csv", seeds)
    return summary


def run(cases):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()
    data = execute(args.binary.resolve(), args.directory, cases, args.workers)
    summary = aggregate(cases, data, args.directory)
    return args.directory, data, summary
