"""Scheduled A2 at two seconds. Use fresh seeds for threshold confirmation."""
from statistics import mean, stdev

from study import case, run, save, RULES
from thresholds import hash_threshold, reward_threshold

FETCH = (0, 100, 500, 1000, 2000, 5000, 10000)
CASES = []
for rule in RULES:
    for seconds in ((60,) if rule == "open" else (3, 30, 60, 300)):
        for fetch in FETCH:
            main = seconds == 60 and fetch in (1000, 5000)
            CASES.append(case(f"time-{rule}-{seconds}-{fetch}", rule=rule, seconds=seconds,
                              fetch=fetch, draws=25000 if main else 5000))
    for p in range(26, 53):
        CASES.append(case(f"grid-{rule}-{p}", rule=rule, p=p, draws=2500, cohort=82100))
    for hours in (1, 2, 6):
        CASES.append(case(f"horizon-{rule}-{hours}", rule=rule, hours=hours, draws=15000, cohort=82200))
    for fetch in (1000, 5000):
        CASES.append(case(f"raw-{rule}-{fetch}", rule=rule, fetch=fetch, draws=50000,
                          method="direct", cohort=82300))

# Fixed, paired brackets in percentage points. The strict unit reward
# gap has no instantaneous interior crossing at a 60-second deadline.
BRACKETS = {
    ("open", "D"): (41, 42, 42.5, 43, 43.5, 44, 45),
    ("open", "M"): (28, 29, 30, 30.5, 31, 32, 33),
    ("tie", "D"): (46, 48, 49, 50, 51, 52, 54),
    ("tie", "M"): (29, 31, 32, 33, 34, 35, 37),
    ("strict", "M"): (87, 89, 90, 91, 92, 93, 95),
}
for (rule, metric), grid in BRACKETS.items():
    for p in grid:
        CASES.append(case(f"root-{rule}-{metric}-{p}", p=p, rule=rule, draws=7500, hours=6,
                          cohort=82400))


def analyze(data, summary):
    rows, rewards = [], []
    lookup = {(r["name"], r["comparison"], r["metric"]): r for r in summary}
    for (rule, metric), grid in BRACKETS.items():
        names = [f"root-{rule}-{metric}-{p}" for p in grid]
        def matrix(mode):
            return list(zip(*[[seed[mode, metric]["mean"] for seed in data[k]] for k in names]))
        result = hash_threshold(grid, matrix("headers"), matrix("downloads"))
        if any(lookup[k, "delta", metric]["low"] is None for k in names):
            result.update(shift_low=None, shift_high=None)
            if result["status"] == "ok":
                result["status"] = "uncertain"
        rows.append(dict(rule=rule, metric=metric, variable="hash_pct", **result))

    for rule in RULES:
        name = f"horizon-{rule}-6"
        for metric in ("D", "M"):
            # A recovered B pays the same premium to Bob and to the network.
            factor = 1 if metric == "D" else 0.7
            def values(mode, key):
                return [seed[mode, key]["mean"] for seed in data[name]]
            h, b = values("headers", metric), values("downloads", metric)
            hw = [factor * w for w in values("headers", "W")]
            bw = [factor * w for w in values("downloads", "W")]
            result = reward_threshold(h, b, hw, bw)
            if any(lookup[name, "delta", k]["low"] is None for k in (metric, "W")):
                result.update(shift_low=None, shift_high=None)
                if result["status"] == "ok":
                    result["status"] = "uncertain"
            rows.append(dict(rule=rule, metric=metric, variable="reward_multiplier", **result))
            for rho in (0.5, 1, 1.1, 1.25, 1.5, 2, 2.1, 2.5, 3, 10, 60, 65, 70):
                a = [x + (rho - 1) * y for x, y in zip(h, hw)]
                d = [x + (rho - 1) * y for x, y in zip(b, bw)]
                shift = [x - y for x, y in zip(d, a)]
                rewards.append(dict(rule=rule, metric=metric, rho=rho, headers=mean(a),
                                    downloads=mean(d), delta=mean(shift), se=stdev(shift)/len(shift)**0.5))
    return rows, rewards


if __name__ == "__main__":
    directory, data, summary = run(CASES)
    roots, rewards = analyze(data, summary)
    save(directory / "thresholds.csv", roots)
    save(directory / "rewards.csv", rewards)
