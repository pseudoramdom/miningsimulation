"""Break-even estimates for matched, equally sized, independent seed batches."""

import math
import random


def _crossing(grid, y):
    # Keep the grid fixed across draws. Selecting among several crossings
    # after resampling would mix different roots in the same interval.
    i = next((j for j, value in enumerate(y) if value >= 0), None)
    if i is None or any(value <= 0 for value in y[i + 1:]):
        return None
    if y[i] == 0:
        return grid[i]
    if i == 0:
        return None
    return grid[i - 1] + (grid[i] - grid[i - 1]) * (-y[i - 1]) / (y[i] - y[i - 1])


def _reward_root(values):
    payoff, slope = values
    if slope <= 0:
        return None
    root = 1 - payoff / slope
    return root if root > 0 and math.isfinite(root) else None


def _bootstrap(headers, downloads, size, root, draws, seed):
    if not headers or len(headers) != len(downloads):
        raise ValueError("Supply matching seed rows for both relay policies")
    if not isinstance(draws, int) or draws < 40:
        raise ValueError("Use at least 40 bootstrap draws")
    for matrix in (headers, downloads):
        if any(len(row) != size or not all(map(math.isfinite, row)) for row in matrix):
            raise ValueError("Each seed needs a finite value at every grid point")
    rows = [tuple(h) + tuple(b) for h, b in zip(headers, downloads)]

    def estimate(sample):
        means = [math.fsum(column) / len(sample) for column in zip(*sample)]
        h, b = root(means[:size]), root(means[size:])
        return h, b, None if h is None or b is None else h - b

    rng = random.Random(seed)
    points = estimate(rows)
    samples = [estimate(rng.choices(rows, k=len(rows))) for _ in range(draws)]
    paired = sum(row[2] is not None for row in samples)
    supported = sum(row[:size] != row[size:] for row in rows)
    out = {"draws": draws, "valid_draws": paired}
    for i, name in enumerate(("headers", "downloads", "shift")):
        out[name] = points[i]
        values = sorted(row[i] for row in samples if row[i] is not None)
        # Treat each failed draw as missing in whichever tail makes the
        # interval wider. Discarding such draws would narrow the interval.
        tail = (draws - 1) // 40 - (draws - len(values))
        low = high = None
        if (points[i] is not None and tail >= 0 and len(rows) >= 5
                and (i != 2 or supported >= 5)):
            left, right = values[tail], values[-tail - 1]
            if not math.isclose(left, right, rel_tol=1e-12, abs_tol=1e-13):
                low, high = left, right
        out[name + "_low"], out[name + "_high"] = low, high
    if out["shift"] is None:
        out["status"] = "unbracketed"
    elif out["shift_low"] is None:
        out["status"] = "uncertain"
    else:
        out["status"] = "ok"
    return out


def hash_threshold(grid, headers, downloads, *, draws=2000, seed=73021):
    """Interpolate the unique upward zero of each mean payoff curve.

    Each row is one matched seed, columns follow the increasing hashpower
    grid in percent. Shift is headers minus downloads in percentage points.
    """
    if (len(grid) < 2 or not all(map(math.isfinite, grid))
            or any(a >= b for a, b in zip(grid, grid[1:]))):
        raise ValueError("Supply an increasing hashpower grid")
    return _bootstrap(headers, downloads, len(grid), lambda y: _crossing(grid, y), draws, seed)


def reward_threshold(h, b, hw, bw, *, draws=2000, seed=73021):
    """Solve mean(payoff) + (rho - 1) * mean(slope) = 0 for each policy.

    Inputs are paired seed vectors of unit payoffs (h, b) and derivatives
    with respect to rho (hw, bw). The shift is headers minus downloads.
    """
    if len(h) != len(hw) or len(b) != len(bw):
        raise ValueError("Each payoff needs a corresponding derivative")
    return _bootstrap(list(zip(h, hw)), list(zip(b, bw)), 2, _reward_root, draws, seed)
