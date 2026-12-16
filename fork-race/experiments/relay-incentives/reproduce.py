"""Verify the archived tables or regenerate them in a separate directory."""
import argparse
import csv
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys

import equal_work
import network
import persistence
import validate
from study import command, HERE, ROOT, case, save

STUDIES = [
    (validate, "verification", ["validation"]),
    (persistence, "main", ["thresholds", "rewards"]),
    (equal_work, "equal", ["preference"]),
    (network, "network", ["contrasts"]),
]


def replays():
    examples = [
        ("scheduled", case("line"), 82300, 29772),
        ("cached", case("line", cached_miners="1,2"), 82300, 29772),
        ("tie", case("own", scheduled=False, first_seen="a", tie_policy="own-block-first"), 83200, 11489),
        ("negative", case("strict", fetch=5000, rule="strict"), 1023, 987229),
    ]
    for name, config, seed, offset in examples:
        config["draws"] = 1
        args = command(ROOT / "fork-race", config, seed)[2:]
        args += ["--trial-offset", str(offset), "--trace-trials", "1", "--json"]
        trace = json.loads(subprocess.check_output([ROOT / "fork-race", *args]))["traces"][0]
        cases = []
        for item in trace["cases"]:
            result = item["result"]
            cases.append(dict(relay=item["relay"], policy=item["policy"], target=result["rewards"][0],
                              common_tip=result["common_tip"], parents=[b["parent"] for b in result["blocks"]]))
        yield dict(name=name, arguments=args, discoveries=trace["discoveries"], cases=cases,
                   delta=trace["target_reward_difference"])


def rows(path):
    with path.open() as src:
        return list(csv.DictReader(src))


def collect(work, dest):
    dest.mkdir(parents=True, exist_ok=False)
    conditions = []
    for module, group, extras in STUDIES:
        path = work / group
        plan = json.loads((path / "plan.json").read_text())
        if plan["cases"] != module.CASES:
            raise ValueError(f"Run plan differs for {group}")
        for c in module.CASES:
            conditions.append(dict(group=group, name=c["name"], method=c["method"], draws=c["draws"],
                                   first_seed=c["seeds"][0], last_seed=c["seeds"][-1],
                                   options=" ".join(command("sample", c, c["seeds"][0])[6:])))
        for table in ["summary", "seeds", *extras]:
            filename = table + ".csv"
            save(dest / (f"{group}-{filename}" if table in ("summary", "seeds") else filename),
                 rows(path / filename))
    save(dest / "conditions.csv", conditions)
    (dest / "replays.json").write_text(json.dumps(list(replays()), indent=2) + "\n")
    sources = [ROOT.parent / "xoroshiro128++.h", ROOT / "fork_race.h", ROOT / "fork_race.cpp",
               ROOT / "fork_race_options.h", ROOT / "scripts/fork_study.py", HERE / "proposal.h",
               HERE / "sample.cpp", HERE / "study.py", HERE / "thresholds.py", HERE / "paired.py",
               *(Path(module.__file__) for module, _, _ in STUDIES)]
    (dest / "sources.sha256").write_text("".join(
        f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(ROOT.parent)}\n" for p in sources))


def verify(dest):
    archive = HERE / "results"
    if sorted(p.name for p in archive.iterdir()) != sorted(p.name for p in dest.iterdir()):
        raise ValueError("Archive file list differs")
    for p in sorted(archive.iterdir()):
        actual = dest / p.name
        if actual.read_bytes() == p.read_bytes():
            continue
        if p.suffix != ".csv":
            raise ValueError(f"{p.name} differs")
        a, b = rows(p), rows(actual)
        if len(a) != len(b):
            raise ValueError(f"Row count differs in {p.name}")
        for i, (x, y) in enumerate(zip(a, b), 2):
            if x.keys() != y.keys():
                raise ValueError(f"Fields differ in {p.name}")
            for k in x:
                if x[k] == y[k]:
                    continue
                if (k in ("n", "positive", "negative", "seed", "valid_draws")
                        or not math.isclose(float(x[k]), float(y[k]), rel_tol=1e-8, abs_tol=1e-12)):
                    raise ValueError(f"{p.name} row {i} field {k} differs")
    print("Verified all saved results, replays and source hashes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("work", type=Path)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--write", type=Path, help="Create a new archive here instead of comparing")
    args = parser.parse_args()
    for module, group, _ in STUDIES:
        subprocess.run([sys.executable, module.__file__, args.binary, args.work / group,
                        "--workers", str(args.workers)], check=True)
    if args.write:
        collect(args.work, args.write)
    else:
        import tempfile
        with tempfile.TemporaryDirectory() as output:
            destination = Path(output) / "results"
            collect(args.work, destination)
            verify(destination)
