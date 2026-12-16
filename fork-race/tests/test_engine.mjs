import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {createForkRaceRunner} from "../dist/wasm-runner.mjs";
import {cases, compare, runNative} from "./engine.mjs";

const wasm = await readFile(new URL("../dist/fork-race-engine.wasm", import.meta.url));
const checkout = fileURLToPath(new URL("../", import.meta.url));
assert.ok(!wasm.includes(checkout), "The browser engine embeds the local checkout path");

const run = await createForkRaceRunner();
for (const [name, flags] of cases) {
    const args = ["--json", ...flags];
    compare(run(args), runNative(args), name);
    console.log("PASS", name);
}
assert.throws(() => run(["--invalid-option"]), /invalid-option/);
const args = ["--json", ...cases[0][1]];
compare(run(args), runNative(args), "reuse after invalid arguments");

const progressArgs = ["--json", "--runs=1000", "--trial-offset=5000"];
const progress = [];
const result = run(progressArgs, completed => progress.push(completed));
assert.ok(progress.length > 0);
assert.ok(progress.every((completed, i) => Number.isInteger(completed)
    && completed > (progress[i - 1] ?? 0) && completed < result.trials));
compare(result, runNative(progressArgs), "progress preserves paired outcomes");
const count = progress.length;
assert.deepEqual(run(progressArgs), result);
assert.equal(progress.length, count, "A reused runner must drop the previous callback");
