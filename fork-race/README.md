# Fork Race

Does downloading stale blocks early give a miner a reason to keep mining on
a displaced branch? Fork Race compares the rewards for switching and staying
under ordinary propagation, stale-header announcements and proactive block
downloads. Each trial reuses one discovery schedule in all six cases.

In the [six-hour reference experiment](experiments/relay-incentives/RESULTS.md),
a miner with 30% of the hashpower earned more by switching under all
three stopping rules. Early downloads narrowed that gap. With no
deadline, the estimated break-even hashpower for absolute rewards fell
by 0.00677 percentage points. Choosing between tips at equal work is
a separate experiment. These conditional estimates do not establish the
safety of block relay in general.

[Reproduce the research archive](experiments/relay-incentives/README.md) with the
native sampler. The browser uses ordinary sampling for new runs and
reads its study figures from the archived tables.

See [the model and CLI reference](docs/model.md) for the assumptions, the
instant-delivery benchmarks, accounting rules, sampling uncertainty and known limitations.

## Compare persistence strategies

Choose **Instant propagation** in Experiment or open **Incentives** in
Overview. The strict rule stops at the deadline even when tied. The second
rule finishes a tie already in progress. The third removes the deadline.
All three give up when Bob falls two blocks behind with the default settings.

To run a single comparison locally, build the CLI below, then use

```sh
./fork-race --initial-deficit 1 --cached-miners 1,2 --propagation-ms 0 \
  --validation-ms 0 --fetch-ms 0 --horizon-seconds 21600 --runs 10000 \
  --seed 42 --persistence-rule resolve-tie
```

Change `resolve-tie` to `strict` or `unlimited` for the other rules. The
timed rules default to 60 seconds. Add `--block-reward 1.5` to make the
original B worth 1.5 units. Compare the reward gap with the marginal
share incentive. At 30% hashpower with no deadline, staying can earn Bob
fewer rewards while increasing his share of the total. [The derivation](docs/model.md#persistence-benchmarks)
gives the break-even points for each rule.

For a separate equal-work comparison, run the command below twice, changing
`--tie-policy first-seen` to `--tie-policy own-block-first` on the second run.
Bob sees A first in both runs. Compare the `honest` rows to isolate the
choice at equal work. A worker
takes 100 ms to submit a discovery and 50 ms to receive a new job.

```sh
./fork-race --initial-deficit 0 --first-seen a --tie-policy first-seen \
  --submit-delay-ms 100 --job-switch-ms 50 --seed 42 --runs 10000
```

## Relay incentives

[Read the comparison of persistence, equal work and network topology](experiments/relay-incentives/RESULTS.md).
The [research sampler](experiments/relay-incentives/README.md) includes reproducible
seed plans, a direct Monte Carlo check, break-even estimates for both
economic measures and four trial replays.

## Reproduce the million-fork baseline

Run the commands below in this directory, `fork-race/`. The native simulator
needs a C++20 compiler. The study scripts use the Python 3 standard library.

```sh
clang++ -O3 -std=c++20 fork_race.cpp -o fork-race
python3 experiments/baseline/reproduce.py --traces-only
python3 experiments/baseline/reproduce.py
```

The [baseline study](experiments/baseline/README.md) uses a strict deadline.
The quick check replays trial 718980 from seed 42 with one- and five-second
downloads. The full check verifies three million-trial runs and both traces
against the saved JSON. The version 7 CLI can verify the original version 5
study under its strict rule. The [study configuration](experiments/baseline/config.json)
lists every shared input and each scenario override.

For a smaller run with the same initial state, try the first 10,000 forks.

```sh
./fork-race --seed 42 --runs 10000 --miners 30,35,35 --network-model forwarding \
  --public-child-ms 2000 --cached-miners none --fetch-ms 1000 --persistence-ms 60000
```

This preview ends before the one trial that changed the reward gap. The
unconfigured CLI uses direct delivery. See [parameter sweeps](docs/model.md#parameter-sweeps)
and [independent-seed studies](docs/model.md#independent-seed-studies) for
custom comparisons.

## Build the site

With Emscripten 4.0.23 active and Python 3 available, run

```sh
./build-static.sh
python3 scripts/package-standalone.py
```

Open `standalone/index.html` directly or serve that file at any URL prefix.
The self-contained page embeds the worker, WebAssembly, study results, fonts
and license notices. The browser runs the C++ engine locally. The separate
`dist/` output supports hosting the assets as individual files over HTTP.

The main findings and the original tables
are readable without JavaScript. Running experiments requires JavaScript,
Web Workers and WebAssembly.

On the Overview tab, expand **Original million-fork experiment** and select
**View original run** to open the seed 42 results. The other two buttons
simulate 10,000 or 1,000,000 forks locally. The Results tab shows
completed forks across all configurations, elapsed time and an estimate
of the time left. If you cancel, you can still download any completed
configurations.

| Page | Purpose |
|---|---|
| `#study` | Read the overview and compare the two download policies. |
| `#findings`, `#timing` | Compare paired changes, intervals and direct counts. |
| `#thresholds` | Explore the one-hour sweep and six-hour break-even estimates. |
| `#equal-work`, `#network` | Compare worker delays, connectivity and adoption. |
| `#reproduce`, `#original` | Download chart inputs or repeat the original seed 42 study. |
| `#replay` | Replay an archived draw or vary the original download time. |
| `#controls` | Change the network, persistence strategy, timing or sample. |
| `#results` | Inspect the current run, matched outcomes and intervals. Opens for saved results and fresh runs. |
| `#method` | Compare three instant-delivery predictions and run the selected rule. |

Use `?replay=cached#replay` to start a particular replay. The other draw
names are `scheduled`, `tie` and `negative`. The same names work as
`?preset=cached#controls` to run the exact fork. For direct samples of
the study settings use `reference`, `resolve-tie`, `no-deadline` or
`equal-work` as the preset. A browser sample cannot reproduce the
weighted estimates by simply increasing its run count.

## Run the tests

Build the native executable first. Keep C++ assertions enabled.

```sh
clang++ -O2 -std=c++20 tests/test_fork_race.cpp -o test-fork-race
./test-fork-race
clang++ -O3 -std=c++20 tests/test_calibration.cpp -o test-calibration
./test-calibration
python3 -m unittest discover -s tests -p 'test_*.py'
```

The calibration compares ordinary propagation with the upstream README's
honest-mining examples. It checks the strict bound and all three
[analytical benchmarks](docs/model.md#persistence-benchmarks), including
equal-work starts, reward multipliers and the break-even points for
absolute rewards and marginal share. It does not establish relay safety.

For the browser checks, build the site first. These commands use Node 24
and Playwright with Chromium. The first test only needs Node.

```sh
node tests/test_engine.mjs
npm install --no-save --package-lock=false playwright@1.65.0
npx playwright install chromium
node tests/test_wasm.mjs
```

The browser suite compares WebAssembly with the native executable and
exercises the editor, the selected trial, download timing, subpath hosting,
cancellation and offline distribution. Supply existing artifacts to test
exactly what will be served.

```sh
python3 scripts/package-static.py
node tests/test_wasm.mjs dist standalone/index.html fork-race-vps.tar.gz
```

## Optional Docker hosting

Run `docker compose up -d --build` in this directory to build the site
from source and serve it on the loopback interface at port 8765. The build
context is the parent directory so it can include the shared RNG header.
The Dockerfile's ignore file restricts the build inputs.

The archive produced by `python3 scripts/package-static.py` includes Compose
configuration for the prebuilt standalone page. Extract it in an empty
directory, enter the extracted `fork-race/` directory and run the same
Compose command. Use `FORK_RACE_PORT` for a different loopback port.

## Origin and credits

Fork Race began in a fork of [Antoine Poinsot's mining simulator](https://github.com/darosior/miningsimulation).
The original development branch diverged at [bf828b3](https://github.com/darosior/miningsimulation/commit/bf828b34833b11d1181497b4e5f8b607b6acf309).
This series starts at [d985f51](https://github.com/darosior/miningsimulation/commit/d985f51cd04260ed9533f50e384081387e43cb49)
and leaves the original C++ implementation unchanged. Both engines share
[Pieter Wuille's random number generator](../xoroshiro128++.h), exponential
discovery intervals and hashpower-weighted attribution. Their event models
and seed handling differ. Equal seeds do not pair runs across engines.

The question comes from [the stale-rate discussion](https://delvingbitcoin.org/t/propagation-delay-and-mining-centralization-modeling-stale-rates/2110)
and [the bitcoin-dev thread](https://groups.google.com/g/bitcoindev/c/AwOPNxF15mU)
on [BIP 332](https://github.com/bitcoin/bips/blob/master/bip-0332.md).
The website uses the theme and typography of pseudoramdom.com.
The [MIT grant](../LICENSE) covers pseudoramdom's original contributions.
The upstream snapshot has no project-wide license. The grant excludes the
upstream simulator and shared RNG, including when bundled in WebAssembly.
The [font notices](web/fonts/) cover the bundled fonts separately.
