import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const native = fileURLToPath(new URL("../fork-race", import.meta.url));
const maxSeed = "18446744073709551615";

const cases = [
    ["published trace", ["--seed=42", "--runs=1", "--trace-trials=1", "--trial-offset=718980",
        "--miners=30,35,35", "--network-model=forwarding", "--public-child-ms=2000", "--cached-miners=none"]],
    ["direct", ["--seed=6101", "--runs=24", "--trace-trials=3"]],
    ["forwarding with scheduled child", [
        "--seed=" + maxSeed, "--trial-offset=19", "--runs=11", "--trace-trials=3",
        "--miners=30,35,35", "--network-model=forwarding", "--peer-links=line",
        "--public-child-ms=2000", "--job-switch-ms=250", "--cached-miners=none",
        "--fetch-miners=2", "--serve-miners=1", "--skip-equal-work-fetch=1", "--private-miners=0,1",
    ]],
    ["one block behind", [
        "--seed=0", "--runs=1", "--trace-trials=1", "--initial-deficit=1", "--horizon-seconds=1",
    ]],
    ["variable reward for B", [
        "--seed=42", "--runs=128", "--trace-trials=2", "--initial-deficit=1",
        "--block-reward=2.06751", "--persistence-rule=unlimited",
    ]],
    ["prefer own block at equal work", [
        "--seed=601", "--runs=64", "--trace-trials=2", "--tie-policy=own-block-first", "--first-seen=a",
        "--submit-delay-ms=150", "--job-switch-ms=250", "--network-model=forwarding",
    ]],
    ["worker submission and job delays", [
        "--seed=511", "--runs=24", "--trace-trials=3", "--submit-delay-ms=200",
        "--job-switch-ms=400", "--network-model=forwarding", "--public-child-ms=2000",
    ]],
    ["resolve a tie", [
        "--seed=42", "--runs=128", "--trace-trials=2", "--initial-deficit=1",
        "--persistence-rule=resolve-tie", "--persistence-ms=600000",
    ]],
    ["no deadline", [
        "--seed=42", "--runs=128", "--trace-trials=2", "--initial-deficit=1",
        "--persistence-rule=unlimited", "--max-deficit=2",
    ]],
    ["selected reward differences", [
        "--seed=42", "--runs=1000", "--trace-differences=2", "--initial-deficit=0",
        "--cached-miners=none", "--propagation-ms=10000", "--fetch-ms=300000", "--persistence-ms=600000",
    ]],
];

// Standard libraries can round floating statistics differently. Compare discrete results and event times exactly.
const rounded = new Set(["mean", "se", "m2", "ci95", "probability", "weighted_switch_ms", "cached_hashrate_at_child_pct"]);
function compare(actual, expected, path, allowRoundoff = false) {
    if (actual === expected) return;
    if (typeof expected === "number" && allowRoundoff) {
        assert.ok(typeof actual === "number" && Math.abs(actual - expected) <= 1e-12 * (1 + Math.abs(expected)),
            `${path}: browser ${actual}, native ${expected}`);
        return;
    }
    if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), path);
        assert.equal(actual.length, expected.length, path);
        expected.forEach((value, index) => compare(actual[index], value, `${path}[${index}]`, allowRoundoff));
    } else if (expected !== null && typeof expected === "object") {
        assert.ok(actual && typeof actual === "object", path);
        assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), path);
        for (const [key, value] of Object.entries(expected)) {
            compare(actual[key], value, `${path}.${key}`, rounded.has(key));
        }
    } else {
        assert.equal(actual, expected, path);
    }
}

function runNative(flags) {
    return JSON.parse(execFileSync(native, flags, {encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60000}));
}

export {cases, compare, runNative, maxSeed};
