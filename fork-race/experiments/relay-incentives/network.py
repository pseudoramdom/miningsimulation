"""Keep the starting state and mining behavior fixed within each comparison."""
from paired import difference
from study import case, run, save

NETWORKS = {
    "line": {},
    "complete": dict(peer_links="complete"),
    "no-alice-service": dict(serve_miners="0,2"),
    "no-charlie-fetch": dict(fetch_miners="0,1"),
    "no-bob-relay": dict(relay_miners="1,2"),
    "no-charlie-relay": dict(relay_miners="0,1"),
    "none": dict(relay_miners="none"),
    "cached": dict(cached_miners="1,2"),
    "private": dict(private_miners="0,2", private_propagation_ms=10),
}
LARGE = dict(miners="30,27,13,10,10,5,3,1,1", peer_links="0-1,1-2,1-3,2-4,2-5,3-6,3-7,4-8")
CASES = []
for start in ("child", "equal"):
    for name, settings in NETWORKS.items():
        CASES.append(case(f"{start}-{name}", scheduled=start == "child", cohort=84000, draws=10000, **settings))
    for name, settings in (("tree", LARGE), ("mesh", {**LARGE, "peer_links": "complete"})):
        CASES.append(case(f"{start}-{name}", scheduled=start == "child", cohort=84100, draws=3000, **settings))
for name in ("line", "complete", "no-alice-service", "private"):
    CASES.append(case(f"long-{name}", hours=6, cohort=84200, draws=5000, **NETWORKS[name]))


if __name__ == "__main__":
    directory, data, summary = run(CASES)
    rows = []
    for c in CASES:
        start, name = c["name"].split("-", 1)
        if name in ("tree", "line"):
            continue
        baseline = "tree" if name == "mesh" else "line"
        for comparison in ("delta", "switch", "headers", "downloads"):
            for metric in ("D", "M"):
                rows.append(difference(CASES, data, summary, c["name"], f"{start}-{baseline}", comparison, metric))
    save(directory / "contrasts.csv", rows)
