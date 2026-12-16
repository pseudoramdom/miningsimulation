# Reproduce the propagation charts’ simulation points

From the repository root, use a C++20 compiler to regenerate the
[simulation points](propagation-sample.json). The site build uses the
checked-in data, so running the simulator is optional.

```sh
c++ -O3 -std=c++20 -pthread staletip/propagation-sample.cpp -o /tmp/propagation-sample
/tmp/propagation-sample > /tmp/propagation-sample.json
diff -u staletip/propagation-sample.json /tmp/propagation-sample.json
```

The [generator](propagation-sample.cpp) calls Antoine Poinsot’s
[simulation](../simulation.h) for 1,000 independent 365-day runs at each
delay. The seed is `delay_ms * 1000 + run`, with runs numbered from 0.
The nine honest miners have fixed shares of 40, 19, 12, 11, 8, 5, 3, 1 and
1 percent. They build on their own discoveries immediately. Every other
miner receives a block after the same fixed delay.

Each run measures a miner’s stale fraction `s_i` among its accepted and
stale blocks. To isolate the effect of propagation from random variation
in how many blocks each miner discovers, we weight these fractions by
the configured hashrate shares `h_i`. With equal rewards per accepted
block, the network stale fraction and estimated change in revenue per
hash relative to a proportional payout are

```text
network = sum(h_i * s_i)
revenue_i = (network - s_i) / (1 - network)
```

Each `network`, `stale[i]` and `revenue[i]` pair gives the sample mean
and the approximate 95% confidence interval half-width, both as
fractions. Multiply by 100 for percentages. The half-width is 1.96
times the sample standard deviation across runs divided by the square
root of the number of runs. These intervals describe Monte Carlo
uncertainty in the means. They exclude modeling error. The analytical
curves approximate short races, while the simulation also allows forks
to persist over multiple heights.
