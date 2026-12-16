#include "proposal.h"

#include <cassert>
#include <iostream>

using namespace fork_race;

namespace {
struct Check {
    double sum{0}, squared{0};
    unsigned n{0};

    void Add(double value)
    {
        sum += value;
        squared += value * value;
        ++n;
    }

    void Expect(double expected) const
    {
        const auto se{std::sqrt((squared - sum * sum / n) / (n - 1) / n)};
        assert(std::abs(sum / n - expected) < 5 * se);
    }
};

void TestSampler(PersistenceRule rule, Time span)
{
    Config c;
    c.persistence_rule = rule;
    c.public_child_ms = 2000;
    c.horizon_ms = span + *c.public_child_ms;
    const sampling::Proposal proposal{c};
    RNG seeds(71091);
    Check weight, empty, first, short_gap, count, double_bob;
    for (unsigned i{0}; i < 200'000; ++i) {
        const auto [d, w]{proposal.Sample(seeds.rand64())};
        assert(w > 0 && w <= 1 / 0.35);
        Time last{*c.public_child_ms};
        for (const auto& block : d) {
            assert(block.time_ms > last && block.time_ms < c.horizon_ms && block.miner < c.hashrates.size());
            last = block.time_ms;
        }
        weight.Add(w);
        empty.Add(w * d.empty());
        first.Add(w * (!d.empty() && d.front().miner == 0));
        count.Add(w * d.size());
        short_gap.Add(w * (!d.empty() && d.front().time_ms - *c.public_child_ms <= 500));
        double_bob.Add(w * (d.size() >= 2 && d[0].miner == 0 && d[1].miner == 0));
    }
    const double x{span / 600'000.0};
    weight.Expect(1);
    empty.Expect(std::exp(-x));
    first.Expect(0.30 * -std::expm1(-x));
    short_gap.Expect(-std::expm1(-500.5 / 600'000.0));
    count.Expect(x);
    double_bob.Expect(0.09 * (1 - (1+x) * std::exp(-x)));
}
}

int main()
{
    for (const auto rule : {PersistenceRule::STRICT, PersistenceRule::RESOLVE_TIE, PersistenceRule::UNLIMITED}) {
        TestSampler(rule, 60'000);
        TestSampler(rule, 3'600'000);
    }
    std::cout << "Sampler normalization, cutoff and discovery checks passed.\n";
}
