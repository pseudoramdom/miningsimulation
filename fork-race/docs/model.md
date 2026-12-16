# Fork Race model and command-line reference

Does early access to competing blocks make it worthwhile for a miner to keep
mining on a displaced branch? Fork Race tests this question from
[Antoine Poinsot’s reply](https://groups.google.com/g/bitcoindev/c/AwOPNxF15mU/m/qJIADCfABgAJ)
in the [BIP 332 discussion](https://groups.google.com/g/bitcoindev/c/AwOPNxF15mU).
Each trial starts with a supplied fork, then replays the same mining discoveries
under three relay policies and two mining strategies.

See the [baseline study](../experiments/baseline/README.md) for
the three study configurations, raw results and replay instructions. The
[project README](../README.md) covers the web interface. Run all commands below
from the repository’s `fork-race/` directory.

- [Initial state](#initial-state)
- [Relay and mining policies](#relay-and-mining-policies)
- [Timing model](#timing-model)
- [Interpreting the results](#interpreting-the-results)
- [Calibration](#calibration)
- [Build and run](#build-and-run)
- [JSON output](#json-output)
- [Parameter sweeps](#parameter-sweeps)
- [Independent-seed studies](#independent-seed-studies)

## Initial state

Bob (miner 0) owns `B`. Alice (miner 1) owns the public branch. The model
supports two initial states.

```text
Equal work                  Bob is one block behind

      A  (Alice)                  A ── A2  (Alice)
     /                           /
P ──                        P ──
     \                           \
      B  (Bob)                    B        (Bob)
```

All miners have validated the common parent `P` and the public branch. Bob
always holds `B`. In a supplied tie he saw `B` first by default.
Use `--first-seen a` for a race where his node validated `A` first.
Both blocks are already available to Bob at time zero. With a supplied
one-block deficit he starts with `A2` active regardless of arrival order. Other miners saw `A` first. Miners in
`--cached-miners` have also validated `B` but keep mining on the public branch
when both tips have equal work. A child of `B` overtakes `A` but only ties `A2`.

An external source can announce `B` as stale while it remains Bob’s active tip.
The source holds `B` and can supply its body. It contributes no hashpower and
cannot supply later discoveries.

The study uses a third option, an equal-work start followed by a scheduled
public child. With `--public-child-ms 2000`, Alice publishes `A2` at two seconds.
Announcements, downloads and validation can occur before then. Pending events
continue across publication. Random discoveries begin after `A2` and stop
at the original horizon. The trace records `supplied_public_child`, and `A2`
counts as a supplied block for reward and work accounting.

## Relay and mining policies

| Relay mode | Switch (`honest`) | Persist (`persist`) |
|---|---|---|
| `off` | Ordinary propagation | Ordinary propagation |
| `headers` | Additional stale-tip announcements | Same announcements |
| `blocks` | Announcements with proactive downloads | Same downloads |

All cases retain ordinary propagation and necessary ancestor fetching.
`blocks` models a policy of proactively downloading available stale bodies.
[BIP 332](https://github.com/bitcoin/bips/blob/master/bip-0332.md) lets peers
announce stale tips and signal block availability. Adoption, fetching and
serving are separate experimental choices here.

A miner distinguishes header knowledge, body availability, successful
validation, its node’s active tip and the parent its workers mine on. Ancestors
must validate before a child. The node activates the validated chain with the
most cumulative work. All modeled blocks have equal difficulty.

At equal work Bob’s node either keeps its first validated tip
(`--tie-policy first-seen`, the default) or prefers a block he mined
over an equally strong tip mined by someone else (`own-block-first`).
The latter models the preference associated with `preciousblock`.
It never displaces a stronger tip or another one of Bob’s own blocks.
All other miners keep the first tip. Bob publishes his discoveries under
either rule, including when he continues mining the competing branch.

This choice applies both to the supplied tie and to later discoveries,
including a worker submission that ties a block the node just received.
It applies identically to the switch and persist cases. The persistence
rule separately decides which jobs to issue once `B` falls behind. With
`--first-seen a` and `first-seen`, Bob initially mines `A`. Persistence can
then send workers back to `B` once `A` leads, even if Bob mined `A2`.
Use the switch case to isolate the effect of a tie preference.

- **Switch.** Bob issues mining jobs on his active tip whenever it changes.
- **Persist.** When Bob first validates a stronger competing branch, he can
  continue issuing work on his best validated descendant of `B`, including `B`
  itself. His node keeps applying the usual chain-selection rule throughout.

Choose one persistence rule per run. Each trial pairs that rule with
immediate switching under each of the three relay policies.

| `--persistence-rule` | What happens when time runs out? |
|---|---|
| `strict` (default) | Follow the active tip, even if Bob just tied the public branch. The original million-fork study uses this rule. |
| `resolve-tie` | If Bob is tied with a different active branch, keep mining his branch until one side leads. If he is behind at expiry, switch immediately. |
| `unlimited` | No deadline. Keep mining Bob’s branch while within the deficit limit. Omit `--persistence-ms`. |

All three rules stop the intervention as soon as Bob’s validated branch
falls more than `--max-deficit` blocks behind (default one). For the timed
rules the clock starts at first displacement and never resets. Validation at
the deadline counts toward Bob’s decision. A discovery at exactly that time
uses the job in effect after the deadline decision and any due job deliveries.

`--job-switch-ms` delays worker receipt of every new job in both strategies.
Jobs arrive in issue order. Workers keep mining on their most recently
received parent, even if the pool has since issued a different job. If Bob
starts one block behind with positive worker latency, his workers still have
the old job on `B` at time zero.

`--submit-delay-ms` sets the reverse delay, from the worker finding a block
to the node receiving it. The parent and `found_ms` are fixed at discovery.
Until submission the node cannot build on, announce or serve that block.
Workers keep their current job until a new one reaches them. The queue
drains pending submissions even after the discovery cutoff. A supplied
`A2` already represents a publication and incurs no submission delay.

Every miner publishes immediately upon submission. Withholding and
long-term selfish mining fall outside this experiment.

## Timing model

[GenerateDiscoveries](../fork_race.h) draws network-wide discovery intervals
from an exponential distribution with mean 600 seconds. It rounds each interval
to milliseconds with a one-millisecond minimum, then selects the miner
according to its share of hashpower. Two pseudorandom streams keep intervals
and miner selection separate. The engine generates the entire schedule before
running any of the six cases. Network events cannot alter the discovery draws.

### Direct delivery

Each discovery reaches every other miner with its body after the specified
propagation delay. A receiver may still need to fetch ancestors, then validate
the chain. Relay participants receive the extra initial announcement of `B`
after the stale-header delay in `headers` and `blocks` modes. Fetchers in
`blocks` mode can request `B` immediately. Later discoveries use ordinary
direct propagation and any configured private group. A pending download cannot
postpone a faster ordinary delivery.

In this model, knowing a header alone saves no lookup time. With direct
delivery, `off` and `headers` therefore produce identical economic outcomes.

### Forwarding through peers

This example uses three miners in a line, with only Bob initially holding `B`.

```sh
./fork-race --network-model forwarding --peer-links line --stale-source-peers 1 \
  --cached-miners none --runs 10000 --seed 1 --trace-trials 1 --json > forwarding-results.json
```

The line is Bob — Alice — Charlie. A ring adds the last-to-first edge. A
complete graph connects every pair. Explicit edges must be undirected,
connected and free of duplicate or self links. All miners participate in
ordinary relay, regardless of their stale-tip relay choices.

The creator immediately announces a discovery to neighbors, including when
it mines on a displaced branch. Ordinary relay proceeds as follows.

1. An announcement supplies the branch headers across one peer link.
2. When a block extends the receiver’s active tip, the receiver can reconstruct
   its body and announce it onward before finishing validation. This models
   early compact-block relay.
3. A stronger block also arrives with its body if the receiver already knew
   its parent header and the block is at most two heights above the active
   tip. The receiver downloads any missing ancestors and waits for activation
   before ordinary onward announcement.
4. Otherwise, an equal- or greater-work announcement triggers downloads of the
   tip and its missing ancestors from the neighbor. `--skip-equal-work-fetch 1`
   disables this initial download at equal work. A later stronger tip, a
   public stale offer or a private peer can still supply the data.
5. A competing branch ordinarily travels farther only after validation makes
   it the receiver’s active chain.

At equal work Bob announces `B` to his neighbors at time zero. By default,
they download it under rule 4 in every relay mode. A neighbor mining on `A`
can therefore hold `B` without forwarding it ordinarily. If Bob starts one
block behind, his node already has `A2` active and skips this announcement.

When a stronger child arrives, having its parent validated can save a fetch
and a validation. A miner with only the parent header may receive the child’s
body at once but still need to download the parent. A miner that knows neither
may need both bodies. Parallel downloads with identical start times finish
together here.

Additional stale-tip announcements traverse links whose endpoints participate.
`--stale-source-peers` selects the external source’s initial neighbors.
That selection is independent of feature adoption. Miners can also announce
newly learned stale tips and displaced active tips. A miner never advertises a
block on its own active chain as stale. Sends are deduplicated per peer and
block, and traces identify senders and recipients.

In `headers` mode, peers pass stale headers on promptly. In `blocks` mode, a
peer that both fetches and serves waits for the tip and ancestry before
sending to another proactive fetcher. Waiting for the entire branch is a
modeling choice. Other participants can pass a header on promptly. A willing
peer holding a body can offer it even if it obtained the body through ordinary
relay. Proactive fetching requires both a willing recipient and a source
with the requested body. A received branch with more work also enters
ordinary download processing, including in `headers` mode.

### Private relay group

Every member connects directly to all other members. A member pushes a full
block to the group after mining it or first obtaining its body, with a fixed
delivery delay. Members share any initial copy of `B` at time zero. Membership
alone grants no validated copy. The group can only share blocks someone holds.

Private forwarding operates independently of the recipient’s strategy.
Public and private deliveries race. The first body arrival wins, and the
receiver still has to validate it and its ancestors. An empty group disables
this path. All-miner membership provides an equal-access control.

### Limits of the network model

Both models assume valid blocks, fixed delays, eager validation and parallel
body downloads. Neither accounts for bandwidth queues, packet loss, separate
disconnect and connect costs, or the full peer selection, message scheduling,
compact reconstruction failures and resource controls of a Bitcoin node.
Announcements include needed branch headers without a separate round trip.
A complete peer graph still uses the forwarding rules for competing blocks.
Private group timings are illustrative. These assumptions constrain any
inference about Bitcoin network performance or incentives.

## Interpreting the results

Let $R_{r,s}$ denote Bob’s expected number of accepted blocks per supplied
fork under relay mode $r$ and strategy $s$. Use $H$ for headers, $B$ for
early downloads, $S$ for switching and $P$ for persistence.

$$
G_H = R_{H,P} - R_{H,S}, \qquad
G_B = R_{B,P} - R_{B,S}, \qquad
\Delta G = G_B - G_H.
$$

A positive $\Delta G$ means downloads improve the relative payoff of
persistence. Persistence earns more than switching with downloads only if
$G_B > 0$. The specific concern that downloads introduce a profitable
deviation corresponds to $G_H \leq 0 < G_B$. Sample estimates of these
quantities have uncertainty, especially when very few trials change the gap.

The model conditions on an existing fork, initial cache distribution and
available relay source. It does not estimate how often such forks occur.
Network hashpower and difficulty stay fixed. The default reward is one unit
per accepted block. The optional multiplier changes the value of `B` alone.
The model omits fee recycling, operating costs and difficulty adjustments.
These conditional rewards cannot establish revenue per day or general safety.

### Acceptance and unresolved forks

At the discovery horizon, mining stops and the engine drains pending events.
No extra discovery breaks a tie. Each miner’s active chain then determines
which blocks count.

- **Accepted.** The block is in the common prefix of every miner’s active
  chain. Its creator earns one reward, regardless of who extended it.
- **Stale.** The block is absent from every final active chain.
- **Unresolved.** The block remains on some final active chains, outside the
  common prefix. It could still win if mining continued.

These categories partition all blocks except the common parent. Total counts
include the supplied blocks. `new_accepted_rewards`, `new_stale_blocks` and
`new_unresolved_blocks` count only random discoveries. `unresolved` records
any disagreement between final active tips. Include these trials when
measuring rewards. `rescued` means `B` reached the common prefix.
`rescue_unresolved` means `B` remains on at least one active branch outside
that prefix. A fork can remain unresolved even after every miner accepts `B`.

### Displacement, switching and convergence

`first_displacement_ms` measures when Bob first validates a competing tip
with more work than his strongest known `B` branch, including during
settlement. Its mean uses displaced trials only. The `displaced` rate uses all
supplied forks. `lower_work_job_ms` measures time before the discovery cutoff
that Bob’s workers spend on a parent with less work than his node’s active tip.
This includes ordinary job delivery lag on the same branch.

`displacement_groups` partitions trials by displacement under headers,
downloads, both or neither. Strategies within a relay mode agree up to the
first displacement. Each group records its size and summed differences in
the incentive to persist, for both total and newly mined rewards. Divide each
sum by **all supplied forks** to obtain contributions that add to the overall
effect. The study export is `displacement-groups.csv`.

`cached_hashrate_at_child_pct` records the share of hashpower holding `B`’s
body when the first height-two child appears. `weighted_switch_ms` measures
the hashpower-weighted delay from that publication to each miner’s first
worker job on the child or a descendant. An initially supplied `A2` uses time
zero. Cache coverage requires a child. Switching time also requires every
miner to have worked on that branch at least once. Workers can switch away
again.

`convergence_ms_including_settlement` starts at the beginning of the final
uninterrupted interval in which all workers mine on the same side of the
initial fork. Their exact tips may differ. Convergence can occur after the
discovery cutoff or remain unobserved. For example, all nodes can agree on
`A2` while Bob’s workers still mine `B`. The case then counts as resolved
by active tips but has no final worker convergence. The difference between
`trials` and `convergence_ms_including_settlement.count` counts forks where
workers are still split after settlement. Check it before comparing finite
runs with predictions that assume mining continues to a decision.

`network_settled_ms` records the last submission, message, fetch or
validation event, with a floor at the discovery horizon. `event_queue_drained_ms` also
includes persistence timeouts and worker job deliveries. `settled_ms` is
an alias for the latter. Neither measures reorganization latency.

### Value of the original block

The `--block-reward` multiplier $\rho$ applies only to the original `B`
when it belongs to the final common prefix. Every other block pays one
unit. Nodes and workers make the same decisions regardless of value.
This isolates the payoff of a fixed strategy and assumes no fee recycling.

`target_value` and `accepted_value` add $(\rho-1)$ to the target and
network counts on every successful recovery, under either policy.
`target_value_difference` computes the paired contrast before aggregation.
`target_rewards`, `accepted_rewards`, block shares, displacement groups
and trace selection continue to describe unweighted blocks. Changing
$\rho$ alone preserves every discovery and trace.

### Marginal share incentive

The baseline share $p$ is the target’s hashpower fraction. Let $D$ be
the paired change in the target’s reward value and $N$ the paired change
in total accepted reward value. If the network would have earned $V$ and
the target $pV$ over a longer period, the new share changes by

$$
\frac{pV+D}{V+N}-p=\frac{D-pN}{V+N}.
$$

`marginal_share_incentive` estimates the numerator $M=D-pN$, in reward
units per supplied fork. Its sign indicates which decision improves
the share at that baseline. The magnitude is in reward units, distinct
from the observed change in percentage points across these supplied
forks. The code computes this difference within every paired trial
before estimating sampling uncertainty. It applies to all eleven
contrasts, including early downloads minus headers under plain switching.

When B pays $\rho$ units, its extra value accrues to the target and the
network. Let $\Delta W$ be the difference in B’s acceptance probability,
$G$ the block-count gap and $\Delta C$ the change in chain length.
Then the expected gaps are

$$
D=G+(\rho-1)\Delta W,\qquad
M=G-p\Delta C+(1-p)(\rho-1)\Delta W.
$$

### Reward shares and matched outcomes

The existing `target_reward_share` statistic divides Bob’s accepted block
count by the network’s accepted block count across all sampled trials. A trial with no accepted rewards adds zero
to both sums. A zero pooled denominator leaves the share undefined. Shares
can rise even as absolute rewards fall if the network accepts fewer blocks.

Share intervals use the delta method with the joint covariance of target and
network rewards across all six paired cases. The engine exports joint moments
so the study runner can pool batches before calculating ratios and intervals.
Ratio uncertainty is approximate, especially when few rewards are accepted.

For two-case comparisons, `paired_outcomes` counts convergence in both cases,
only the positive case, only the negative case, or neither. The signs refer
to the order of subtraction. `convergence_difference_ms_both` measures
positive minus negative time among trials that converge in both cases.
A negative difference means earlier convergence in the positive case. The
switching-time comparison uses the analogous subset where both cases observe
a complete switch. Report the matched counts with each result.

Final-tip resolution is tracked separately from branch convergence. Paired
stale-work differences include both all-trial estimates and estimates limited
to trials that resolve in both cases.

## Calibration

Fork Race grew out of [Antoine Poinsot’s simulator](https://github.com/darosior/miningsimulation/tree/d985f51cd04260ed9533f50e384081387e43cb49).
Its [original engine](../../simulation.h) studies propagation and
long-run mining outcomes. Fork Race uses a separate event engine and
tracks each miner’s local knowledge. Both draw exponential intervals,
weight miner selection by hashpower and use Pieter Wuille’s
[random number generator](../../xoroshiro128++.h). Seeding, rounding and
event handling differ, so equal seeds do not align their discovery schedules.

The [calibration test](../tests/test_calibration.cpp) checks discovery
counts and miner assignment. It compares ordinary direct propagation at
100 ms and 10 seconds with the hashrate-weighted stale rates and 30% miner’s
accepted shares from [upstream’s examples](https://github.com/darosior/miningsimulation/blob/d985f51cd04260ed9533f50e384081387e43cb49/README.md#example-results).
The comparison excludes supplied blocks, estimates sampling error across
independent days and allows for unresolved discoveries. This checks the
honest-mining baseline. Relay-specific behavior needs separate tests.

### Strict deadline bound

The test also checks an analytical bound for the strict rule. Bob starts one block behind, with
hash share $\alpha$, persistence window $\tau$ seconds, maximum deficit one
and instantaneous propagation, validation and job switching. Let
$x=\tau/600$. Bob needs at least two discoveries to overtake the public
branch. Under switching, every new block he discovers would already earn a
reward, so the largest possible gain is his original block. If exactly one
block appears during the window and Bob finds it, he merely ties the public
branch and loses that reward on timeout. The gain is therefore bounded above
by the probability of at least two Bob discoveries minus the probability of
exactly one network discovery by Bob.

$$
G_0 \leq 1-(1+\alpha x)e^{-\alpha x}-\alpha x e^{-x}.
$$

At 30% hashpower and 60 seconds, the upper bound is approximately −0.026704
blocks per supplied fork. It applies to this instantaneous, already-displaced
setup. The study with forwarding and a scheduled public child has different
initial conditions and delays.

### Persistence benchmarks

Start one block behind with all miners holding `B`, instant submission,
propagation, validation and job switching, and a maximum deficit of one.
All nodes keep their first validated tip at equal work. Bob’s workers can
persist on `B`. Initially assume each accepted block pays one unit.
Let $p=\alpha$, $q=1-p$, $r=pq$, and $Q_j=\Pr[\mathrm{Poisson}(x)\ge j]$,
where $x=\tau/600$ for a deadline of $\tau$ seconds.

Bob needs one discovery to reach his first tie. Each further tie requires
the public branch to pull ahead and Bob to catch up again. Reaching tie
$k$ before expiry therefore requires $2k-1$ discoveries in a particular
order. Its probability is $t_k=p r^{k-1} Q_{2k-1}$. Let $w_k$ be the
probability of winning from that tie.

- **Strict deadline.** Bob also needs the next discovery before expiry,
  giving $w_k=p^2 r^{k-1}Q_{2k}$.
- **Resolve a tie.** Once tied at expiry, Bob can wait for the next
  discovery. It belongs to him with probability $p$, so $w_k=p t_k$.
- **No deadline.** Every $Q_j$ becomes one, so $t_k=p r^{k-1}$ and
  $w_k=p^2 r^{k-1}$.

Every tie costs one block of chain growth relative to switching. Charge Bob
one foregone reward for each tie. A win at tie $k$ returns those $k$ rewards
and saves the initial block `B`. The recovery probability $W$, reward gap
$G$ and change in accepted chain length $\Delta C$ follow directly.

$$
W=\sum_{k\ge1}w_k,\qquad
G=\sum_{k\ge1}\big((k+1)w_k-t_k\big),\qquad
\Delta C=-\sum_{k\ge1}t_k.
$$

Without a deadline the geometric sums simplify with $d=1-pq$.

$$
W=\frac{p^2}{d},\qquad
G=W-\frac{pq^2}{d^2},\qquad
\Delta C=-\frac{p}{d}.
$$

At 30% hashpower the continuous-time predictions are as follows.

| Rule | Probability B wins | $G$ per fork | $\Delta C$ per fork |
|---|---:|---:|---:|
| Strict, 60 s | 0.042117% | −0.027716 | −0.028559 |
| Resolve a tie, 60 s | 0.856756% | −0.011420 | −0.028559 |
| No deadline | 11.392405% | −0.121615 | −0.379747 |

### Break-even points

Switching immediately from one block behind gives `B` no chance to win,
so $\Delta W=W$. In the [marginal share formula](#marginal-share-incentive),
set $D=0$ or $M=0$ and solve for the value of `B`.

$$
\rho_D = 1-\frac{G}{W},\qquad
\rho_M = 1-\frac{G-p\Delta C}{(1-p)W}.
$$

The first two columns of numbers hold all rewards at one unit and solve
for Bob’s hashpower $p$. The last two hold $p=30\%$ and vary only the
reward for `B`. All figures assume Bob normally earns a fraction $p$ of
network rewards.

| Rule | $p$ for $D=0$ | $p$ for $M=0$ | $\rho_D$ | $\rho_M$ |
|---|---:|---:|---:|---:|
| Strict, 60 s | None | 91.0473% | 66.80768 | 65.95046 |
| Resolve a tie, 60 s | 49.9898% | 33.3293% | 2.33299 | 1.47570 |
| No deadline | 43.0160% | 30.5854% | 2.06751 | 1.09644 |

For the strict 60-second rule, $x=0.1$. The probability of at least two
Bob discoveries is at most $(px)^2/2$, which is less than $px e^{-x}$
for every $0<p\le1$. The [strict bound](#strict-deadline-bound) therefore
excludes a positive break-even hashpower for equal absolute rewards.

For example, at 30% hashpower with no deadline and $\rho=1.5$, staying
costs Bob 0.064653 reward units per fork. Total network rewards fall by
more than that. The marginal share incentive is positive at 0.032182
reward units per fork. This example assumes instant delivery, so changing
relay mode has no effect.

### Equal work and validation

If Bob starts on `B` at equal work, he finds the next block with probability
$p$ and wins under both strategies. Otherwise the public branch pulls ahead
and the one-block-deficit calculation applies. The overall chance of saving
`B` under persistence is $p+(1-p)W$. Only $(1-p)W$ is attributable to
persistence. Multiply the one-behind gaps $G$, $\Delta C$, $D$ and $M$ by
$1-p$.

With `own-block-first`, catching up puts Bob’s own tip on his active chain.
A strict timeout during that tie leaves him mining on it. Under these
instantaneous conditions this gives the same outcome as resolving the tie
with `first-seen`. Delayed submissions can change which blocks compete.

Run `./test-calibration` after building it below. The test uses seed 42
and checks 1.4 million paired trials across the three rules.

- At 30% hashpower, each rule gets 250,000 one-behind trials. The same
  races are valued at 0.5×, 1×, 2.5× and both break-even multipliers.
- Each rule gets 50,000 equal-work trials at 30% with `B` worth 2.5×.
- Each of the five feasible break-even hashpower values gets 100,000 trials
  with equal rewards.

For the first 1,000 schedules in each group, the test also checks relay
invariance and the equivalent tie policies above. The regression tolerance
is five estimated standard errors. The harness generates up to a day of
discoveries and stops at a decisive lead for Bob or a two-block deficit
in the unlimited race. It fails if neither occurs. Later discoveries would
add identical rewards under instant delivery. Ordinary runs have a fixed
discovery cutoff. The browser’s instant preset allows six hours.

## Build and run

Build the native CLI using C++20. The engine includes `../xoroshiro128++.h`
from the repository root. It needs no Bitcoin Core binaries or running nodes.

```sh
clang++ -O3 -std=c++20 fork_race.cpp -o fork-race
./fork-race --help
./fork-race --runs 10000 --seed 1
```

Run the engine, calibration and CLI checks from the same directory.

```sh
clang++ -O2 -std=c++20 tests/test_fork_race.cpp -o test-fork-race
./test-fork-race
clang++ -O2 -std=c++20 tests/test_calibration.cpp -o test-calibration
./test-calibration
python3 tests/test_fork_race_cli.py
```

### Choosing a trace

The first command saves every comparison and the first trial’s six event
histories. The second captures up to 100 trials where early downloads changed
the persistence incentive in either direction.

```sh
./fork-race --runs 10000 --seed 1 --trace-trials 1 --json > fork-race-results.json
./fork-race --runs 400000 --seed 1 --trace-differences 100 --json > fork-race-differences.json
```

The filter selects trials with a nonzero
`added_persistence_incentive_blocks_vs_headers` comparison for total or newly
mined rewards. Each selected trial is replayed using its original discovery
schedule, without drawing additional randomness or counting rewards twice.
Sampling continues after the capture limit. `trace_selection` reports the
number of matches, captures and any truncation. Selected examples illustrate
mechanisms. Use the full sample to estimate expected effects.

Every trace records the master seed, absolute zero-based trial index, derived
trial seed (`seed`), discoveries, signed reward differences and six event
histories. To replay trial 123 from master seed 1, retain the scenario and
pass the **master seed** with the offset.

```sh
./fork-race --runs 1 --seed 1 --trial-offset 123 --trace-trials 1 --json > fork-race-trial-123.json
```

Consecutive, non-overlapping offsets split a master seed’s stream into
batches while preserving the same discoveries. Offset plus runs cannot exceed
one million. The two trace options are mutually exclusive and require `--json`.

### CLI options

All miner lists use zero-based IDs. Miner 0 always has `B`. Cache settings
specify additional miners. The CLI uses direct delivery by default. The
[baseline configuration](../experiments/baseline/config.json) uses
forwarding and a scheduled public child.

| Option | Default | Meaning |
| --- | --- | --- |
| `--runs N` | `10000` | Independent paired trials |
| `--seed N` | `1` | Reproducible master seed |
| `--trial-offset N` | `0` | Skip N trials. Offset plus runs must be at most one million. |
| `--miners LIST` | `30,35,35` | Positive percentages for 2 to 64 miners, summing to 100 |
| `--network-model direct\|forwarding` | `direct` | Direct delivery or forwarding through connected peers |
| `--peer-links PRESET\|EDGES` | `line` | `line`, `ring`, `complete`, or undirected edges such as `0-1,1-2` (forwarding only) |
| `--stale-source-peers LIST\|all\|none` | `1` | Miners directly connected to the initial non-mining stale source (forwarding only) |
| `--initial-deficit N` | `0` | `0` for equal work, `1` for public `A2` |
| `--public-child-ms N` | Unset | Supply A2 after N ms from an equal-work start. N can be zero and must be less than the horizon. |
| `--first-seen a` or `b` | `b` | Which supplied tip Bob saw first when starting tied |
| `--tie-policy NAME` | `first-seen` | Bob’s preference at equal work, `first-seen` or `own-block-first` |
| `--block-reward VALUE` | `1` | Value of the original B if accepted, positive and at most 1,000,000 |
| `--submit-delay-ms N` | `0` | Delay from worker discovery to node submission for all miners |
| `--job-switch-ms N` | `0` | Delay from issuing a new mining job until a pool's workers switch to it, for every miner and both policies |
| `--cached-miners LIST\|none` | `1` | Additional miners with `B` initially validated |
| `--relay-miners LIST\|all\|none` | `all` | Stale-tip receivers in direct mode, senders and receivers in forwarding mode |
| `--fetch-miners LIST\|all\|none` | Relay participants | Participants that proactively request advertised stale bodies in blocks mode |
| `--serve-miners LIST\|all\|none` | Relay participants | Forwarding peers willing to offer stale bodies they already hold |
| `--skip-equal-work-fetch 0\|1` | `0` | Set to 1 to learn the header without downloading the body on ordinary equal-work announcements. |
| `--private-miners LIST\|all\|none` | `none` | Either no private relay members or at least two |
| `--private-propagation-ms N` | `10` | Full-body delivery delay between private group members |
| `--horizon-seconds N` | `3600` | Duration during which blocks can be discovered |
| `--propagation-ms N` | `100` | Ordinary delivery delay, per peer hop in forwarding mode |
| `--stale-header-ms N` | `100` | Stale announcement delay, per peer hop in forwarding mode |
| `--fetch-ms N` | `1000` | Missing block download delay |
| `--validation-ms N` | `50` | Validation delay per received block |
| `--persistence-rule NAME` | `strict` | `strict`, `resolve-tie` or `unlimited` |
| `--persistence-ms N` | `60000` | Deadline from first displacement, timed rules only |
| `--max-deficit N` | `1` | Largest work deficit tolerated while persisting |
| `--trace-trials N` | `0` | Record the first N trials, at most 5 |
| `--trace-differences N` | `0` | Record the first N trials with a change in the persistence gap, at most 100 |
| `--json` | Off | Emit machine-readable results |

## JSON output

The CLI uses schema version 2 and version 7 of the `conditional-fork-race`
model. Check `schema_version`, `model_version` and `model` when importing results.
`config.persistence_rule` records the rule and `config.persistence_ms` is
null for `unlimited`. The archived version 5 study used a strict deadline.
The result includes `seed`, `trial_offset`, `trials`,
`config`, `cases`, `comparisons`, `reward_joint_moments`,
`new_reward_joint_moments`, `paired_outcomes`, `displacement_groups` and
`traces`. The decimal seed string preserves all 64 bits. Sweeps and studies
check the model and schema versions. Rerun older studies before combining
their results with this model.

Each case identifies its relay mode and target policy. Metrics distinguish
Bob’s accepted rewards (`target_rewards` and `target_new_rewards`) from network
totals (`accepted_rewards` and `new_accepted_rewards`). Mean metrics include
their sample count, standard error and approximate 95% interval. With fewer
than two observations, the standard error and interval are null. Convergence
and switching counts may be smaller than the trial count. Probability
estimates for events such as rescue or unresolved forks use Wilson intervals.

`comparisons` first calculates each difference within a paired trial, then
summarizes the differences. It reports persistence minus switching in each
relay mode, differences between relay modes for each strategy, and changes
in the persistence advantage relative to headers or ordinary relay. The
interval comes from the paired differences. `nonzero_reward_trials` and
`nonzero_new_reward_trials` count nonzero differences in accepted block
counts. `nonzero_value_trials` and `nonzero_marginal_trials` count nonzero
differences in reward value and marginal share incentive, respectively.

Each of the four direct paired differences includes `positive_trials`,
`negative_trials`, `positive_sum` and `negative_sum`. The sums retain their
sign. The CLI and study runner withhold the paired mean interval below
30 nonzero trials. This reporting threshold cannot guarantee coverage.
The study runner also gives a two-sided 95% Clopper–Pearson interval on
the probability of a nonzero change in independent, unweighted trials.
A change can have either sign and different magnitudes, so that interval
alone cannot bound the mean payoff. The pooled block-share ratios use
their separate delta-method intervals. Exploring deliberately large
delays can demonstrate the mechanism, with limited applicability to mainnet.

### Trace format

Within each case, blocks have stable numeric IDs and parent IDs. Miner state
contains header, body and validation arrays indexed by block ID and separate
active and mining tips. Events record elapsed milliseconds, miner ID, block
ID and local tips. `mined` records worker discovery. With nonzero submission
delay, `submitted` records the later arrival at the node. Otherwise the node
accepts the discovery immediately. Initial knowledge is recorded at time
zero. At equal timestamps, delivery, validation and pending submissions
precede mining. Events of the same kind retain insertion order.

For `private_send`, `miner` identifies the sender and `peer_miner` the
recipient. For `private_arrival` the roles reverse. Duplicate arrivals remain
visible even when another path delivered a body earlier. Such deliveries can
extend network settlement time. Trace events describe simulated state
transitions. They omit wire-level details.

## Parameter sweeps

Run the [example sweep](../examples/fork-race-sweep.json) to compare 27
scenarios with 10,000 paired trials each.

```sh
python3 scripts/fork_sweep.py --config examples/fork-race-sweep.json --output fork-race-sweep.json
python3 tests/test_fork_sweep.py
```

Omitting `--config` runs one default scenario. Omitting `--output` sends
JSON to standard output. Progress goes to standard error. Interrupting a
running sweep preserves completed scenarios in the output.

The [sweep runner](../scripts/fork_sweep.py) takes a JSON object. It expands
all combinations of `hashrates`, `fetchMs` and `persistenceMs`. For each
target share, it divides the remaining hashpower among the other miners in
proportion to `otherWeights`. Each non-target miner needs a positive weight.
The runner supports 2 to 32 miners.

- `runs`, `seed` and optional `trialOffset` select the same master stream
  segment for each scenario. Use a decimal string for a 64-bit seed. The
  offset defaults to zero. Offset plus runs cannot exceed one million.
- `blockReward` sets the value of the original `B` relative to one block.
- `tiePolicy` selects `"first-seen"` or `"own-block-first"` for the target.
  `firstSeen` sets the supplied arrival order (`"a"` or `"b"`).
- `persistenceRule` selects `"strict"` (default), `"resolve-tie"` or
  `"unlimited"` for the whole sweep. Omit `persistenceMs` for `"unlimited"`.
  The runner normalizes that dimension to `[0]` for indexing and rejects
  multiple deadlines. The engine receives no deadline in this case.
- `initialDeficit`, `publicChildMs` (integer or null), `cachedMiners` and
  `maxDeficit` set the starting fork and persistence limit.
- `horizonSeconds`, `propagationMs`, `staleHeaderMs`, `validationMs`,
  `jobSwitchMs` and `submitDelayMs` control timing. `skipEqualWorkFetch` is a boolean.
- `relayMiners`, `fetchMiners` and `serveMiners` select public relay roles.
  Missing or null fetch and serve lists inherit the public participants.
  An empty list selects nobody. Miner lists accept ID arrays, `"none"`
  or `"all"`.
- `networkModels` accepts an array containing `"direct"`, `"forwarding"`
  or both. `peerLinks` accepts `"line"`, `"ring"`, `"complete"` or edges
  such as `[[0, 1], [1, 2]]`. `staleSourcePeers` defaults to `[1]`.
  Direct delivery ignores graph and source adjacency settings.
- `privateMiners` defaults to `[]`, and `privatePropagationMs` defaults to
  10. A nonempty group needs at least two members. `comparePrivateRelay: true`
  adds both enabled and disabled versions of the group to the sweep.

Optional `minerNames`, `minerOrder` and `baselineHashrates` describe a
submitted miner list. Supply all three together. Arrays use engine order,
with the target first and the public branch owner second. `minerOrder` maps
engine IDs to original rows. Baseline shares total 100 and non-target shares
must agree with `otherWeights`. Metadata does not change the mining process.

A sweep can contain at most 128 scenarios and two million total trials.
The runner also caps the sum of the following estimates across scenarios
at 252,000,000.

```text
runs × (1 + horizonSeconds / 600) × minerCount² × networkWeight
```

The scheduling weight is 1 for direct delivery and 4 for forwarding. A
million one-hour trials on a three-miner line fit exactly. The weight affects
only the scheduling limit. For larger comparisons, reduce the grid size
or split conditions into separate runs.

The output has `schema_version` 1 and `experiment` `fork-race-sweep`. It
records the normalized configuration, completion status and a `scenarios`
array. Each scenario carries its parameter values, actual miner shares,
`parameters.networkModel`, `parameters.privateRelay` and the original CLI
result. The engine configuration includes the graph and actual member lists.
Sweeps omit event traces. To inspect an individual trial later, run the CLI
with the same settings, master seed and absolute trial offset.

Keep scenario estimates separate. Each interval applies to one scenario.
After exploring a grid, confirm interesting settings with independent seeds
and report how many trials contributed nonzero differences.

## Independent-seed studies

The [study runner](../scripts/fork_study.py) evaluates one sweep configuration
per condition across a fixed list of master seeds. Conditions that share a
seed and discovery inputs reuse the same discoveries. Treat their results as
paired observations.

The [example study](../examples/fork-race-study.json) compares a baseline
with two controls. One disables stale-tip participation, and the other gives
every miner the block up front. Either removes the benefit of proactively
fetching the initial block in the direct model. Choose an empty output
directory when preparing a study.

```sh
python3 scripts/fork_study.py prepare --config examples/fork-race-study.json --output /tmp/fork-study-example
python3 scripts/fork_study.py run /tmp/fork-study-example
python3 tests/test_fork_study.py
```

The [forwarding study](../examples/fork-race-forwarding-study.json) compares
a line of miners with direct delivery using four matched master seeds.
The examples illustrate the workflow. Their sample sizes may be too small
to estimate rare incentive changes reliably.

### Preparation and recovery

Specify `study`, distinct `seeds`, `trials_per_seed` and `conditions`.
Optional fields include `workers`, `trace_differences`, `analysis_plan` and
`condition_contrasts`. Each condition has a unique `id`, `label` and
single-scenario `config`. The study supplies the seed and trial count.
Omit `trialOffset` from study conditions. The runner assigns consecutive
offsets itself. Optional `batch_trials` limits each condition’s batch size.

Preparation records a manifest with normalized settings, the complete batch
plan, source and binary hashes and the current commit. Large runs split into
smaller batches within the sweep work limit. If a batch takes too long,
choose a smaller batch size before preparing the study.

Resume an interrupted run with the same `run` command and checkout. The
runner validates the manifest, source and binary hashes and completed batch
contents before reusing results. Changed code or settings require a separate
study. Complete the planned jobs regardless of interim significance or
trace capture limits.

### Outputs and uncertainty

The output directory contains `raw/` batch results, `progress.json`,
`summary.json`, `per-seed.csv`, `summary.csv` and `results-per-10000.csv`.
The last file scales both block-count differences, the reward value gap
and the marginal share incentive to 10,000 supplied forks. Additional exports include `case-metrics.csv`,
`share-comparisons.csv`, `paired-outcomes.csv`, `paired-outcome-counts.csv`,
`displacement-groups.csv` and `per-seed-reporting.csv`. Shares use percent,
share differences use percentage points and paired times use seconds.
Report sample counts alongside measurements.

Batch moments merge first within each seed and then across seeds. The pooled
paired interval uses all trials. A separate Student’s t interval uses the
independent master-seed means as replicates. Timings include only trials
that observed the relevant event. Seed intervals are omitted when contributing
counts differ or are zero. Intervals describe pointwise sampling uncertainty
within the chosen model. They do not account for uncertainty about actual
network conditions.

Filtered traces remain in the raw batches. The selection metadata reports
any truncation. Replaying an old seed recovers the same sample. Use fresh
seeds to gather independent evidence.

### Private and public relay comparison

The [private relay study](../examples/fork-race-private-relay-study.json)
varies private membership and public downloads with the same starting fork
and strategies. Its four seeds each contribute 10,000 trials per condition.
When enabled, a 10 ms private link connects the target (40% of hashpower)
to a 19% miner. The other miner retains its ordinary strategy. Group
membership and latency apply across all six cases.

Each entry in `condition_contrasts` names an `id`, `label`, `positive` and
`negative` condition IDs and a `comparison` supported by the engine. Both
conditions require matching discovery inputs. Results cover total and newly
mined target blocks, reward value and the marginal share incentive.

For each relay mode, let `gap` be Bob’s persistence reward minus his switching
reward. The interaction measures how public downloads change the effect of
access to private relay.

```text
private effect(m) = gap(private enabled, m) - gap(private disabled, m)
interaction = private effect(blocks) - private effect(headers)
```

Equivalently, subtract the private-disabled condition’s
`added_persistence_incentive_blocks_vs_headers` from the private-enabled
condition’s value. A negative interaction means public downloads reduce the
private group’s contribution to Bob’s relative payoff. Examine the underlying
gaps to determine whether persistence earns more in either condition.

Cross-condition intervals use Student’s t over differences between matched
master-seed means. The runner writes these contrasts to the summary,
`condition-contrasts.csv` and `condition-contrasts-per-10000.csv`.
