export const concentrated = [40, 19, 12, 11, 8, 5, 3, 1, 1];
export const equal = Array(100).fill(1);

export function parseShares(input) {
    const values = input.split(",").map(s => s.trim());
    if (values.length < 2 || values.length > 100 || values.some(s => !/^\d+(\.\d{1,2})?$/.test(s) || Number(s) < 0.01)) {
        throw new Error("Enter 2 to 100 positive shares separated by commas. Use at most two decimal places.");
    }
    const shares = values.map(Number);
    const sum = shares.reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 100) > 1e-9) {
        throw new Error(`Shares total ${Number(sum.toFixed(6))}%. Adjust them to total 100%.`);
    }
    return shares.sort((a, b) => b - a);
}

// Antoine Poinsot's uniform-delay approximation, in fractions throughout.
// https://github.com/darosior/miningsimulation/blob/master/plot_stale_rate/plot.py
export function estimate(shares, seconds) {
    const h = shares.map(pct => pct / 100);
    const discovers = share => -Math.expm1(-share * seconds / 600);
    const after = h.map(share => share * discovers(share));
    const allAfter = after.reduce((a, b) => a + b, 0);
    const stale = h.map((share, i) => (1 - share) * discovers(1 - share) + (allAfter - after[i]));
    const network = shares.every(s => s === shares[0]) ? stale[0]
        : h.reduce((sum, share, i) => sum + share * stale[i], 0);
    const revenue = stale.map(rate => (network - rate) / (1 - network));
    return {seconds, stale, network, revenue};
}
