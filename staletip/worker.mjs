const route = /^\/(signet|testnet5)\/api\/(state|stream|export)$/;

function unavailable() {
    return new Response("Observer unavailable", {status: 502, headers: {"Cache-Control": "no-store"}});
}

export default {
    async fetch(request, env) {
        const match = route.exec(new URL(request.url).pathname);
        if (!match) return new Response("Not found", {status: 404});
        if (request.method !== "GET") return new Response("Method not allowed", {status: 405, headers: {Allow: "GET"}});

        const {STALETIP_ACCESS_CLIENT_ID, STALETIP_ACCESS_CLIENT_SECRET} = env;
        if (!STALETIP_ACCESS_CLIENT_ID || !STALETIP_ACCESS_CLIENT_SECRET) return unavailable();

        const [, network, endpoint] = match;
        const url = `https://staletip-api.pseudoramdom.com/${network}/api/${endpoint}`;
        let upstream;
        try {
            upstream = await fetch(url, {
                cache: "no-store",
                redirect: "manual",
                headers: {
                    "CF-Access-Client-Id": STALETIP_ACCESS_CLIENT_ID,
                    "CF-Access-Client-Secret": STALETIP_ACCESS_CLIENT_SECRET,
                },
            });
        } catch {
            return unavailable();
        }

        const type = endpoint === "stream" ? "text/event-stream" : "application/json";
        const received = upstream.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
        if (upstream.status !== 200 || received !== type) {
            upstream.body?.cancel();
            return unavailable();
        }

        const headers = new Headers({
            "Cache-Control": "no-store, no-transform",
            "Content-Type": type + "; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
        });
        if (endpoint === "export") {
            headers.set("Content-Disposition", 'attachment; filename="staletip-session.json"');
        }
        return new Response(upstream.body, {headers});
    },
};
