# Stale tip relay website

The [overview](index.html) introduces propagation delay, mining incentives
and BIP 332. The [interactive model](propagation.mjs) runs in the browser.
The charts can overlay [reproducible simulations](propagation-sample.md)
from the original mining simulator. [Fork Race](../fork-race/)
runs entirely in the browser at `/fork-race/`. The live observers are at
`/signet/` and `/testnet5/`.

Both dashboards use the same [staletip-lab](https://github.com/pseudoramdom/staletip-lab)
frontend. The [Worker](worker.mjs) requests only state, live events and
exports from `staletip-api.pseudoramdom.com` with a Cloudflare Access service
token. The public pages never receive the token. The JSON data is public.

**Before deploying this change**, follow the [observer migration](deploy/README.md).
The current production Worker needs both old hostnames until the new one
has been deployed and verified.

## License

The [repository notice](../LICENSE) describes which original contributions
are under MIT. The build includes this notice in `fork-race/LICENSE.txt`,
Staletip Lab's MIT notice in each dashboard's `LICENSE.txt` and the font
licenses in each `fonts/` directory.

## Local preview

From the repository root with Emscripten 4.0.23, Python 3, Git and Node 24
available, run

```sh
./fork-race/build-static.sh
python3 staletip/build.py
npx --yes wrangler@4.158.0 dev --local --config staletip/wrangler.jsonc --ip 127.0.0.1 --port 8793
```

Open [the homepage](http://127.0.0.1:8793/). To use Docker in place of
Emscripten, replace the first command with

```sh
docker build -f fork-race/Dockerfile --target web-export --output type=local,dest=fork-race/dist .
```

Rebuild the simulator after edits under `fork-race/`. Run
`python3 staletip/build.py` to assemble the site in `staletip/dist/`.
The build fetches the exact `LAB_COMMIT` pinned in [build.py](build.py).
To preview unpublished frontend changes, use a local checkout instead.

```sh
python3 staletip/build.py --lab ../staletip-lab
```

For live data in Wrangler, use the two runtime secrets described in the
[observer setup](deploy/README.md) in a local, ignored `staletip/.dev.vars`.
Without credentials the observer API returns HTTP 502. The tests below
use simulated responses and need no secrets.

With the preview running, test the site in a second terminal from the
repository root.

```sh
npm install --no-save --package-lock=false playwright@1.65.0
npx playwright install chromium
node --test staletip/test-worker.mjs
node staletip/test.mjs
```

See [the simulator checks](../fork-race/README.md#run-the-tests) for
the standalone HTML, replay and native comparisons.

## Deployment

Publish the lab commit before pushing the website commit that pins it.
Changing the dashboard frontend does not require restarting the VPS observers.

Cloudflare Workers Builds deploys `staletip-pseudoramdom-com` on pushes to
`fork-race-pseudoramdom`. The [GitHub workflow](../.github/workflows/staletip.yml)
runs checks independently. Leave `STALETIP_DEPLOY` unset.

Use `/staletip/` as the root directory and watch all repository paths.
The Cloudflare build command runs from that directory.

```sh
bash -ec 'cd ..; git clone -q --depth 1 -b 4.0.23 https://github.com/emscripten-core/emsdk.git; emsdk/emsdk install 4.0.23; emsdk/emsdk activate 4.0.23; source emsdk/emsdk_env.sh; ./fork-race/build-static.sh; python3 staletip/build.py'
```

Use `npx --yes wrangler@4.158.0 deploy` as the deploy command. The
[Wrangler configuration](wrangler.jsonc) binds `staletip.pseudoramdom.com`.

To check the deployment configuration locally without publishing, run

```sh
npx --yes wrangler@4.158.0 deploy --dry-run --config staletip/wrangler.jsonc
```
