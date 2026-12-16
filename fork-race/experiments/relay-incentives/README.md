# Relay incentives

From `fork-race/experiments/relay-incentives/`, build the sampler with a C++20 compiler.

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
