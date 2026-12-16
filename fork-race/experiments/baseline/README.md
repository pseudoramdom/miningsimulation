# Million-fork baseline

Bob (30%) and Alice (35%) start on competing branches. Alice extends her branch
after two seconds. Charlie (35%) connects through Alice. Each trial uses the
same discoveries for all six combinations of relay policy and mining strategy.
All three scenarios reuse seed 42, so they can also be compared trial by trial.

## Reproduce the results

Run these commands from the repository's `fork-race/` directory with a C++20
compiler and Python 3. The script uses only the Python standard library.

```sh
clang++ -O3 -std=c++20 fork_race.cpp -o fork-race
python3 experiments/baseline/reproduce.py --traces-only
python3 experiments/baseline/reproduce.py
```

The first check replays two traces. The full check also runs one million paired
forks per scenario. It compares the complete CLI output to the saved JSON,
allowing small rounding differences in floating-point statistics. Counts and
event times must match exactly. The archived model 5 runs used a strict
deadline. When checking with model 7 the script fills in the original
default settings and updates the expected model version in memory. Rewriting
the archive with `--write` requires the model version in `config.json`.
[config.json](config.json) records the model version, shared CLI options,
scenario overrides and zero-based replay index.

## Bob's reward gap

Each gap counts accepted blocks earned by persisting minus those earned by
switching, summed across one million supplied forks. Bob's initial block counts
if it ends up on the shared chain. The change is the gap under stale block relay minus
the gap under stale header relay.

| CLI output | Download | Persistence | Stale header relay | Stale block relay | Change |
|---|---:|---:|---:|---:|---:|
| [Short](short.json) | 1 s | 3 s | −1,465 | −1,465 | 0 |
| [Main](main.json) | 1 s | 60 s | −27,499 | −27,496 | +3 |
| [Slow](slow.json) | 5 s | 60 s | −27,499 | −27,499 | 0 |

In the main scenario, stale block relay changed the gap in one fork. Each case
had 209 unresolved forks. Only blocks in the common chain prefix count toward
rewards. These samples provide little precision about rare changes in the gap.

## Replay trial 718980

Charlie discovers a block at 24.489 seconds. With [one-second downloads](trace-1s.json),
Charlie validates Bob's leading branch at 23.727 seconds with stale block relay
and 24.827 seconds with stale header relay. His discovery lands on different
branches.
With [five-second downloads](trace-5s.json), both validations come after the
discovery. To inspect the first replay directly, run the following command.

```sh
./fork-race --seed 42 --trial-offset 718980 --runs 1 --trace-trials 1 \
  --miners 30,35,35 --network-model forwarding --public-child-ms 2000 \
  --cached-miners none --fetch-ms 1000 --persistence-ms 60000 --json
```
