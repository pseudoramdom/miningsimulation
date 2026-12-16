# Move both observers to one API hostname

Keep the two current tunnel routes and Caddy sites working through step 4.
The deployed Worker still uses them for data until the new code is live.
The VPS observers, Bitcoin nodes and relay peer can keep running throughout.

## 1. Protect the new hostname

In Cloudflare Zero Trust, open **Access controls → Service credentials →
Service Tokens**. [Create a service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
for the stale tip Worker. Save the ID and secret securely. Record the expiry
date so you can rotate the token before both feeds stop working.

Under **Access controls → Applications**, create a
[self-hosted application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
for the entire hostname `staletip-api.pseudoramdom.com`. Leave the path
empty. Add one **Service Auth** policy with **Include → Service Token**
set to that specific token. Enable **401 Response for Service Auth policies**.
Leave the public website outside this Access application.

In **Workers & Pages → staletip-pseudoramdom-com → Settings → Variables
and Secrets**, add these [runtime secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
Choose **Secret** for both. The build needs neither value.

| Worker secret | Value |
| --- | --- |
| `STALETIP_ACCESS_CLIENT_ID` | Access service token Client ID |
| `STALETIP_ACCESS_CLIENT_SECRET` | Access service token Client Secret |

The Worker performs a [public same-zone fetch](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)
so Access checks each request. It never follows redirects with credentials.
Access protects the origin. State, events and exports remain public through
the Worker, including any host metadata supplied in those responses.

## 2. Add the API site to Caddy

Save a copy of the existing Caddyfile. Add [api.caddy](api.caddy) as a new
site block. Keep your other blocks and any global options. Match your
current tunnel-facing scheme, listener port and private bind settings.
The example assumes HTTP on port 80 on a listener reachable only from the
tunnel. Do not expose a new port to the Internet.

| Permitted GET paths | Upstream after removing the network prefix |
| --- | --- |
| `/signet/api/{state,stream,export}` | `127.0.0.1:8767/api/…` |
| `/testnet5/api/{state,stream,export}` | `127.0.0.1:8768/api/…` |

The sample assumes Caddy can reach host loopback. If Caddy runs on a Docker
bridge, reuse each old site's working `reverse_proxy` destination. The
`header_up Host` must still match the lab's loopback host and actual observer
port. Caddy [streams event streams immediately](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming).
Avoid logging credential headers or buffering the stream.

Validate and reload the combined configuration. These commands assume a
Compose service named `caddy` and the standard path inside the container.
Run them from its Compose project, using the actual service and path.

```sh
docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

## 3. Add one published application route

In **Networking → Tunnels → your existing tunnel → Routes → Add route**,
choose a published application. Use the same Caddy service URL as the
existing routes. Leave the old hosts in place.

| Tunnel field | Setting |
| --- | --- |
| Public hostname | `staletip-api.pseudoramdom.com` |
| Path | Empty, so Caddy receives the full path |
| Service | The existing Caddy listener, including its scheme and port |
| [HTTP Host Header](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/#httphostheader) | `staletip-api.pseudoramdom.com` |

For a [locally managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/),
use this alternative. Insert a rule into the existing `ingress` list before
the catch-all. Replace `http://caddy:80` with the working Caddy service URL.

```yaml
- hostname: staletip-api.pseudoramdom.com
  service: http://caddy:80
  originRequest:
    httpHostHeader: staletip-api.pseudoramdom.com
```

Create a [proxied CNAME](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/)
for the API hostname pointing to the same tunnel. Validate the ingress
and apply your tunnel configuration. Use only one configuration method.
If the service uses HTTPS, preserve TLS verification and use the correct
certificate name for Caddy.

From the website repository root, put the two service-token fields in
`staletip/.dev.vars` as `NAME=value` entries in a private editor. The file
is ignored by Git. Do not put either value in the repository or shell history.

```sh
node --env-file=staletip/.dev.vars staletip/deploy/check.mjs origin
```

This checks anonymous access is denied, then uses the local Worker code
with the token to check both networks, JSON exports and two streamed
snapshots per network. Resolve any failure before proceeding.

## 4. Deploy the Worker and verify the switch

Publish the tested website change on `fork-race-pseudoramdom` when ready.
Wait for Workers Builds to show the new commit as the active deployment.
Run the public checks without credentials.

```sh
node staletip/deploy/check.mjs site
```

Confirm successful service-token requests to the new hostname in the Access
logs. Both versions of the Worker can return good snapshots during the
migration, so verify the active commit before redirecting the old hosts.

## 5. Redirect the old hosts

Replace only the two legacy Caddy site blocks with
[redirects.caddy](redirects.caddy). Keep their listener settings and both
existing tunnel hostnames pointing to Caddy. Validate and reload as above.
The redirects send GET and HEAD requests to the corresponding dashboard.
Old API clients must use the new network-prefixed URLs on the public site.

```sh
node staletip/deploy/check.mjs redirects
```

Start with temporary redirects. After verifying both destinations and live
feeds, change both `302` codes to `301`, validate, reload and check again.

For rollback after the redirect, restore the two original Caddy blocks
first and leave the API block active. Then roll back the Worker if needed.
