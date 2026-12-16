import assert from "node:assert/strict";
import {test} from "node:test";
import worker from "./worker.mjs";

const env = {
    STALETIP_ACCESS_CLIENT_ID: "test-id",
    STALETIP_ACCESS_CLIENT_SECRET: "test-secret",
};

function request(path, options, bindings = env) {
    return worker.fetch(new Request("https://staletip.pseudoramdom.com" + path, options), bindings);
}

test("both Access secrets are required before contacting the observer", async t => {
    const fetch = t.mock.method(globalThis, "fetch", () => new Response());
    for (const bindings of [{}, {STALETIP_ACCESS_CLIENT_ID: "id"}, {STALETIP_ACCESS_CLIENT_SECRET: "secret"}]) {
        const response = await request("/signet/api/state", {}, bindings);
        assert.equal(response.status, 502);
        assert.equal(response.headers.get("Cache-Control"), "no-store");
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test("the two public observers serve only their own state and downloads", async t => {
    const fetch = t.mock.method(globalThis, "fetch", (url, options) => {
        assert.equal(options.cache, "no-store");
        assert.equal(options.redirect, "manual");
        const headers = new Headers(options.headers);
        assert.equal(headers.get("Cookie"), null);
        assert.equal(headers.get("Authorization"), null);
        assert.equal(headers.get("CF-Access-Client-Id"), env.STALETIP_ACCESS_CLIENT_ID);
        assert.equal(headers.get("CF-Access-Client-Secret"), env.STALETIP_ACCESS_CLIENT_SECRET);
        return Response.json({url}, {headers: {"Set-Cookie": "private=1"}});
    });
    for (const network of ["signet", "testnet5"]) {
        for (const endpoint of ["state", "export"]) {
            const response = await request(`/${network}/api/${endpoint}?extra=ignored`, {
                headers: {
                    Cookie: "client=1", Authorization: "Bearer private",
                    "CF-Access-Client-Id": "visitor", "CF-Access-Client-Secret": "visitor",
                },
            });
            assert.equal(response.status, 200);
            assert.match(response.headers.get("Cache-Control"), /no-store/);
            assert.equal(response.headers.has("Set-Cookie"), false);
            assert.equal(response.headers.has("Content-Disposition"), endpoint === "export");
            assert.equal((await response.json()).url, `https://staletip-api.pseudoramdom.com/${network}/api/${endpoint}`);
        }
    }
    assert.equal(fetch.mock.callCount(), 4);
});

test("an open stream delivers events before the observer disconnects", {timeout: 2000}, async t => {
    const {readable, writable} = new TransformStream();
    t.mock.method(globalThis, "fetch", (url, options) => {
        assert.equal(url, "https://staletip-api.pseudoramdom.com/signet/api/stream");
        assert.equal(new Headers(options.headers).get("CF-Access-Client-Secret"), env.STALETIP_ACCESS_CLIENT_SECRET);
        return new Response(readable, {headers: {"Content-Type": "text/event-stream; charset=utf-8"}});
    });
    const response = await request("/signet/api/stream");
    assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
    const writer = writable.getWriter();
    const reader = response.body.getReader();
    const event = new TextEncoder().encode("event: state\ndata: {}\n\n");
    const [first] = await Promise.all([reader.read(), writer.write(event)]);
    assert.deepEqual(first.value, event);
    await writer.close();
    assert.ok((await reader.read()).done);
});

test("unknown routes and mutations never reach either observer", async t => {
    const fetch = t.mock.method(globalThis, "fetch", () => new Response());
    for (const path of ["/testnet4/api/state", "/signet/api/action", "/signet/api/state/extra", "/api/export", "/missing"]) {
        assert.equal((await request(path)).status, 404);
    }
    assert.equal((await request("/testnet5/api/action", {method: "POST"})).status, 404);
    for (const method of ["POST", "HEAD", "PUT", "DELETE"]) {
        const response = await request("/signet/api/state", {method});
        assert.equal(response.status, 405);
        assert.equal(response.headers.get("Allow"), "GET");
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test("network errors, redirects and unexpected content fail closed", async t => {
    const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("offline"); });
    fetch.mock.mockImplementationOnce(() => Response.redirect("https://example.org/"));
    fetch.mock.mockImplementationOnce(() => new Response("<html>", {headers: {"Content-Type": "text/html"}}));
    for (const status of [401, 403, 500]) {
        fetch.mock.mockImplementationOnce(() => Response.json({}, {status}));
    }
    for (let attempt = 0; attempt < 6; attempt++) {
        const response = await request("/testnet5/api/state");
        assert.equal(response.status, 502);
        assert.equal(response.headers.has("Location"), false);
        assert.match(response.headers.get("Cache-Control"), /no-store/);
    }
    assert.equal(fetch.mock.callCount(), 6);
});
