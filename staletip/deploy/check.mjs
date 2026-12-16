import assert from "node:assert/strict";
import worker from "../worker.mjs";

const stage = process.argv[2];
assert.ok(["origin", "site", "redirects"].includes(stage), "Choose origin, site or redirects");
setTimeout(() => {
    console.error("Timed out waiting for the observer checks");
    process.exit(1);
}, 60000).unref();
const site = "https://staletip.pseudoramdom.com";
const origin = "https://staletip-api.pseudoramdom.com";

async function get(url) {
    return fetch(url, {redirect: "manual", signal: AbortSignal.timeout(20000)});
}

async function checkStream(response, checkSnapshot) {
    assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let events = 0;
    try {
        while (events < 2) {
            const {value, done} = await reader.read();
            assert.ok(!done, "Stream closed before the second snapshot");
            buffer += value;
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop();
            for (const frame of frames) {
                if (!/^event: state$/m.test(frame)) continue;
                checkSnapshot(JSON.parse(frame.match(/^data: (.+)$/m)[1]));
                events++;
            }
        }
    } finally {
        await reader.cancel();
    }
}

async function checkNetwork(network) {
    const page = `${site}/${network}/`;
    const checkSnapshot = snapshot => {
        assert.equal(snapshot.session.network, network);
        assert.equal(snapshot.session.observer, true);
    };
    if (stage === "redirects") {
        const redirect = await get(`https://staletip-${network}.pseudoramdom.com/`);
        assert.ok([301, 302, 307, 308].includes(redirect.status), `${network} did not redirect`);
        assert.equal(redirect.headers.get("Location"), page);
        await redirect.body?.cancel();
    }
    for (const name of ["state", "export", "stream"]) {
        const url = page + "api/" + name;
        const response = stage === "origin" ? await worker.fetch(new Request(url), process.env) : await get(url);
        assert.equal(response.status, 200, `${network} ${name} returned HTTP ${response.status}`);
        if (name === "stream") await checkStream(response, checkSnapshot);
        else checkSnapshot(await response.json());
        console.log(`PASS ${stage} ${network} ${name}`);
    }
}

if (stage === "origin") {
    assert.ok(process.env.STALETIP_ACCESS_CLIENT_ID && process.env.STALETIP_ACCESS_CLIENT_SECRET,
        "Set both Access credentials locally before checking the origin");
    for (const network of ["signet", "testnet5"]) {
        const denied = await get(`${origin}/${network}/api/state`);
        assert.ok([401, 403].includes(denied.status), `Expected Access denial, got HTTP ${denied.status}`);
        await denied.body?.cancel();
    }
}
await Promise.all(["signet", "testnet5"].map(checkNetwork));
