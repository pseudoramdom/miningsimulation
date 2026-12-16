import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile, readdir} from "node:fs/promises";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {extname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

import {cases, compare, runNative, maxSeed} from "./engine.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const project = fileURLToPath(new URL("../", import.meta.url));
const files = resolve(process.argv[2] ?? join(project, "dist"));

async function checkEngine(page) {
    await page.evaluate(async () => {
        const {createForkRaceRunner} = await import("./wasm-runner.mjs");
        window.runWasm = await createForkRaceRunner();
    });
    for (const [name, flags] of cases) {
        const args = ["--json", ...flags];
        const expected = runNative(args);
        const actual = await page.evaluate(argv => window.runWasm(Object.freeze(argv)), args);
        compare(actual, expected, name);
        if (name === "selected reward differences") {
            assert.ok(actual.trace_selection.truncated);
            assert.equal(actual.traces.length, 2);
            assert.ok(actual.traces.every(trace => trace.target_reward_difference || trace.target_new_reward_difference));
        }
        console.log(`PASS engine: ${name}, seed ${actual.seed}, ${actual.trials} trials, ${actual.traces.length} traces`);
    }
    await assert.rejects(page.evaluate(() => window.runWasm(["--json", "--invalid-option"])), /invalid-option/);
    const args = ["--json", ...cases[0][1]];
    compare(await page.evaluate(argv => window.runWasm(argv), args), runNative(args), "repeat after invalid arguments");
}

async function waitForStatus(page, status) {
    await page.waitForFunction(wanted => {
        const value = document.querySelector("#frHeaderStatus").textContent;
        if (value === "Run failed" || value === "Run not started") {
            throw new Error(document.querySelector("#frJobError").textContent);
        }
        return value === wanted;
    }, status, {polling: 100});
}

async function readExport(page) {
    const downloading = page.waitForEvent("download");
    await page.click("#frDownload");
    const download = await downloading;
    assert.equal(download.suggestedFilename(), "fork-race-sweep.json");
    return JSON.parse(await readFile(await download.path(), "utf8"));
}

function nativeSweep(config) {
    return JSON.parse(execFileSync("python3", ["-c", [
        "import json, sys, fork_sweep",
        "print(json.dumps(fork_sweep.run_sweep(json.load(sys.stdin))))",
    ].join("\n")], {cwd: join(project, "scripts"), input: JSON.stringify(config), encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60000}));
}

async function checkInterface(page, context) {
    const entry = new URL(page.url());
    entry.hash = "";
    await openControls(page);
    await applyPreset(page, "simple");
    await applyPreset(page, "private");
    await page.locator("details").evaluateAll(details => details.forEach(element => { element.open = true; }));
    await page.selectOption("#frNetworkModel", "compare");
    await page.selectOption("#frDeficit", "controlled");
    await page.fill("#frPublicChild", "2");
    await page.fill("#frJobSwitch", "0.25");
    await page.fill("#frSubmitDelay", "0.075");
    await page.selectOption("#frFirstSeen", "a");
    assert.equal(await page.innerText(".fr-target-row .editor-block"), "Block A");
    await page.selectOption("#frTiePolicy", "own-block-first");
    assert.equal(await page.innerText(".fr-target-row .editor-block"), "Block B");
    await page.fill("#frBlockReward", "0");
    assert.ok(await page.locator("#frRun").isDisabled());
    await page.fill("#frBlockReward", "2.125");
    await page.fill("#frRuns", "4");
    await page.fill("#frSeed", maxSeed);
    await page.fill("#frHorizon", "600");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    assert.equal(await page.locator("#frResultsBody [data-scenario]").count(), 4);

    await context.setOffline(true);
    const sweep = await readExport(page);
    await context.setOffline(entry.protocol === "file:");

    assert.equal(sweep.status, "complete");
    assert.equal(sweep.scenario_count, 4);
    assert.equal(sweep.completed_scenarios, 4);
    assert.equal(sweep.total_trials, 16);
    assert.equal(sweep.config.seed, maxSeed);
    assert.equal(sweep.config.jobSwitchMs, 250);
    assert.equal(sweep.config.submitDelayMs, 75);
    assert.equal(sweep.config.firstSeen, "a");
    assert.equal(sweep.config.tiePolicy, "own-block-first");
    assert.equal(sweep.config.blockReward, 2.125);
    assert.equal(sweep.config.publicChildMs, 2000);
    assert.deepEqual(sweep.config.networkModels, ["direct", "forwarding"]);
    assert.equal(sweep.config.comparePrivateRelay, true);
    const expected = nativeSweep(sweep.config);
    assert.ok(Number.isFinite(sweep.elapsed_ms) && sweep.elapsed_ms >= 0);
    delete sweep.elapsed_ms;
    delete expected.elapsed_ms;
    compare(sweep, expected, "downloaded sweep");
    console.log("PASS interface: four exported configurations matched the native sweep, including the full-width seed");

    const other = await context.newPage();
    await other.goto(entry.href);
    await openControls(other);
    await openControls(page);
    await other.fill("#frRuns", "5000");
    await other.fill("#frSeed", "17");
    await page.fill("#frRuns", "2000");

    let active = 0;
    let peak = 0;
    const track = worker => {
        peak = Math.max(peak, ++active);
        worker.once("close", () => --active);
    };
    page.on("worker", track);
    other.on("worker", track);
    // Cancel on the first progress update, even if a fast machine finishes the next scenario immediately.
    await page.evaluate(() => {
        const progress = document.querySelector("#frProgress");
        const observer = new MutationObserver(() => {
            if (progress.value === progress.max / 4) {
                observer.disconnect();
                document.querySelector("#frCancel").click();
            }
        });
        observer.observe(progress, {attributes: true});
    });
    await Promise.all([page, other].map(tab => tab.locator("#frRun").evaluate(button => button.click())));
    await Promise.all([waitForStatus(page, "Cancelled"), waitForStatus(other, "Complete")]);
    assert.equal(peak, 2, "the two tabs must have independent running workers");

    const partial = await readExport(page);
    assert.equal(partial.status, "cancelled");
    assert.equal(partial.completed_scenarios, 1);
    assert.equal(partial.scenario_count, 4);
    compare(partial.scenarios, nativeSweep(partial.config).scenarios.slice(0, 1), "export after cancel");

    const independent = await readExport(other);
    assert.equal(independent.status, "complete");
    assert.equal(independent.config.seed, "17");
    compare(independent.scenarios, nativeSweep(independent.config).scenarios, "other tab");
    await other.close();

    await openControls(page);
    await page.fill("#frRuns", "1");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    await openControls(page);
    await applyPreset(page, "preview");
    assert.equal(await page.inputValue("#frFirstSeen"), "b");
    assert.equal(await page.inputValue("#frTiePolicy"), "first-seen");
    assert.equal(await page.inputValue("#frSubmitDelay"), "0");
    assert.equal(await page.inputValue("#frBlockReward"), "1");
    console.log("PASS interface: two tabs ran concurrently, exported a matched partial sweep, and reran after cancellation");
}

async function openControls(page) {
    await page.click(".nav-controls");
    await page.locator("#controls").waitFor({state: "visible"});
    await page.locator("#frForm details").evaluateAll(groups => groups.forEach(group => { group.open = true; }));
}

async function applyPreset(page, value) {
    await page.selectOption("#frPreset", value);
    assert.ok(await page.locator("#frPresetState").isHidden());
    assert.ok(await page.locator("#frPresetHelp").isVisible());
}

async function checkExperimentLanding(page) {
    const diagram = page.locator("#frSetupDiagram");
    const preset = page.locator("#frPreset");
    const run = page.getByRole("button", {name: /run experiment/i});
    await page.locator("#controls").waitFor({state: "visible"});
    assert.ok(await preset.isVisible() && await run.isVisible() && await run.isEnabled());
    assert.deepEqual(await preset.locator("option").evaluateAll(options => options.map(option => option.value).sort()),
        ["behind", "collector", "controlled", "current", "equal-work", "example", "instant",
            "multihop", "no-deadline", "preview", "private", "published", "reference",
            "resolve-tie", "short", "simple", "slow", "threshold", "uncached"]);
    assert.equal(await preset.inputValue(), "preview");
    for (const [name, rule] of [["reference", "strict"], ["resolve-tie", "resolve-tie"], ["no-deadline", "unlimited"]]) {
        await applyPreset(page, name);
        assert.equal(await page.inputValue("#frHorizon"), "21600");
        assert.equal(await page.inputValue("#frPersistenceRule"), rule);
    }
    await applyPreset(page, "equal-work");
    assert.equal(await page.inputValue("#frFirstSeen"), "a");
    assert.equal(await page.inputValue("#frTiePolicy"), "own-block-first");
    for (const [name, seconds, persistence] of [["published", "1", "60"], ["short", "1", "3"], ["slow", "5", "60"]]) {
        await applyPreset(page, name);
        assert.equal(await page.inputValue("#frFetch"), seconds);
        assert.equal(await page.inputValue("#frPersistence"), persistence);
        assert.equal(await page.inputValue("#frRuns"), "1000000");
        assert.equal(await page.inputValue("#frSeed"), "42");
        assert.ok(await run.isEnabled());
    }
    await applyPreset(page, "simple");
    const miners = diagram.locator("[data-graph-miner]");
    await miners.nth(2).waitFor({state: "attached"});
    assert.equal(await miners.count(), 3);
    const labels = await miners.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")));
    for (const name of ["Bob", "Alice", "Charlie"]) assert.ok(labels.some(label => label.includes(name)), name);
    await diagram.locator('[data-fork-block="A2"]').waitFor({state: "detached"});
    await page.getByRole("radio", {name: "Study Alice", exact: true}).check();
    const selectedMiner = miners.and(diagram.getByLabel(/target miner/));
    await selectedMiner.and(diagram.getByLabel(/^Alice,/)).waitFor({state: "visible"});
    assert.equal(await selectedMiner.count(), 1);
    await diagram.getByRole("img", {name: /Bob mined A\. Alice, the target, mined B\./}).waitFor({state: "visible"});

    await page.click("#frAddMiner");
    const extra = page.locator("#frMinerRows tr").last();
    assert.equal(await extra.locator('[data-property="name"]').inputValue(), "Dana");
    const minerId = await extra.getAttribute("data-miner-id");
    const node = diagram.locator(`[data-graph-miner="${minerId}"]`);
    await node.waitFor({state: "attached"});
    assert.equal(await miners.count(), 4);
    await extra.locator('[data-property="name"]').fill("Dana & Co");
    await extra.locator('[data-property="hashrate"]').fill("7");
    assert.ok(await run.isDisabled(), "Shares must total 100% before a run");
    const donor = page.locator("#frMinerRows tr").first().locator('[data-property="hashrate"]');
    await donor.fill(String(Number(await donor.inputValue()) - 6));
    assert.ok(await run.isEnabled());
    await node.and(diagram.getByLabel(/Dana & Co/)).and(diagram.getByLabel(/\b7\s*%/)).waitFor({state: "attached"});

    await applyPreset(page, "multihop");
    const network = diagram.locator('[data-network-model="forwarding"]');
    await network.waitFor({state: "attached"});
    assert.equal(await diagram.locator("[data-peer-link]").count(), 3);
    await page.fill("#frFetch", "2.5");
    assert.match(await page.innerText("#frPlan"), /2.5 s download/);
    assert.ok(await page.locator("#frPresetState").isVisible());
    await page.click("#frResetPreset");
    assert.equal(await page.inputValue("#frFetch"), "1");
    assert.ok(await page.locator("#frPresetState").isHidden());
    const varyDelay = page.locator('[data-sweep-toggle="fetchMs"]');
    await varyDelay.check();
    assert.ok(await page.locator("#frFetch").isHidden());
    assert.match(await page.innerText("#frFetchCompared"), /0.1 s .*1 s .*5 s/);
    await page.click("#frFetchCompared");
    assert.ok(await varyDelay.evaluate(node => node === document.activeElement));
    await varyDelay.uncheck();
    assert.ok(await page.locator("#frFetch").isVisible());
    await page.selectOption("#frPeerLayout", "ring");
    await diagram.locator("[data-peer-link]").nth(3).waitFor({state: "attached"});
    assert.equal(await diagram.locator("[data-peer-link]").count(), 4);
    await page.selectOption("#frStaleSource", "all");
    await diagram.locator("[data-source-link]").nth(3).waitFor({state: "attached"});
    await page.selectOption("#frNetworkModel", "compare");
    await diagram.locator('[data-network-model="compare"]').waitFor({state: "attached"});
    await extra.locator("[data-remove-miner]").click();
    await node.waitFor({state: "detached"});
    assert.equal(await miners.count(), 3);

    await applyPreset(page, "collector");
    assert.ok(await page.locator("#frCustomFetch").isChecked());
    assert.equal(await page.locator('#frRoleRows [data-role="fetch"]:checked').count(), 1);
    await applyPreset(page, "uncached");
    assert.equal(await page.locator('#frMinerRows [data-property="cached"]:checked').count(), 1);
    await applyPreset(page, "current");
    assert.equal(await page.locator('#frMinerRows [data-property="cached"]:checked').count(), 2);
    assert.ok(await page.locator("#frServeOption").isHidden());
    await applyPreset(page, "controlled");
    await diagram.locator('[data-fork-block="A2"][data-scheduled="true"]').waitFor({state: "attached"});
    await applyPreset(page, "behind");
    await diagram.locator('[data-fork-block="A2"][data-scheduled="false"]').waitFor({state: "attached"});
    await applyPreset(page, "private");
    const privateMiners = diagram.locator('[data-graph-miner][data-private="true"]');
    await privateMiners.nth(1).waitFor({state: "attached"});
    assert.equal(await privateMiners.count(), 2);
    await applyPreset(page, "threshold");
    await page.locator("#frForm details").evaluateAll(groups => groups.forEach(group => { group.open = true; }));
    await page.fill("#frRuns", "5");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    const grid = await readExport(page);
    assert.equal(grid.scenario_count, 16);
    compare(grid.scenarios, nativeSweep(grid.config).scenarios, "threshold preset");
    console.log("PASS editor: editable diagrams and native-matched sweep");
}

const types = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".css": "text/css", ".woff2": "font/woff2"};
const assets = new Set(await readdir(files));
for (const font of await readdir(join(files, "fonts"))) assets.add("fonts/" + font);
assert.ok(assets.has("index.html") && assets.has("fork-race-engine.wasm"), `Build the static site in ${files} first`);
const requests = new Set();
const server = createServer(async (request, response) => {
    const path = request.url.split("?")[0];
    const file = path === "/experiment/" ? "index.html" : path.slice("/experiment/".length);
    if (request.method !== "GET" || !path.startsWith("/experiment/") || !assets.has(file) || !types[extname(file)]) {
        response.writeHead(404).end();
        return;
    }
    try {
        requests.add(file);
        const bytes = await readFile(join(files, file));
        response.writeHead(200, {"Content-Type": types[extname(file)]}).end(bytes);
    } catch (error) {
        response.writeHead(500).end(String(error));
    }
});
await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
let browser;
try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch();
    const context = await browser.newContext();
    const errors = [];
    await context.route(/^https?:/, route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin || !url.pathname.startsWith("/experiment/") || url.pathname.includes("/api/") || request.method() !== "GET") {
            errors.push(`Unexpected request: ${request.method()} ${url}`);
            return route.abort();
        }
        return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin + "/experiment/");
    await checkEngine(page);
    await checkExperimentLanding(page);
    await checkInterface(page, context);
    assert.deepEqual(errors, []);
    assert.ok(requests.has("fork-race-engine.wasm"));
    await context.close();
} finally {
    try {
        await browser?.close();
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}
