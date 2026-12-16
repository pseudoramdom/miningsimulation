# Stale tip relay website

The [overview](index.html) introduces propagation delay, mining incentives
and BIP 332. The [interactive model](propagation.mjs) runs in the browser.
The charts can overlay [reproducible simulations](propagation-sample.md)
from the original mining simulator. [Fork Race](../fork-race/)
runs entirely in the browser at `/fork-race/`.

## License

The [repository notice](../LICENSE) describes which original contributions
are under MIT. The build includes this notice in `fork-race/LICENSE.txt`
and the font licenses in `fork-race/fonts/`.

## Local preview

From the repository root with Emscripten 4.0.23, Python 3 and Node 24
available, run

```sh
./fork-race/build-static.sh
python3 staletip/build.py
python3 -m http.server 8793 --bind 127.0.0.1 --directory staletip/dist
```

Open [the homepage](http://127.0.0.1:8793/). To use Docker in place of
Emscripten, replace the first command with

```sh
docker build -f fork-race/Dockerfile --target web-export --output type=local,dest=fork-race/dist .
```

Rebuild the simulator after edits under `fork-race/`. Run
`python3 staletip/build.py` to assemble the site in `staletip/dist/`.

With the preview running, test the site in a second terminal from the
repository root.

```sh
npm install --no-save --package-lock=false playwright@1.65.0
npx playwright install chromium
node staletip/test.mjs
```

See [the simulator checks](../fork-race/README.md#run-the-tests) for
the standalone HTML, replay and native comparisons.
