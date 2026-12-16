# How early downloads change the payoff from staying on a competing branch

With 30% hashpower and equal block rewards, switching earned more under
all three persistence rules in the reference experiment. Early downloads
narrowed that gap. For a miner willing to stay one block behind indefinitely,
the estimated break-even hashpower fell by about **0.007 percentage points**
for absolute rewards and **0.004 percentage points** for marginal revenue
share. A miner already close to break-even can care about that difference.

The experiment supplies a fork. It cannot say how often that opportunity
arises, what a miner would earn annually, or whether other strategies are
profitable. Nothing here establishes general relay safety.

## What the experiment measures

Bob has 30% of the hashpower and mines B. Alice and Charlie each have
35%. Bob connects to Alice, who connects to Charlie. Only Bob starts with
the body of B. An external source offers B to Alice. The reference supplies
Alice’s A2 at two seconds, then starts random discovery. A missing block
takes one second to fetch, a hop takes 100 ms, and validation takes 50 ms.
Workers submit and switch jobs immediately. Everyone participates in relay.
Bob gives up if he falls two blocks behind.

Each draw uses the same discoveries for all six combinations of switching
or staying, with ordinary relay, headers, or early downloads. The reward
gap D is staying minus switching. The marginal incentive M subtracts Bob’s
baseline share of the change in total rewards from D. Both are in reward
units per supplied fork. A positive M favors staying for a miner who would
otherwise earn his hashpower fraction of all rewards.

The effect of early downloads is the **difference between two gaps**.
If downloads help both choices equally, the effect on persistence is zero.

## Scheduled A2, six-hour discovery cutoff

Each rule used 300,000 weighted draws over 20 master seeds. Gaps are
per fork. The last column rescales the paired change to a million
supplied forks, with an approximate pointwise 95% interval.

| Rule | Measure | Ordinary | Headers | Downloads | Change per million |
|---|---|---:|---:|---:|---:|
| Strict, 60 s | D | −0.027954 | −0.027954 | −0.027954 | +0.275 [0.264, 0.287] |
| Strict, 60 s | M | −0.019299 | −0.019299 | −0.019299 | +0.197 [0.186, 0.207] |
| Resolve a tie, 60 s | D | −0.012122 | −0.012122 | −0.012116 | +5.78 [5.59, 5.97] |
| Resolve a tie, 60 s | M | −0.003468 | −0.003468 | −0.003464 | +4.12 [3.96, 4.29] |
| No deadline | D | −0.122856 | −0.122856 | −0.122775 | +80.2 [65.4, 94.9] |
| No deadline | M | −0.009401 | −0.009401 | −0.009344 | +56.5 [42.7, 70.2] |

The unrounded pairs determine the final column. The interval for the
no-deadline absolute gap under downloads was [−0.12677, −0.11878].
At 30%, the relay effect is small compared with the loss from staying.

**The cutoff matters.** With no deadline, the estimated fraction of
forks with workers still on opposite initial branches in at least one
case fell from 3.18% at one hour to 0.12% at two hours. We observed no
such splits at six hours. The headers-only absolute gap moved from
−0.13507 to −0.12359 to −0.12286. Workers agreeing on an initial branch
can still disagree on its latest tip. Final active-tip disagreements are
reported separately. The simulator credits only the common prefix.

## Download time and sparse changes

For comparison with the original study, return to its one-hour cutoff.
These are weighted estimates of the change in D per million supplied
forks. The two rightmost columns count actual changed forks in separate
ordinary samples of one million each.

| Rule | 1 s estimate | 5 s estimate | 1 s count | 5 s count |
|---|---:|---:|---:|---:|
| Strict, 60 s | +0.266 | +0.979 | 0 | 0 |
| Resolve a tie, 60 s | +5.86 | +27.0 | 3 | 11 |
| No deadline | +84.3 | +371.3 | 27 | 117 |

The published strict run at one second had one changed fork. The fresh
ordinary sample saw none. Its two-sided exact 95% interval for the change
frequency still extends to 3.69 per million. Counts cannot identify
the signed mean payoff, since a change may be worth several blocks or
favor switching. Early data can save more time when the later fetch would
take longer. The weighted results at five seconds illustrate why a zero
in the original table cannot settle the comparison.

## How far does break-even move?

The six-hour estimates below use a separate matched set of seeds for
the hashpower brackets. A positive shift means a lower threshold with
downloads. Parentheses give approximate 95% paired bootstrap intervals on
the shift in **percentage points**. The threshold levels themselves
have considerably more sampling uncertainty than their paired difference.

| Rule | Measure | Headers | Downloads | Shift |
|---|---|---:|---:|---:|
| No deadline | D | 42.6371% | 42.6304% | +0.00677 (0.00524 to 0.01080) |
| No deadline | M | 30.5776% | 30.5731% | +0.00445 (0.00231 to 0.00623) |
| Resolve a tie | D | 49.4426% | 49.4345% | +0.00810 (0.00597 to 0.01963) |
| Resolve a tie | M | 32.2668% | 32.2625% | +0.00436 (0.00339 to 0.00765) |
| Strict | M | 91.0709% | 91.0711% | −0.00022 (−0.00030 to −0.00018) |

For example, the no-deadline headers-only D crossing has an interval
of 42.13–43.07%. Shared discoveries cancel much of the uncertainty
when subtracting the two roots. The estimates are local interpolations,
with uncertainty about how they apply to Bitcoin miners. The strict absolute gap stayed
negative throughout the exploratory 26–52% grid. Its instantaneous
60-second bound rules out a positive absolute break-even in that
idealized case. We did not extrapolate a root for the delayed network.

**What if B pays more?** Only the original B receives the multiplier.
At 30% with no deadline the estimated reward threshold for D moved from
2.08857× to 2.08764×, a reduction of 0.00093× [0.00079, 0.00109].
For M it moved from 1.11899× to 1.11825×, a reduction of 0.00074×
[0.00059, 0.00091]. The multiplier changes the payoff of a fixed
strategy. The model omits fee recycling and endogenous block selection.

See [all roots and intervals](results/thresholds.csv) and
[reward sensitivity](results/rewards.csv).

## Equal work without a supplied A2

Let the next random block decide which tip leads. When Bob saw A first,
compare preferring his own B with keeping A. In both cases Bob switches
to the stronger chain as soon as one appears. The quantity below is the
downloads-minus-headers benefit under the own-block preference, less the
same benefit under first-seen. Each condition uses a one-hour cutoff and
200,000 weighted draws.

| Worker submission / job delay | Change in D per million | Change in M per million |
|---|---:|---:|
| 0 / 0 ms | +133.8 [125.6, 142.0] | +76.8 [68.8, 84.9] |
| 100 / 0 ms | +145.2 | +88.2 |
| 0 / 50 ms | +139.3 | +82.1 |
| 100 / 50 ms | +151.3 | +94.2 |
| 500 / 500 ms | +259.4 | +200.4 |

The last row has too little support in one arm for a paired interval.
With zero worker delays, seeing B first and following first-seen gave
the same estimated switching benefit as deliberately preferring B.
Ordinary sampling with the own-block preference found 70 changed forks
and 140 additional rewards in one million. At six hours, the estimated
benefit to switching from B was 125.8 [116.3, 135.3] per million.
This effect exists before asking whether Bob should mine a lower-work
branch. See [preference contrasts](results/preference.csv).

## Who can deliver the branch?

In a separate one-hour, no-deadline cohort, early downloads increased
the persistence gap by 82.3 [58.8, 105.7] reward units per million forks
on the three-miner line. With all three miners connected directly, Alice
declining stale-body service, no adoption, or a private 10 ms Bob–Charlie
link, we observed zero changes in that gap. These zeroes are observations
under specific routing and caching rules.

On the line, the private link improved Bob’s persistence gap under
headers by 75.7 [49.7, 101.8] per million. With early downloads the private
link’s estimated contribution was −6.5 [−19.0, 5.9]. Removing Bob alone
from public stale announcements retained the effect because the initial
source could still reach Alice. Excluding Charlie left too little evidence
for a precise estimate. The nine-miner tree’s scheduled-child estimate
also had too little support. With a natural tie, switching from B on the
tree gained 150.8 rewards per million from downloads.

**Caching B is insufficient in this model.** Even with everyone holding B
at time zero, we measured +79.1 [55.8, 102.5] per million for persistence.
A later child of B can itself tie the public branch. Alice can
announce that child as stale to Charlie before its successor arrives.

See [network estimates](results/network-summary.csv) and
[matched comparisons](results/contrasts.csv).

## Four ordinary draws worth inspecting

- **Scheduled child and cached control.** Seed 82300, offset 29772. The
  cache control already has B, yet Charlie validates Bob’s leading tip
  at 1,346.981 s with downloads and 1,348.031 s with headers. His
  discovery at 1,347.032 s falls between them. Bob’s persistence gap
  improves by four blocks in both examples.
- **Equal work.** Seed 83200, offset 11489. Bob earns two additional
  blocks under each mining policy. The persistence gap stays unchanged.
- **Negative change.** Seed 1023, offset 987229, with five-second
  downloads and a strict 60-second deadline. Switching improves by one
  block while staying earns the same, reducing the gap by one. This
  previously identified example is outside the production seed cohorts.

[Replay inputs and outcomes](results/replays.json) include CLI arguments
for the full events. These draws illustrate mechanisms and are excluded
from the estimates as separate observations.

## Scope and reproducibility

The archive covers 251 conditions, each with 20 master seeds. The 41.84
million paired draws include four million validation draws. Many conditions
reuse seeds. The total therefore counts condition draws and includes
correlated observations. The ten slow-delivery comparisons agreed with direct Monte
Carlo within 0.93 combined standard errors. The study uses fixed delays,
parallel downloads, eager validation, immediate publication on submission
and no withholding, bandwidth contention or reorganization costs. The
confidence intervals measure sampling variation within this model.

[How to reproduce](README.md) · [Condition flags and seeds](results/conditions.csv) ·
[Validation](results/validation.csv) · [All main estimates](results/main-summary.csv) ·
[Equal-work estimates](results/equal-summary.csv)
