"""Equal-work races without a scheduled public child."""
from study import case, run, save

PREFERENCES = {
    "a": dict(first_seen="a"),
    "own": dict(first_seen="a", tie_policy="own-block-first"),
    "b": dict(first_seen="b"),
}
TIMINGS = {"instant-workers": (0, 0), "submit": (100, 0), "job": (0, 50),
           "both": (100, 50), "slow": (500, 500)}
CASES = []
for pref, options in PREFERENCES.items():
    for timing, (submission, job) in TIMINGS.items():
        CASES.append(case(f"{pref}-{timing}", scheduled=False, draws=10000, cohort=83000,
                          submit_delay_ms=submission, job_switch_ms=job, **options))
    CASES.append(case(f"{pref}-long", scheduled=False, hours=6, draws=15000, cohort=83100, **options))
    CASES.append(case(f"{pref}-raw", scheduled=False, method="direct", draws=50000, cohort=83200, **options))


if __name__ == "__main__":
    from paired import difference
    directory, data, summary = run(CASES)
    rows = []
    for timing in (*TIMINGS, "long", "raw"):
        for metric in ("D", "M"):
            for pref in ("own", "b"):
                rows.append(difference(CASES, data, summary, f"{pref}-{timing}", f"a-{timing}", "switch", metric))
    save(directory / "preference.csv", rows)
