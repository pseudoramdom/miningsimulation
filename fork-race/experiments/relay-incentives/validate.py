"""Validate the weighted means with separate ordinary and conditional seeds."""
from study import case, run, save

CASES = []
for prefix, settings in (
    ("line", dict(fetch=30000)),
    ("delayed", dict(fetch=60000, propagation_ms=1000)),
    ("equal", dict(fetch=30000, scheduled=False)),
    ("strict", dict(fetch=30000, rule="strict", seconds=600)),
    ("tie", dict(fetch=30000, rule="tie", seconds=600)),
):
    for method, cohort in (("direct", 81000), ("conditional", 81100)):
        CASES.append(case(prefix + "-" + method, method=method, cohort=cohort, draws=20000, **settings))


def check(summary):
    rows = {(r["name"], r["comparison"], r["metric"]): r for r in summary}
    comparisons = []
    for prefix in ("line", "delayed", "equal", "strict", "tie"):
        effect = "switch" if prefix == "equal" else "delta"
        for metric in ("D", "M"):
            a, b = [rows[prefix + "-" + method, effect, metric] for method in ("direct", "conditional")]
            se = (a["se"]**2 + b["se"]**2)**0.5
            z = abs(a["mean"] - b["mean"]) / se
            comparisons.append(dict(scenario=prefix, comparison=effect, metric=metric, direct=a["mean"],
                                    conditional=b["mean"], direct_se=a["se"], conditional_se=b["se"], z=z))
            if z > 5 or a["low"] is None or b["low"] is None:
                raise ValueError(f"Insufficient agreement or events: {comparisons[-1]}")
    for c in CASES:
        if c["method"] == "conditional":
            w = rows[c["name"], "diagnostic", "weight"]
            if abs(w["mean"] - 1) > 5 * w["se"]:
                raise ValueError("Schedule weights do not normalize")
    return comparisons


if __name__ == "__main__":
    directory, _, summary = run(CASES)
    save(directory / "validation.csv", check(summary))
