import math
import sys


CASES = [(relay, policy) for relay in ("off", "headers", "blocks") for policy in ("honest", "persist")]
WEIGHTS = {
    "persist_minus_honest_off": [-1, 1, 0, 0, 0, 0],
    "persist_minus_honest_headers": [0, 0, -1, 1, 0, 0],
    "persist_minus_honest_blocks": [0, 0, 0, 0, -1, 1],
    "headers_minus_off_honest": [-1, 0, 1, 0, 0, 0],
    "headers_minus_off_persist": [0, -1, 0, 1, 0, 0],
    "blocks_minus_headers_honest": [0, 0, -1, 0, 1, 0],
    "blocks_minus_headers_persist": [0, 0, 0, -1, 0, 1],
    "blocks_minus_off_honest": [-1, 0, 0, 0, 1, 0],
    "blocks_minus_off_persist": [0, -1, 0, 0, 0, 1],
    "added_persistence_incentive_blocks_vs_headers": [0, 0, 1, -1, -1, 1],
    "added_persistence_incentive_blocks_vs_off": [1, -1, 0, 0, -1, 1],
}
PAIR_WEIGHTS = {name: weights for name, weights in WEIGHTS.items() if sum(abs(weight) for weight in weights) == 2}
JOINT_FIELDS = ("reward_joint_moments", "new_reward_joint_moments")
CASE_SHARE_FIELDS = ("target_reward_share", "target_new_reward_share")
SHARE_FIELDS = ("target_reward_share_difference", "target_new_reward_share_difference")
PAIR_COUNTS = tuple(f"{status}_{outcome}" for outcome in ("converged", "resolved", "switched")
                    for status in ("both", "positive_only", "negative_only", "neither"))
PAIR_METRICS = ("convergence_difference_ms_both", "weighted_switch_difference_ms_both", "stale_blocks_difference", "new_stale_blocks_difference",
                "stale_blocks_difference_both_resolved", "new_stale_blocks_difference_both_resolved")
GROUP_NAMES = ("neither", "headers_only", "blocks_only", "both")
GROUP_FIELDS = ("trials", "target_reward_difference_sum", "target_new_reward_difference_sum")


def pool_joint(items):
    contributing = [item for item in items if item["count"]]
    count = sum(item["count"] for item in contributing)
    if not count:
        return {"count": 0, "mean": [0.0] * 12, "m2": [[0.0] * 12 for _ in range(12)]}
    mean = [math.fsum(item["count"] * item["mean"][i] for item in contributing) / count for i in range(12)]
    m2 = [[math.fsum(item["m2"][i][j] + item["count"] * (item["mean"][i] - mean[i])
                    * (item["mean"][j] - mean[j]) for item in contributing) for j in range(12)] for i in range(12)]
    return {"count": count, "mean": mean, "m2": m2}


def ratio_metric(joint, weights):
    count = joint["count"]
    empty = {"count": count, "mean": None, "se": None, "ci95": None}
    if not count:
        return empty
    gradient, terms = [0.0] * 12, []
    for i, weight in enumerate(weights):
        if not weight:
            continue
        target, accepted = joint["mean"][2 * i:2 * i + 2]
        if accepted <= 0:
            return empty
        terms.append(weight * target / accepted)
        gradient[2 * i] = weight / accepted
        gradient[2 * i + 1] = -weight * target / accepted ** 2
    mean = math.fsum(terms)
    terms = [gradient[i] * joint["m2"][i][j] * gradient[j] for i in range(12) for j in range(12)]
    variance_sum = math.fsum(terms)
    # Identical paired cases can leave roundoff after their covariance terms cancel.
    if abs(variance_sum) <= 32 * sys.float_info.epsilon * math.fsum(abs(term) for term in terms):
        variance_sum = 0.0
    se = math.sqrt(max(0, variance_sum) / (count * (count - 1))) if count > 1 else None
    return {"count": count, "mean": mean, "se": se,
            "ci95": [mean - 1.96 * se, mean + 1.96 * se] if se is not None else None}


def apply_shares(result):
    for index, key in enumerate(CASES):
        case = next(case for case in result["cases"] if (case["relay"], case["policy"]) == key)
        weights = [int(i == index) for i in range(6)]
        for joint_key, metric in zip(JOINT_FIELDS, CASE_SHARE_FIELDS):
            case["metrics"][metric] = ratio_metric(result[joint_key], weights)
    for comparison in result["comparisons"]:
        for joint_key, metric in zip(JOINT_FIELDS, SHARE_FIELDS):
            comparison[metric] = ratio_metric(result[joint_key], WEIGHTS[comparison["name"]])


def close(actual, expected):
    if actual is None or expected is None:
        return actual is expected
    return type(actual) in (int, float) and math.isfinite(actual) and math.isclose(actual, expected, rel_tol=1e-8, abs_tol=1e-9)


def validate_metric(metric, expected):
    if not isinstance(metric, dict) or metric.get("count") != expected["count"]:
        raise ValueError("Reporting metric count does not match its source moments")
    if any(not close(metric.get(key), expected[key]) for key in ("mean", "se")):
        raise ValueError("Reporting metric differs from its source moments")
    actual_ci, expected_ci = metric.get("ci95"), expected["ci95"]
    if expected_ci is None:
        if actual_ci is not None:
            raise ValueError("Reporting metric has an unexpected interval")
    elif not isinstance(actual_ci, list) or len(actual_ci) != 2 or any(not close(a, e) for a, e in zip(actual_ci, expected_ci)):
        raise ValueError("Reporting metric interval differs from its source moments")


def validate_joint(joint, count):
    if not isinstance(joint, dict) or type(joint.get("count")) is not int or joint["count"] != count:
        raise ValueError("Joint reward count differs from planned trials")
    mean, m2 = joint.get("mean"), joint.get("m2")
    finite = lambda value: type(value) in (int, float) and math.isfinite(value)
    if (not isinstance(mean, list) or len(mean) != 12 or not all(finite(value) for value in mean)
            or not isinstance(m2, list) or len(m2) != 12
            or any(not isinstance(row, list) or len(row) != 12 or not all(finite(value) for value in row) for row in m2)):
        raise ValueError("Joint reward moments must contain finite 12-dimensional means and covariance sums")
    for i in range(12):
        if mean[i] < 0 or m2[i][i] < -1e-8:
            raise ValueError("Joint reward means and variances must be nonnegative")
        for j in range(12):
            bound = math.sqrt(max(0, m2[i][i]) * max(0, m2[j][j]))
            if (not close(m2[i][j], m2[j][i]) or abs(m2[i][j]) > bound + 1e-8 * max(1, bound)
                    or count <= 1 and not close(m2[i][j], 0)):
                raise ValueError("Joint reward covariance sums are inconsistent")
    if any(mean[2 * i] > mean[2 * i + 1] + 1e-9 for i in range(6)):
        raise ValueError("Target rewards cannot exceed accepted rewards")


def validate_reporting(result):
    count = result["trials"]
    for case in result["cases"]:
        metrics = case["metrics"]
        if metrics["first_displacement_ms"]["count"] != metrics["displaced"]["successes"]:
            raise ValueError("First displacement sample differs from the number of displaced trials")
        for key, metric in case["metrics"].items():
            n = metric.get("count")
            conditional = key in ("convergence_ms_including_settlement", "first_displacement_ms", "weighted_switch_ms", "cached_hashrate_at_child_pct")
            if type(n) is not int or not 0 <= n <= count or not conditional and n != count:
                raise ValueError("Case metric count differs from its sample")
            if "successes" in metric and (type(metric["successes"]) is not int or not 0 <= metric["successes"] <= n):
                raise ValueError("Case outcome counts are invalid")
    for joint_key, target_key, accepted_key, share_key in zip(
            JOINT_FIELDS, ("target_rewards", "target_new_rewards"),
            ("accepted_rewards", "new_accepted_rewards"), CASE_SHARE_FIELDS):
        joint = result.get(joint_key)
        validate_joint(joint, count)
        for index, key in enumerate(CASES):
            case = next(case for case in result["cases"] if (case["relay"], case["policy"]) == key)["metrics"]
            for position, metric_key in ((2 * index, target_key), (2 * index + 1, accepted_key)):
                mean = joint["mean"][position]
                se = math.sqrt(max(0, joint["m2"][position][position]) / (count * (count - 1))) if count > 1 else None
                validate_metric(case[metric_key], {"count": count, "mean": mean, "se": se,
                                                  "ci95": [mean - 1.96 * se, mean + 1.96 * se] if se is not None else None})
            validate_metric(case.get(share_key), ratio_metric(joint, [int(i == index) for i in range(6)]))
    for comparison in result["comparisons"]:
        for joint_key, share_key in zip(JOINT_FIELDS, SHARE_FIELDS):
            validate_metric(comparison.get(share_key), ratio_metric(result[joint_key], WEIGHTS[comparison["name"]]))
    pairs = result.get("paired_outcomes")
    if not isinstance(pairs, list) or len(pairs) != len(PAIR_WEIGHTS) or {pair.get("name") for pair in pairs} != set(PAIR_WEIGHTS):
        raise ValueError("Reporting requires all nine paired outcome comparisons")
    cases = {(case["relay"], case["policy"]): case["metrics"] for case in result["cases"]}
    groups = {group["name"]: group for group in result["displacement_groups"]}
    if (len(result["displacement_groups"]) != len(GROUP_NAMES) or set(groups) != set(GROUP_NAMES)
            or any(type(row.get(field)) is not int for row in groups.values() for field in GROUP_FIELDS)
            or any(not 0 <= row["trials"] <= count for row in groups.values())
            or any(row["trials"] == 0 and any(row[field] for field in GROUP_FIELDS[1:]) for row in groups.values())
            or sum(row["trials"] for row in groups.values()) != count):
        raise ValueError("Displacement groups must partition the supplied forks")
    for relay in ("headers", "blocks"):
        displaced = groups["both"]["trials"] + groups[relay + "_only"]["trials"]
        if any(displaced != cases[relay, policy]["displaced"]["successes"] for policy in ("honest", "persist")):
            raise ValueError("Displacement groups differ from case outcomes")
    total = next(row for row in result["comparisons"] if row["name"] == "added_persistence_incentive_blocks_vs_headers")
    for field in GROUP_FIELDS[1:]:
        if not close(sum(row[field] for row in groups.values()) / count, total[field.removesuffix("_sum")]["mean"]):
            raise ValueError("Displacement group contributions differ from the paired reward difference")
    for pair in pairs:
        if any(type(pair.get(key)) is not int or not 0 <= pair[key] <= count for key in PAIR_COUNTS):
            raise ValueError("Paired outcome counts are invalid")
        weights = PAIR_WEIGHTS[pair["name"]]
        positive = cases[CASES[weights.index(1)]]
        negative = cases[CASES[weights.index(-1)]]
        for outcome in ("converged", "resolved", "switched"):
            if sum(pair[f"{status}_{outcome}"] for status in ("both", "positive_only", "negative_only", "neither")) != count:
                raise ValueError("Paired outcome counts do not cover all trials")
            for name, case in (("positive", positive), ("negative", negative)):
                expected = {"converged": case["convergence_ms_including_settlement"]["count"],
                            "switched": case["weighted_switch_ms"]["count"], "resolved": count - case["unresolved"]["successes"]}[outcome]
                if pair[f"both_{outcome}"] + pair[f"{name}_only_{outcome}"] != expected:
                    raise ValueError("Paired outcome marginal counts differ from case outcomes")
        for metric in PAIR_METRICS:
            expected = {"convergence_difference_ms_both": pair["both_converged"],
                        "weighted_switch_difference_ms_both": pair["both_switched"]}.get(metric, pair["both_resolved"] if metric.endswith("both_resolved") else count)
            value = pair.get(metric)
            if not isinstance(value, dict) or value.get("count") != expected:
                raise ValueError("Paired metric count differs from its matched sample")
            if expected == 0:
                validate_metric(value, {"count": 0, "mean": None, "se": None, "ci95": None})
            elif (type(value.get("mean")) not in (int, float) or not math.isfinite(value["mean"])
                  or expected > 1 and (type(value.get("se")) not in (int, float) or not math.isfinite(value["se"]) or value["se"] < 0)):
                raise ValueError("Paired metric must have finite moments")
            else:
                mean, se = value["mean"], value["se"] if expected > 1 else None
                validate_metric(value, {"count": expected, "mean": mean, "se": se,
                                        "ci95": [mean - 1.96 * se, mean + 1.96 * se] if se is not None else None})
            if metric in ("stale_blocks_difference", "new_stale_blocks_difference"):
                key = metric.removesuffix("_difference")
                if not close(value["mean"], positive[key]["mean"] - negative[key]["mean"]):
                    raise ValueError("Paired stale mean differs from its case means")


def report_rows(condition, result):
    rows = []

    def add(kind, name, metric, value, scale=1, unit="blocks per fork"):
        ci = value.get("ci95") or [None, None]
        seed_ci = value.get("seed_mean_ci95") or [None, None]
        multiply = lambda x: x * scale if x is not None else None
        rows.append({"condition": condition, "kind": kind, "name": name, "metric": metric, "unit": unit,
                     "count": value["count"], "mean": multiply(value.get("mean", value.get("probability"))),
                     "se": multiply(value.get("se")), "ci95_low": multiply(ci[0]), "ci95_high": multiply(ci[1]),
                     "seed_ci95_low": multiply(seed_ci[0]), "seed_ci95_high": multiply(seed_ci[1])})

    for case in result["cases"]:
        for metric, value in case["metrics"].items():
            if metric in CASE_SHARE_FIELDS:
                scale, unit = 100, "percent of accepted rewards"
            elif metric in ("target_value", "accepted_value"):
                scale, unit = 1, "reward units per fork"
            elif metric == "cached_hashrate_at_child_pct":
                scale, unit = 1, "percent of hashpower"
            elif metric.endswith("ms") or metric == "convergence_ms_including_settlement":
                scale, unit = 0.001, "seconds"
            elif "successes" in value:
                scale, unit = 100, "percent of trials"
            else:
                scale, unit = 1, "blocks per fork"
            add("case", f'{case["relay"]}/{case["policy"]}', metric, value, scale, unit)
    for comparison in result["comparisons"]:
        for metric in SHARE_FIELDS:
            add("share_comparison", comparison["name"], metric, comparison[metric], 100, "percentage points")
    for pair in result["paired_outcomes"]:
        for metric in PAIR_METRICS:
            scale, unit = (0.001, "seconds") if metric.endswith("_ms_both") else (1, "blocks per fork")
            add("paired_outcome", pair["name"], metric, pair[metric], scale, unit)
        for metric in PAIR_COUNTS:
            add("paired_count", pair["name"], metric, {"count": result["trials"], "mean": pair[metric]}, 1, "trials")
    for group in result["displacement_groups"]:
        add("displacement_group", group["name"], "trials", {"count": result["trials"], "mean": group["trials"]}, 1, "trials")
        for field in GROUP_FIELDS[1:]:
            value = {"count": result["trials"], "mean": group[field] / result["trials"]}
            add("displacement_group", group["name"], field.removesuffix("_sum"), value, 10000, "blocks per 10,000 supplied forks")
    return rows
