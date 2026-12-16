import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {extname, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

import {cases, compare, runNative, maxSeed} from "./engine.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const project = fileURLToPath(new URL("../", import.meta.url));
const files = resolve(process.argv[2] ?? join(project, "dist"));
const standalone = process.argv[3];
const vpsArchive = process.argv[4];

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
    assert.match(await page.innerText("#rrSummary"), /B worth 2.125×/);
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

async function checkStudy(page) {
    await page.locator("#studyTitle").waitFor({state: "visible"});
    assert.equal(await page.title(), "Mining Simulation");
    assert.equal(await page.innerText(".site-title"), "Mining Simulation");
    assert.equal(await page.locator(".wordmark, .relay-home").count(), 0);
    assert.deepEqual(await page.locator("#persistence li strong").allTextContents(),
        ["Strict deadline.", "Resolve a tie.", "No deadline."]);
    const step = (id, name) => page.locator("#" + id).getByRole("button", {name, exact: true}).click();
    const tips = id => page.locator("#" + id + " .mining").evaluateAll(nodes => nodes.map(node => node.dataset.block));
    assert.equal(await page.locator("#relayExample .rp-header").count(), 1);
    await step("relayExample", "B3");
    assert.deepEqual(await tips("relayExample"), ["A2", "B3"]);
    await step("relayExample", "Charlie mines");
    assert.deepEqual(await tips("relayExample"), ["A3", "B4"]);
    await step("relayExample", "Replay");
    await step("relayExample", "Pause");
    assert.deepEqual(await tips("relayExample"), ["A2", "A2"]);
    for (const [rule, atDeadline, after] of [["strict", "A2", "A3"], ["tie", "B2", "A3"], ["open", "B2", "B2"]]) {
        await page.check('input[name="exampleRule"][value="' + rule + '"]');
        for (const [time, tip] of [["59 s", "B2"], ["60 s", atDeadline], ["75 s", after], ["90 s", "A4"]]) {
            await step("deadlineExample", time);
            assert.deepEqual(await tips("deadlineExample"), [tip]);
        }
    }
    await step("rewardExample", "59 s");
    assert.deepEqual(await page.locator("#examplePayoffs tbody tr:last-child td").allTextContents(), ["3", "—"]);
    await step("rewardExample", "60 s");
    assert.deepEqual(await page.locator("#examplePayoffs td").allTextContents(), ["2", "2", "1", "0", "3", "2"]);
    assert.equal(await page.locator("#policyGaps td").count(), 6);
    assert.match(await page.innerText("#persistence + #findings"), /earned more by switching immediately/);
    await page.click(".theme-toggle");
    assert.equal(await page.getAttribute(".theme-toggle", "aria-pressed"), "true");
    await page.click(".theme-toggle");
    assert.deepEqual(await page.locator(".race-nav a:visible").allTextContents(), ["Overview", "Replay", "Experiment"]);
    assert.match(await page.innerText("#referencePlot"), /\+80.2/);
    await page.locator("#reference input[value=M]").check();
    assert.match(await page.innerText("#referencePlot"), /\+56.5/);
    assert.match(await page.textContent("#policyGaps"), /−0.009344/);
    await page.selectOption("#delayRule", "strict");
    assert.match(await page.innerText("#delayRows"), /\+0.266/);
    assert.deepEqual(await page.locator("#delayRows td:first-of-type").allTextContents(), ["0", "0"]);
    await page.evaluate(() => { location.hash = "thresholds"; });
    assert.match(await page.innerText("#crossingData"), /42\.6371%[\s\S]+\+0\.00677 pp/);
    await page.locator("#thresholdStudy input[value=M]").check();
    assert.match(await page.innerText("#crossingData"), /30\.5731%/);
    await page.fill("#sweepShare", "52");
    assert.match(await page.getAttribute("#sweepCurve svg", "aria-label"), /At 52 percent/);
    await page.selectOption("#crossingRule", "strict");
    assert.match(await page.innerText("#crossingData"), /−0\.00022 pp/);
    await page.locator("#thresholdStudy input[value=D]").check();
    assert.match(await page.innerText("#crossingData"), /No crossing estimated/);
    await page.selectOption("#crossingVariable", "reward");
    assert.match(await page.innerText("#crossingData"), /62\.87722×/);
    assert.match(await page.innerText("#workerPlot"), /\+133\.8[\s\S]+Too few changes/);
    await page.locator("#preference input[value=M]").check();
    assert.match(await page.innerText("#workerPlot"), /\+76\.8/);
    assert.match(await page.innerText("#networkData"), /\+82\.3[\s\S]+\+79\.1/);
    await page.selectOption("#networkCase", "private");
    assert.match(await page.innerText("#networkData"), /No change observed/);
    await page.selectOption("#networkCase", "tree");
    assert.equal(await page.locator("#relayPaths circle").count(), 9);
    assert.match(await page.innerText("#networkData"), /Nine-miner mesh/);
    assert.match(await page.innerText("#networkUnits"), /60,000 weighted draws/);
    assert.match(await page.innerText("#networkData"), /Too few changes/);
    assert.ok(await page.locator("#alpha").isHidden());
    assert.ok(await page.locator("#studyPreview").isHidden());
    assert.ok(await page.locator("#studyDownload").isHidden());
    await page.click("#reproduce summary");
    const archive = page.waitForEvent("download");
    await page.click("#estimateDownload");
    const {estimates, replays} = JSON.parse(await readFile(await (await archive).path(), "utf8"));
    assert.equal(estimates.grid.open.D.length, 27);
    assert.deepEqual(replays, JSON.parse(await readFile(join(project, "experiments/relay-incentives/results/replays.json"), "utf8")));
    await page.click("#original summary");
    const downloading = page.waitForEvent("download");
    await page.click("#studyDownload");
    const data = JSON.parse(await readFile(await (await downloading).path(), "utf8"));
    for (const [name, actual] of Object.entries(data.runs)) {
        const expected = JSON.parse(await readFile(join(project, "experiments/baseline", name + ".json"), "utf8"));
        assert.deepEqual(actual, expected);
    }
    const totals = result => result.cases.slice(2).map(({metrics}) => Math.round(metrics.target_rewards.mean * result.trials));
    const [hs, hp, bs, bp] = totals(data.runs.main);
    const rows = await page.locator("#original .study-table tbody tr").evaluateAll(items =>
        items.map(row => [...row.querySelectorAll("td")].map(td =>
            Number(td.textContent.replaceAll(",", "").replace("−", "-").replace(" s", "")))));
    assert.deepEqual(rows.slice(0, 2), [[hs, hp, hp - hs], [bs, bp, bp - bs]]);
    for (const [index, run] of ["short", "main", "slow"].entries()) {
        const result = data.runs[run];
        const [a, b, c, d] = totals(result);
        assert.deepEqual(rows[index + 2], [result.config.persistence_ms / 1000, b - a, d - c, (d - c) - (b - a)]);
    }
    await page.click("#studyPublished");
    assert.match(await page.innerText("#rrTime"), /Strict deadline \(60 s\)/);
    await page.click('a[href="#method"]');
    await page.locator("#alpha").waitFor({state: "visible"});
    assert.equal(await page.innerText(".race-nav [aria-current]"), "Overview");
    assert.match(await page.innerText("#boundOutput"), /0.026704/);
    assert.equal(await page.textContent("#strictGap"), "−0.027716");
    assert.equal(await page.textContent("#tieGap"), "−0.011420");
    assert.equal(await page.textContent("#unlimitedGap"), "−0.121615");
    assert.equal(await page.textContent("#strictMarginal"), "−0.019149");
    assert.equal(await page.textContent("#tieMarginal"), "−0.002853");
    assert.equal(await page.textContent("#unlimitedMarginal"), "−0.007691");
    await page.fill("#rho", "1.5");
    assert.equal(await page.textContent("#unlimitedGap"), "−0.064653");
    assert.equal(await page.textContent("#unlimitedMarginal"), "+0.032182");
    await page.fill("#rho", "1");
    await page.fill("#tau", "0");
    assert.equal(Number(await page.textContent("#strictGap")), 0);
    assert.equal(Number(await page.textContent("#tieGap")), 0);
    assert.equal(await page.textContent("#unlimitedGap"), "−0.121615");
    await page.fill("#alpha", "25");
    await page.fill("#tau", "3");
    assert.equal(await page.inputValue("#alpha"), "25");
    await page.click("#boundRun");
    await waitForStatus(page, "Complete");
    const bounded = await readExport(page);
    const config = bounded.scenarios[0].result.config;
    assert.deepEqual(config.hashrates_pct, [25, 37.5, 37.5]);
    assert.equal(config.initial_deficit, 1);
    assert.equal(config.persistence_rule, "strict");
    assert.equal(config.persistence_ms, 3000);
    assert.equal(config.horizon_ms, 21600000);
    assert.match(await page.innerText("#rrBenchmark"), /predicted gap/);
    assert.equal(config.propagation_ms, 0);
    assert.equal(config.public_child_ms, null);
    compare(bounded.scenarios, nativeSweep(bounded.config).scenarios, "analytical example");
    await page.click('nav a[href="#replay"]');
}

async function checkReplay(page) {
    await page.locator("#replayPlayer").waitFor({state: "visible"});
    assert.ok(await page.locator("#controls").isHidden());
    assert.equal(await page.title(), "Replay · Mining Simulation");
    assert.deepEqual(await page.locator(".race-nav a:visible").allTextContents(), ["Overview", "Replay", "Experiment", "Results"]);
    const blockState = (lane, block) => page.locator(`#${lane} [data-block="${block}"]`).getAttribute("data-state");
    assert.equal(await blockState("rpHeaders", "B"), "header");
    assert.equal(await blockState("rpBlocks", "B"), "header");
    await page.click("#rpPlay");
    assert.equal(await page.innerText("#rpPlay"), "Pause");
    await page.click("#rpPlay");
    await page.click("#rpNext");
    await page.click("#rpPrev");
    assert.equal(await page.inputValue("#rpStep"), "0");

    const setStep = index => page.locator("#rpStep").evaluate((slider, value) => {
        slider.value = value;
        slider.dispatchEvent(new Event("input"));
    }, index);
    await setStep(3);
    assert.equal(await page.innerText("#rpTime"), "23.727 s");
    assert.equal(await blockState("rpHeaders", "B3"), "body");
    assert.equal(await blockState("rpBlocks", "B3"), "validated");
    assert.match(await page.innerText("#rpHeaderTip"), /A2/);
    assert.match(await page.innerText("#rpBlockTip"), /B3/);
    await page.setViewportSize({width: 320, height: 740});
    await setStep(5);
    assert.match(await page.innerText("#rpHeaderReward"), /4 accepted blocks/);
    assert.match(await page.innerText("#rpBlockReward"), /7 accepted blocks/);
    await page.locator("#replayDelay label").last().click();
    await setStep(5);
    for (const id of ["rpHeaderReward", "rpBlockReward"]) assert.match(await page.innerText("#" + id), /4 accepted blocks/);
    await page.locator("#replayDelay label").first().click();
    await setStep(5);
    await page.locator("#replayPolicy label").last().click();
    assert.equal(await page.inputValue("#rpStep"), "5");
    for (const id of ["rpHeaderReward", "rpBlockReward"]) assert.match(await page.innerText("#" + id), /6 accepted blocks/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click("#replayRun");
    await waitForStatus(page, "Complete");
    const batch = await readExport(page);
    assert.equal(batch.config.seed, "42");
    assert.equal(batch.config.runs, 10000);
    assert.deepEqual(batch.config.networkModels, ["forwarding"]);
    assert.deepEqual(batch.config.cachedMiners, []);
    assert.equal(batch.config.publicChildMs, 2000);
    compare(batch.scenarios, nativeSweep(batch.config).scenarios, "repeated replay setup");
    assert.match(await page.innerText("#rrSummary"), /cost Bob 291 blocks/);
    assert.equal(await page.locator("#rrTable tfoot td").last().innerText(), "0");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({width: 1360, height: 900});
    await page.click(".nav-controls");
    console.log("PASS replay: synchronized trace, both choices, mobile results and native-matched fresh batch");
}

async function checkExperimentLanding(page) {
    const diagram = page.locator("#frSetupDiagram");
    const preset = page.locator("#frPreset");
    const run = page.getByRole("button", {name: /run experiment/i});
    await page.locator("#controls").waitFor({state: "visible"});
    assert.ok(await page.locator("#replay").isHidden());
    assert.ok(await preset.isVisible() && await run.isVisible() && await run.isEnabled());
    assert.deepEqual(await preset.locator("option").evaluateAll(options => options.map(option => option.value).sort()),
        ["behind", "cached", "collector", "controlled", "current", "equal-work", "example", "instant",
            "multihop", "negative", "no-deadline", "preview", "private", "published", "reference",
            "resolve-tie", "scheduled", "short", "simple", "slow", "threshold", "tie", "uncached"]);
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
    assert.deepEqual(grid.config, await page.evaluate(() => ({...window.forkRaceLab.replayConfig(true), runs: 5})));
    compare(grid.scenarios, nativeSweep(grid.config).scenarios, "threshold preset");
    assert.equal(await page.locator(".fr-heatmap table").count(), 2);
    assert.equal(await page.locator(".fr-heatmap button").count(), 32);
    await page.locator(".fr-heatmap button").last().click();
    const selected = '.fr-heatmap [data-scenario="scenario-016"][aria-pressed="true"]';
    assert.equal(await page.locator(selected).count(), 2);
    assert.match(await page.innerText("#frDetailHeading"), /16/);
    await page.selectOption("#frRewardBasis", "new");
    assert.equal(await page.locator(selected).count(), 2);
    assert.match(await page.innerText("#frHeatmaps"), /New accepted/);
    await page.setViewportSize({width: 390, height: 844});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.selectOption("#frRewardBasis", "total");
    await openControls(page);
    await page.selectOption("#frPersistenceRule", "unlimited");
    assert.ok(await page.locator("#frPersistence").isDisabled());
    assert.ok(await page.locator('[data-sweep-toggle="persistenceMs"]').isHidden());
    assert.match(await page.innerText("#frPlan"), /4 setups/);
    await applyPreset(page, "instant");
    assert.ok(await page.locator("#frFirstSeen").isHidden());
    assert.equal(await page.inputValue("#frPersistenceRule"), "strict");
    assert.ok(await page.locator("#frPersistence").isEnabled());
    await page.fill("#frRuns", "128");
    for (const [rule, label, deadline] of [["resolve-tie", "Resolve a tie (60 s)", 60000], ["unlimited", "No deadline", null]]) {
        await page.selectOption("#frPersistenceRule", rule);
        await page.click("#frRun");
        await waitForStatus(page, "Complete");
        const run = await readExport(page);
        assert.equal(run.config.persistenceRule, rule);
        assert.deepEqual(run.config.persistenceMs, [deadline ?? 0]);
        assert.equal(run.scenarios[0].result.config.persistence_rule, rule);
        assert.equal(run.scenarios[0].result.config.persistence_ms, deadline);
        assert.ok((await page.innerText("#rrTime")).includes(label));
        assert.match(await page.innerText("#rrBenchmark"), rule === "unlimited" ? /−0.121615/ : /−0.01142/);
        assert.ok((await page.textContent("#frDetailDescription")).includes(label));
        compare(run.scenarios, nativeSweep(run.config).scenarios, rule);
        await openControls(page);
    }
    await page.fill("#frBlockReward", "1.5");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    assert.match(await page.innerText("#rrBenchmark"), /−0.064653.*\+0.032182/);
    const paid = await readExport(page);
    const payoff = paid.scenarios[0].result.comparisons.find(item => item.name === "persist_minus_honest_blocks");
    const cells = await page.locator("#rrPayoffs tr:visible").filter({hasText: "Stale block relay"}).locator("td").allTextContents();
    for (const [index, metric] of ["target_value_difference", "marginal_share_incentive"].entries()) {
        assert.ok(Math.abs(Number(cells[index].replace("−", "-")) - payoff[metric].mean) < 1e-6);
    }
    await openControls(page);
    await page.fill("#frHorizon", "1");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    assert.match(await page.innerText("#rrResolution"), /workers still mined on opposite branches in 128 forks/);
    await openControls(page);
    await applyPreset(page, "simple");
    await page.setViewportSize({width: 320, height: 720});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await run.isEnabled() && await preset.isVisible());
    console.log("PASS editor: editable diagrams, native-matched sweep and linked heatmaps");
}

async function checkSingleResult(page) {
    await page.setViewportSize({width: 390, height: 844});
    await openControls(page);
    await applyPreset(page, "simple");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    assert.match(await page.innerText("#rrHeadline"), /switching earned 162 more blocks than staying/);
    assert.match(await page.innerText("#rrSummary"), /cost Bob 162 blocks/);
    const modes = ["Ordinary relay", "Stale header relay", "Stale block relay"];
    const displayed = page.locator("#rrTable tbody th:visible");
    assert.deepEqual(await displayed.allTextContents(), modes.slice(1));
    await openControls(page);
    await page.check("#frShowOrdinary");
    await page.click("#navResults");
    await displayed.first().waitFor();
    assert.deepEqual(await displayed.allTextContents(), modes);
    assert.equal(await page.locator("#frDetailBody tr").count(), 6);
    await openControls(page);
    await page.uncheck("#frShowOrdinary");
    await page.click("#navResults");
    await displayed.first().waitFor();
    assert.deepEqual(await displayed.allTextContents(), modes.slice(1));
    assert.equal(await page.locator("#frDetailBody tr").count(), 4);
    assert.deepEqual(await page.locator(".relay-choice dt").allTextContents(), modes.slice(1));
    assert.deepEqual(await page.locator(".rp-heading h2").allTextContents(), modes.slice(1));
    assert.equal(await page.locator("#rrDisplacement tbody tr:first-child td").first().innerText(), "6,974");
    assert.match(await page.innerText("#rrResolution"), /31/);
    assert.match(await page.innerText("#rrUncertainty"), /Rare effects/);
    assert.match(await page.locator("#rrSummary").innerText(), /0 of 10,000 forks/);
    const first = await readExport(page);
    assert.deepEqual(first.config.minerNames, ["Bob", "Alice", "Charlie"]);
    assert.equal(first.config.seed, "1");
    compare(first.scenarios, nativeSweep(first.config).scenarios, "simple preset result");
    await openControls(page);
    await page.fill("#frSeed", "123");
    await page.click("#navResults");
    await page.selectOption("#rrDelay", "5000");
    await page.click("#rrRerun");
    await waitForStatus(page, "Complete");
    const rerun = await readExport(page);
    assert.deepEqual(rerun.config, {...first.config, fetchMs: [5000]});
    compare(rerun.scenarios, nativeSweep(rerun.config).scenarios, "simple preset rerun");
    assert.match(await page.locator("#rrGains").innerText(), /\+4/);
    assert.match(await page.innerText("#rrSettings"), /5 s download/);
    assert.match(await page.innerText("#rrDelaySummary"), /from 1 s to 5 s/);
    assert.equal(await page.locator("#rrDelayTable tbody tr:first-child td:last-child").innerText(), "−4");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click("#rrRestore");
    assert.deepEqual((await readExport(page)).scenarios, first.scenarios);
    await openControls(page);
    assert.equal(await page.inputValue("#frSeed"), "123");
    await page.setViewportSize({width: 1440, height: 900});
    console.log("PASS results: mobile navigation, native-matched 1 s and 5 s runs, original export restored");
}

async function checkDownloadTiming(page) {
    await applyPreset(page, "example");
    assert.equal(await page.inputValue("#frRuns"), "1");
    assert.equal(await page.inputValue("#frSeed"), "42");
    assert.equal(await page.inputValue("#frOffset"), "718980");
    for (const [delay, headers, blocks] of [["1", "4", "7"], ["0.1", "7", "7"], ["5", "4", "4"]]) {
        await page.fill("#frFetch", delay);
        await page.click("#frRun");
        await waitForStatus(page, "Complete");
        const result = await readExport(page);
        assert.deepEqual(result.config.fetchMs, [Number(delay) * 1000]);
        compare(result.scenarios, nativeSweep(result.config).scenarios, "selected fork at " + delay + " s");
        const stay = page.locator("#rrTable tbody tr:visible td:nth-child(3)");
        assert.deepEqual(await stay.allTextContents(), [headers, blocks]);
        assert.equal(await page.locator("#rrDelayComparison").isVisible(), delay !== "1");
        await page.click(".nav-controls");
    }
    await applyPreset(page, "controlled");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    assert.ok(await page.locator("#rrDelayComparison").isHidden());
    await page.click(".nav-controls");
    await page.fill("#frFetch", "5");
    await page.click("#frRun");
    await waitForStatus(page, "Complete");
    assert.match(await page.innerText("#rrDelaySummary"), /totals stayed the same/);
    assert.match(await page.innerText("#rrCoverage"), /65%[\s\S]*30%/);
    console.log("PASS timing: edited delays match native examples and distinguish coverage from rewards");
}

async function checkSinglePage(browser, url) {
    const context = await browser.newContext({offline: url.startsWith("file:")});
    try {
        const errors = [];
        context.on("request", request => {
            const resource = new URL(request.url());
            resource.hash = "";
            if (resource.href !== url && !["blob:", "data:"].includes(resource.protocol)) {
                errors.push(`Unexpected resource in single-file page: ${resource.href}`);
            }
        });
        await context.route(/^https?:/, route => route.request().url() === url
            ? route.continue() : route.abort());
        context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        await page.goto(url);
        const notices = await page.textContent("#frLicenses");
        const fonts = join(project, "web", "fonts");
        for (const file of await readdir(fonts)) {
            if (file.endsWith("-LICENSE.txt")) assert.ok(notices.includes(await readFile(join(fonts, file), "utf8")), file);
        }
        assert.ok(notices.includes(await readFile(join(project, "../LICENSE"), "utf8")));
        await checkStudy(page);
        await checkReplay(page);
        await checkExperimentLanding(page);
        await checkSingleResult(page);
        await checkDownloadTiming(page);
        await checkInterface(page, context);
        assert.deepEqual(errors, []);
    } finally {
        await context.close();
    }
}

async function checkLocalEntries(browser, directory, document) {
    await cp(join(project, "web"), join(directory, "web"), {recursive: true});
    await cp(files, join(directory, "dist"), {recursive: true});
    const page = await browser.newPage({offline: true});
    try {
        const entry = folder => pathToFileURL(join(directory, folder, "index.html")).href;
        const packaged = pathToFileURL(document).href;
        for (const hash of ["#walkthrough", "#relay", "#decision"]) {
            await page.goto(entry("dist") + hash, {waitUntil: "commit"});
            await page.waitForURL(packaged + "#study");
            await page.locator("#study").waitFor({state: "visible"});
        }

        await page.goto(entry("dist") + "#method", {waitUntil: "commit"});
        await page.waitForURL(packaged + "#method");
        await page.locator("#method[open] #alpha").waitFor({state: "visible"});
        await page.goto(entry("web") + "#results", {waitUntil: "commit"});
        await page.waitForURL(packaged + "#controls");
        await page.click("#frRun");
        await waitForStatus(page, "Complete");
        const run = await readExport(page);
        assert.equal(run.config.seed, "42");
        compare(run.scenarios, nativeSweep(run.config).scenarios, "local entry run");
        console.log("PASS local entries: old links open Overview and the source page opens a runnable offline experiment");
    } finally {
        await page.close();
    }
}

async function checkSingleFileDistribution(browser) {
    const directory = await mkdtemp(join(tmpdir(), "fork race "));
    const document = join(directory, "standalone", "index.html");
    try {
        await mkdir(join(directory, "standalone"));
        if (standalone) {
            await copyFile(standalone, document);
        } else {
            execFileSync("python3", [join(project, "scripts", "package-standalone.py"), "--site", files, "--output", document]);
        }
        await checkSinglePage(browser, pathToFileURL(document).href);
        console.log("PASS standalone: the offline HTML matched the native sweep");
        await checkLocalEntries(browser, directory, document);

        const archive = vpsArchive ?? join(directory, "fork-race-vps.tar.gz");
        if (!vpsArchive) {
            execFileSync("python3", [join(project, "scripts", "package-static.py"), "--html", document, "--output", archive]);
        }
        const html = execFileSync("tar", ["-xzOf", archive, "fork-race/standalone/index.html"], {maxBuffer: 16 * 1024 * 1024});
        assert.ok(html.equals(await readFile(document)), "The VPS archive must contain the exact offline HTML");
        const hosted = createServer((request, response) => {
            if (request.method === "GET" && new URL(request.url, "http://localhost").pathname === "/experiment/") {
                response.writeHead(200, {"Content-Type": "text/html; charset=utf-8"}).end(html);
            } else {
                response.writeHead(404).end();
            }
        });
        await new Promise((ok, fail) => hosted.once("error", fail).listen(0, "127.0.0.1", ok));
        try {
            await checkSinglePage(browser, `http://127.0.0.1:${hosted.address().port}/experiment/`);
            console.log("PASS VPS: the archive served the identical HTML and matched the native sweep with no companion files");
        } finally {
            await new Promise(resolve => hosted.close(resolve));
        }
    } finally {
        await rm(directory, {recursive: true, force: true});
    }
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
    await page.goto(origin + "/experiment/#replay");
    await page.locator("#replayPlayer").waitFor({state: "visible"});
    await checkEngine(page);
    const draws = JSON.parse(await readFile(join(project, "experiments/relay-incentives/results/replays.json"), "utf8"));
    for (const draw of draws) {
        const key = draw.name;
        await page.goto(origin + "/experiment/?replay=" + key + "#replay");
        await page.locator(`#replayPlayer[data-example="${key}"]`).waitFor();
        await page.fill("#rpStep", await page.getAttribute("#rpStep", "max"));
        assert.equal(Number((await page.innerText("#rpDelta")).split(" ")[0].replace("−", "-")), draw.delta);
        await page.click("#rpOpenPreset");
        await page.waitForURL(origin + "/experiment/?preset=" + key + "#controls");
        assert.equal(await page.inputValue("#frPreset"), key);
        await page.click("#frRun");
        await waitForStatus(page, "Complete");
        const config = (await readExport(page)).config;
        const trial = await page.evaluate(settings => window.forkRaceBrowser.trace(settings), config);
        assert.equal(trial.target_reward_difference, draw.delta);
        assert.deepEqual(trial.discoveries, draw.discoveries);
        for (const [index, {result}] of trial.cases.entries()) {
            assert.equal(result.rewards[0], draw.cases[index].target);
            assert.equal(result.common_tip, draw.cases[index].common_tip);
            assert.deepEqual(result.blocks.map(b => b.parent), draw.cases[index].parents);
        }
    }
    console.log("PASS study replay links and experiment presets match archived draws");
    assert.deepEqual(errors, []);
    assert.ok(requests.has("fork-race-engine.wasm"));
    await context.close();
    await checkSingleFileDistribution(browser);
} finally {
    try {
        await browser?.close();
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}
