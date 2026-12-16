"""Paired contrasts across matched seed means, preserving within-seed dependence."""
from statistics import mean, stdev
from study import T_CRITICAL


def difference(cases, data, summary, plus, minus, comparison, metric):
    index = {c["name"]: c for c in cases}
    a, b = index[plus], index[minus]
    for k in ("seeds", "draws", "method"):
        if a[k] != b[k]:
            raise ValueError(f"Mismatch in {k}")
    for k in ("horizon_seconds", "miners", "public_child_ms", "persistence_rule",
              "persistence_ms", "fetch_ms"):
        if a["flags"].get(k) != b["flags"].get(k):
            raise ValueError(f"Unmatched discovery inputs for {k}")
    key = comparison, metric
    values = [x[key]["mean"] - y[key]["mean"] for x, y in zip(data[plus], data[minus])]
    mu = mean(values)
    se = stdev(values) / len(values)**0.5
    width = T_CRITICAL[len(values)-1] * se
    sides = [r for r in summary if r["name"] in (plus, minus) and (r["comparison"], r["metric"]) == key]
    supported = (len(sides) == 2 and any(r["low"] is not None for r in sides)
                 and all(r["low"] is not None or r["changed"] == 0 for r in sides)
                 and sum(x != 0 for x in values) >= 5 and se > 0)
    return dict(positive=plus, negative=minus, comparison=comparison, metric=metric, mean=mu, se=se,
                low=mu-width if supported else None, high=mu+width if supported else None)
