import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";

const {chromium} = createRequire(import.meta.url)("playwright");
const home = process.argv[2] || "http://127.0.0.1:8793/";

async function checkLicenses(page) {
    async function notice(path) {
        const response = await page.request.get(new URL(path, home).href);
        assert.equal(response.status(), 200, path);
        return response.text();
    }
    const license = await readFile(new URL("../LICENSE", import.meta.url), "utf8");
    assert.equal(await notice("fork-race/LICENSE.txt"), license);
    const lab = await notice("signet/LICENSE.txt");
    assert.match(lab, /MIT License[\s\S]*Staletip Lab contributors/);
    assert.equal(await notice("testnet5/LICENSE.txt"), lab);
    for (const font of ["Instrument-Sans", "Newsreader", "JetBrains-Mono"]) {
        assert.match(await notice("fork-race/fonts/" + font + "-LICENSE.txt"), /SIL OPEN FONT LICENSE/);
    }
}

async function checkPropagation(page) {
    const stale = page.locator("#stale-values strong");
    const revenue = page.locator("#revenue-values strong");
    assert.deepEqual(await stale.allTextContents(), ["0.718%", "1.271%", "2.007%"]);
    assert.deepEqual(await revenue.allTextContents(), ["+0.561%", "−0.745%"]);
    await page.click("#competitor-derivation summary");
    const chance = page.locator("#competitor [data-competitor]");
    assert.equal(await chance.innerText(), "0.995%");
    assert.equal(await page.innerText("#simple-rate"), "1.667%");
    const one = page.locator("#one-discovery");
    const multiple = page.locator("#multiple-discoveries");
    assert.equal(await page.innerText("#no-competitor"), "99.005%");
    assert.equal(await one.innerText(), "0.990%");
    assert.equal(await multiple.innerText(), "0.00497%");
    await page.fill("#alice-share", "70");
    assert.equal(await chance.innerText(), "0.499%");
    assert.deepEqual(await stale.allTextContents(), ["0.718%", "1.271%", "2.007%"]);
    await page.fill("#competitor-delay", "5");
    assert.equal(await page.inputValue("#race-delay"), "5");
    assert.equal(await page.inputValue("#alice-share"), "70");
    assert.equal(await chance.innerText(), "0.250%");
    assert.equal(await page.innerText("#simple-rate"), "0.833%");
    assert.equal(await one.innerText(), "0.249%");
    assert.equal(await multiple.innerText(), "0.00031%");
    await page.fill("#alice-share", "99");
    await page.fill("#competitor-delay", "0.1");
    assert.equal(await chance.innerText(), "0.00017%");
    assert.equal(await multiple.innerText(), "<0.00001%");
    await page.press("#alice-share", "End");
    assert.equal(await multiple.innerText(), "0.00000%");
    assert.equal(await chance.innerText(), "0.000%");
    await page.fill("#alice-share", "40");
    await page.fill("#competitor-delay", "10");
    await page.click("#derivation summary");
    assert.ok(await page.locator("#competitor").isVisible());
    assert.ok(await page.locator("#stale-rate-derivation").isVisible());
    await page.check("#samples");
    assert.equal(await page.locator("#stale-chart .sample").count(), 18);
    await page.check("#all");
    assert.equal(await page.locator("#revenue-chart .curve").count(), 8);
    await page.click("#validation summary");
    assert.equal(await page.locator("#runs tr").count(), 6);
    await page.selectOption("#metric", "revenue-7");
    assert.match(await page.locator("#runs tr").last().innerText(), /−/);
    await page.click("#contrast");
    await page.click("[data-step='2']");
    assert.match(await page.innerText("#outcome"), /extends A/);
    assert.equal(await page.inputValue("#delay"), "1");
    await page.press("#delay", "End");
    assert.match(await page.innerText("#outcome"), /before A/);
    assert.equal(await page.inputValue("#revenue-delay"), "20");
    await page.press("#revenue-delay", "Home");
    assert.equal(await page.inputValue("#competitor-delay"), "0");
    assert.equal(await page.innerText("#simple-rate"), "0.000%");
    assert.equal(await chance.innerText(), "0.000%");
    assert.deepEqual(await revenue.allTextContents(), ["0.000%", "0.000%"]);
    await page.selectOption("#axis", "seconds");
    assert.match(await page.textContent("#revenue-chart svg"), /Propagation delay/);
    await page.locator("#revenue-chart svg").click();
    const time = Number(await page.inputValue("#delay"));
    assert.ok(time > 0 && time < 20);
    assert.equal(await page.inputValue("#race-delay"), String(time));
    const initialProfit = await page.innerText("#profits tbody tr:last-child");
    await page.press("#margin", "End");
    assert.notEqual(await page.innerText("#profits tbody tr:last-child"), initialProfit);
    await page.selectOption("#distribution", "equal");
    assert.deepEqual(await revenue.allTextContents(), ["0.000%"]);
    assert.ok(await page.locator("#samples").isDisabled());
    assert.equal(await page.locator(".plot .sample").count(), 0);
    await page.selectOption("#distribution", "custom");
    await page.fill("#shares", "45, 55.1");
    await page.click("#custom button");
    assert.match(await page.innerText("#share-error"), /total 100/);
    await page.fill("#shares", "99.99, 0.01");
    await page.click("#custom button");
    await page.selectOption("#axis", "network");
    const ticks = await page.locator("#revenue-chart svg").evaluate(svg =>
        [...svg.querySelectorAll("text")]
            .filter(t => t.textContent.endsWith("%") && Number(t.getAttribute("x")) > 50)
            .map(t => {
                const {left, right} = t.getBoundingClientRect();
                return {label: t.textContent, left, right};
            }));
    assert.ok(ticks.length >= 2 && ticks.every((t, i) => t.right > t.left && (!i || t.left > ticks[i - 1].right)),
        JSON.stringify(ticks));
    await page.fill("#shares", "45, 55");
    await page.click("#custom button");
    assert.equal(await page.innerText("#share-error"), "");
    assert.match(await page.innerText("#mix"), /55%.*45%/);
    await page.click("#breakdown summary");
    await page.locator("#rates tr").first().waitFor();
    assert.equal(await page.locator("#rates tr").count(), 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}

async function checkObservers(page) {
    const unexpected = [];
    const tip = height => page.locator("#summary").getByText(String(height), {exact: true});
    await page.route("**/api/**", async route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = /^\/(signet|testnet5)\/api\/(state|stream)$/.exec(url.pathname);
        if (request.method() !== "GET" || url.origin !== new URL(home).origin || !path) {
            unexpected.push(request.method() + " " + url.href);
            return route.abort();
        }
        const snapshot = height => ({
            session: {network: path[1], observer: true},
            nodes: [{id: "A", name: "A", running: true, height, mode: "blocks", peers: []}],
        });
        if (path[2] === "state") return route.fulfill({json: snapshot(100)});
        await tip(100).waitFor();
        return route.fulfill({
            contentType: "text/event-stream",
            body: `retry: 60000\nevent: state\ndata: ${JSON.stringify(snapshot(101))}\n\n`,
        });
    });
    for (const name of ["Signet", "Testnet5"]) {
        const url = new URL(name.toLowerCase() + "/", home);
        await page.getByRole("link", {name, exact: true}).click();
        await page.waitForURL(url.href);
        await tip(101).waitFor();
        assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
        assert.equal(await page.getByRole("link", {name, exact: true}).getAttribute("aria-current"), "page");
        assert.equal(await page.locator("a[download]").evaluate(link => link.href), new URL("api/export", url).href);
        assert.equal(await page.locator('[data-lifecycle]:visible, [data-action="clear-events"]:visible, [data-action="add-node"]:visible').count(), 0);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.getByRole("link", {name: "Stale tip relay", exact: true}).click();
    await page.waitForURL(home);
    assert.deepEqual(unexpected, []);
}

const browser = await chromium.launch();
try {
    for (const width of [390, 1360]) {
        const page = await browser.newPage({viewport: {width, height: 900}, colorScheme: "light"});
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("response", response => {
            if (!response.ok() && response.status() >= 400) errors.push(response.url());
        });
        await page.goto(home);
        assert.equal(await page.locator("h1").innerText(), "Stale tip relay");
        assert.equal(await page.locator("#proposal a").first().getAttribute("href"),
            "https://github.com/bitcoin/bips/blob/master/bip-0332.md");
        for (const name of ["Signet", "Testnet5"]) {
            const link = page.getByRole("link", {name, exact: true});
            assert.equal(await link.getAttribute("href"), "./" + name.toLowerCase() + "/");
        }
        for (const state of ["unknown", "block", "header"]) {
            await page.locator('input[value="' + state + '"]').check();
            assert.equal(await page.locator(".fork-map figcaption span:visible").getAttribute("class"), state);
            assert.equal(await page.locator(".branch").isVisible(), state !== "unknown");
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await checkPropagation(page);
        await page.click(".theme-toggle");
        await checkObservers(page);
        await page.getByRole("link", {name: "Explore the mining simulation"}).click();
        await page.waitForURL(new URL("fork-race/", home).href);
        assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
        assert.equal(await page.locator(".site-header nav").count(), 0);
        assert.equal(await page.title(), "Fork Race · pseudoramdom");
        assert.ok(await page.locator(".site-header .wordmark").isVisible());
        assert.ok(await page.locator(".site-header .relay-home").isVisible());
        assert.ok(await page.locator("#studyTitle + .race-nav").isVisible());
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.evaluate(() => document.fonts.ready);
        const frame = () => page.locator(".race-nav, #main > section:visible").evaluateAll(elements =>
            elements.map(element => [element.getBoundingClientRect().left, element.getBoundingClientRect().width]));
        const overview = await frame();
        await page.click("#original summary");
        await page.click("#studyPublished");
        await page.waitForSelector("#rrSingle:visible");
        assert.deepEqual(await frame(), overview);
        assert.equal(await page.innerText("#rrStatus"), "Published results");
        assert.match(await page.innerText("#rrImpact"), /reduced the cost of staying by 3 blocks/);
        assert.ok(await page.evaluate(() => document.querySelector("#rrTable").getBoundingClientRect().bottom
            <= document.querySelector("#rrImpact").getBoundingClientRect().top));
        for (const tab of ["replay", "controls", "study"]) {
            await page.click('.race-nav a[href="#' + tab + '"]');
            await page.waitForSelector("#" + tab + ":visible");
            assert.deepEqual(await frame(), overview);
        }
        if (width === 1360) {
            await page.click("#studyRun");
            await page.waitForFunction(() => {
                const progress = document.querySelector("#frProgress");
                return progress.max === 1000000 && progress.value > 0 && progress.value < progress.max
                    && document.querySelector("#frRemaining").textContent.includes("left");
            });
            assert.ok(await page.locator("#frProgress").isVisible());
            assert.match(await page.innerText("#frProgressLabel"), /of 1,000,000 forks .*%/);
            await page.click("#frCancel");
            await page.waitForFunction(() => document.getElementById("frHeaderStatus").textContent === "Cancelled");
            assert.equal(await page.innerText("#frRemaining"), "");
            await page.click('.race-nav a[href="#study"]');
        }
        await page.click("#studyPreview");
        await page.waitForFunction(() => document.getElementById("frHeaderStatus").textContent === "Complete");
        assert.equal(await page.locator("#rrDisplacement tbody tr:first-child td").first().innerText(), "10,000");
        assert.equal(await page.innerText(".race-nav [aria-current]"), "Results");
        await page.click('a[href="#method"]');
        await page.locator("#method[open] #alpha").waitFor({state: "visible"});
        assert.equal(await page.innerText(".race-nav [aria-current]"), "Overview");
        await page.getByRole("link", {name: "Stale tip relay", exact: true}).click();
        await page.waitForURL(home);
        await page.getByRole("link", {name: "Replay a fork"}).click();
        await page.locator("#replayPlayer").waitFor({state: "visible"});
        assert.equal(await page.innerText(".race-nav [aria-current]"), "Replay");
        assert.equal(await page.title(), "Replay · Fork Race · pseudoramdom");
        assert.ok(await page.locator(".relay-home").evaluate(link => link.getBoundingClientRect().top >= 0));
        assert.deepEqual(errors, []);
        await page.close();
    }
    const reader = await browser.newPage({javaScriptEnabled: false});
    await checkLicenses(reader);
    await reader.goto(home);
    assert.ok(await reader.locator("figcaption .header").isVisible());
    assert.ok(await reader.locator("#propagation table").isVisible());
    assert.ok(await reader.locator(".history svg").isVisible());
    assert.ok(await reader.locator("#charts").isHidden());
    await reader.click("#competitor-derivation summary");
    assert.ok(await reader.locator("#alice-share").isHidden());
    assert.equal(await reader.innerText("#competitor [data-competitor]"), "0.995%");
    assert.equal(await reader.innerText("#multiple-discoveries"), "0.00497%");
    await reader.click('nav a[href="./fork-race/"]');
    await reader.locator("#studyTitle").waitFor({state: "visible"});
    assert.match(await reader.innerText("#findings"), /Bob earned more by switching/);
    assert.ok(await reader.locator("#thresholdStudy").isHidden());
    assert.match(await reader.innerText("#thresholds"), /0\.007 percentage points/);
    await reader.goto(new URL("signet/", home).href);
    assert.ok(await reader.locator(".workspace").isHidden());
    assert.equal(await reader.locator("noscript a").evaluate(link => link.href), new URL("signet/api/export", home).href);
    console.log("PASS overview, propagation, licenses, observer navigation and streams, diagram, theme, simulation, replay and static study");
} finally {
    await browser.close();
}
