# Relay incentives

[Read the results](RESULTS.md) or [inspect all conditions](results/conditions.csv).

To verify the archive from `fork-race/experiments/relay-incentives/`, build both
native executables, then run the four studies and compare the tables.

```sh
clang++ -O3 -std=c++20 ../../fork_race.cpp -o ../../fork-race
clang++ -O3 -std=c++20 sample.cpp -o /tmp/fork-sample
python3 reproduce.py /tmp/fork-sample /tmp/fork-relay-incentives --workers 8
```

Use a fresh work directory for a new binary. Rerunning with the same
work directory reuses completed batches. `--write NEW_DIRECTORY` creates
a separate archive. The default compares all rows, the sample plan,
four replay examples and source hashes. `conditions.csv` lists inclusive
seed ranges. Multiply `draws` by the number of seeds for a condition’s
total. The rows in each `*-seeds.csv` file have equal weight within
that condition. The corresponding `*-summary.csv` files include signed
changes, weighted frequencies and intervals. The summary tables omit
the raw batch offsets, which remain in the local work directory.

This native research sampler uses the same configuration parser, event engine
and payoffs as the CLI. Run these commands from `fork-race/experiments/relay-incentives/`.

```sh
clang++ -O3 -std=c++20 sample.cpp -o /tmp/fork-sample
/tmp/fork-sample conditional --seed 81001 --runs 10000 --network-model forwarding \
  --public-child-ms 2000 --cached-miners none --persistence-rule unlimited
```

## Sampling law

`direct` draws ordinary schedules. It can still use the forwarding network.
The `conditional` mode uses importance sampling. The pilot showed that
a proposal forcing two early discoveries missed most late wins under the
resolve-a-tie rule. The final sampler only constrains the first discovery
to the deadline window for this rule.

Draw the first eight independent waiting-time and finder quantiles even
if the simulated horizon would end earlier. Choose one mixture component
per fork. Windows refer to individual unrounded waiting times.

- 35% ordinary draws preserve support for every possible path.
- 20% condition one of the first eight intervals, uniformly selected,
  to be short. The window is twice the fetch delay plus one second
  for 12% of all draws, and 500 milliseconds for the other 8%.
- 15% make Bob the first finder and condition the second interval to
  be short (10% broad, 5% narrow). Another 30% make Bob the first
  two finders and shorten the third interval (25% broad, 5% narrow).
  For strict deadlines each forced Bob interval is also limited to
  the deadline plus 300 ms. With tie resolution only the first has
  this limit. Without a deadline neither Bob interval has a limit.

These windows target discovery sequences that can alter a mining job.
They are sampling choices. The engine determines which parents actually
differ. Intervals after the eighth are ordinary. The virtual quantiles
past the cutoff enter the weight but do not enter the engine.

For a component conditioning on event $E_j$, compute $P(E_j)$ by multiplying
the relevant finder probabilities and interval masses $1-\exp(-t/600)$
with $t$ in seconds. Include every matching component, even when windows
overlap. The ordinary component always matches and has event probability one.

$$
w(u)=\left(\sum_j a_j\,\mathbf{1}_{E_j}(u)/P(E_j)\right)^{-1},\qquad
\hat\mu=\frac{1}{n}\sum_i w(u_i) Y(u_i).
$$

Here $a_j$ is the mixture fraction and $Y$ is the paired outcome. We
divide by the number of draws. Weights are bounded by $1/0.35$.
All six relay and policy combinations share one schedule and weight.

## Reading the sample output

- `off`, `headers` and `downloads` compare staying with switching.
  `switch` and `stay` compare downloads with headers under each choice.
  `delta` is the download gap minus the header gap, equivalently
  `stay` minus `switch`.
- `D` is the absolute reward difference. `M` subtracts Bob’s baseline
  share of the change in all rewards. Both use reward units per supplied
  fork. `W` is the difference in B’s probability of acceptance.
- `positive` and `negative` are sample counts. Only direct trials support a
  binomial interval. `up` and `down` are signed contributions per draw.
  `mass` estimates the probability of any change. `squared` sums squared
  weighted outcomes. `largest` is their largest absolute contribution
  before division by the number of draws. `example_up` and `example_down`
  are zero-based sampler offsets, or −1 when absent.
- `diagnostic` records mean weight and how often *any* case finished
  with conflicting active tips (`unresolved`) or workers still divided
  across the initial fork (`split`). Both are weighted indicators.

## Validation

```sh
clang++ -O3 -std=c++20 test_sampler.cpp -o /tmp/test-sampler
/tmp/test-sampler
python3 -m unittest discover
python3 validate.py /tmp/fork-sample /tmp/fork-validation
```

The sampler test checks normalization, the distribution of discoveries,
first-finder identity and short gaps across both short and long horizons.
The Python test checks all twelve economic comparisons against the normal
CLI on identical draws. The validation study uses separate sets of 20
seeds and 20,000 draws per seed for each method. It compares ten contrasts
under deliberately slow delivery, including a 600-second deadline for
both timed rules. A difference of more than five combined
standard errors fails the regression check. These stress tests have
enough changes for ordinary random sampling to give a useful comparison.

Each study records the full run plan and sampler binary digest. Run the same
command to resume. A different binary or plan needs a fresh directory.
Use `--workers N` to change parallelism. Each row in `seeds.csv` is a
matched batch. `summary.csv` gives approximate pointwise 95% Student
intervals over 20 independent batch estimates. The same master seed
matches underlying random numbers across settings. A different proposal
can transform those numbers into different schedules. Within a single
condition all six simulations use identical discoveries.

A reported `effective` count equals $(\sum_i |w_iY_i|)^2/\sum_i(w_iY_i)^2$.
Intervals are blank when this count is below 30, one draw exceeds 10% of
the absolute contribution, or all seed means coincide. These safeguards
can flag poor support but cannot detect paths the sample missed. The exact
frequency interval is available for ordinary draws only.

## Scheduled-fork experiment

```sh
python3 persistence.py /tmp/fork-sample /tmp/fork-persistence
```

The reference is Bob, Alice and Charlie in a forwarding line with 30%,
35% and 35% hashpower. Only Bob starts with B. Alice publishes A2 at
two seconds, followed by random discoveries. All three nodes participate.
A hop takes 100 ms, validation 50 ms and a missing body one second unless
varied. The deficit limit is one block. `open` means no deadline, `tie`
finishes an existing tie and `strict` follows the active tip at expiry.

The timing grid keeps the published one-hour cutoff and covers seven
download delays and four deadlines for each timed strategy. The one-hour
hashpower grid spans 26–52% in percentage points, splitting the remainder
equally. The `raw` group runs ordinary million-fork replications. The
`horizon` group compares one, two and six hours on matched seeds at 30%.
All timed rules use 60 seconds outside the timing grid.

The separate `root` cohort uses six hours and predetermined brackets near
the five [instantaneous thresholds](../../docs/model.md#break-even-points).
Linear interpolation estimates the unique rising zero on each grid. No
absolute root is assumed for the strict rule. Six-hour payoff and rescue
differences at 30% also give reward thresholds directly. If B is worth
$\rho$, add $(\rho-1)W$ to D and $(1-p)(\rho-1)W$ to M, where W is the
paired change in B’s acceptance probability and p is Bob’s hash fraction.

`thresholds.csv` records headers minus downloads, in percentage points of
hashpower or multiples of the usual reward. Positive shifts mean earlier
break-even with downloads. Approximate percentile intervals resample
entire matched seed curves 2,000 times. Unbracketed roots, insufficient
support and ambiguous crossings have explicit status. Intervals quantify
sampling error within the fixed design. They exclude interpolation error,
alternative model assumptions and adjustments for multiple comparisons.
`rewards.csv` revalues the same forks without changing discovery or relay.

## Equal-work experiment

```sh
python3 equal_work.py /tmp/fork-sample /tmp/fork-equal
```

Remove the scheduled child. Keep the same line, unit rewards and no
deadline. `a` follows first-seen with A first. `own` prefers Bob’s own
tip with A first. `b` follows first-seen with B first. Use the switch
policy to isolate tie behavior. All miners still publish their blocks.

`preference.csv` measures how downloads change the value of a tie choice.
Subtract the switching miner’s downloads-minus-headers payoff in `a`
from the corresponding payoff under `own`. Comparing `b` against `a`
instead measures the effect of arrival order. The separate `delta` rows
in `summary.csv` describe persistence after displacement.

The one-hour timing grid varies worker submission and job delivery
independently. `long` uses six hours. `raw` uses ordinary one-hour draws.
Both use zero worker delays. Cross-condition intervals use paired
differences between matched master-seed means. A blank interval flags
limited support. Zero observed differences in one arm still leave open
the possibility of rarer outcomes.

## Network and adoption experiment

```sh
python3 network.py /tmp/fork-sample /tmp/fork-network
```

Use no deadline, a one-block deficit limit and unit rewards. `child`
and `equal` compare the scheduled A2 and a natural tie over one hour.
`long` checks four scheduled-child networks over six hours. `cached`
gives everyone B initially. Later descendants still require delivery.
`private` connects Bob and Charlie over a 10 ms private link. Announcing,
fetching and serving are separate roles. Excluding Bob from public stale
announcements still allows ordinary announcements and the external source.

The nine-miner tree and its complete graph use the same hashpower vector.
In `contrasts.csv` other three-miner networks are compared with the line
and the nine-miner mesh is compared with the tree. The private-minus-line
contrast of `delta` estimates how private access changes the *incremental*
benefit of public downloads to persistence. The two underlying gaps show
what each strategy earns in each network.
