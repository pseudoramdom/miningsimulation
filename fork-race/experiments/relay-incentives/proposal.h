#pragma once

#include "../../fork_race.h"

#include <array>

namespace fork_race::sampling {

struct Draw {
    std::vector<Discovery> discoveries;
    double weight;
};

class Proposal {
    struct Component {
        double fraction;
        unsigned bob_prefix;
        unsigned short_at;
        double short_mass;
        double density_ratio;
    };

    static constexpr unsigned PREFIX{8};
    static constexpr double NATURAL{0.35};
    const Config& config;
    const double p;
    const double deadline_mass;

    // Only a strict deadline requires a winning discovery before time expires.
    double PrefixMass(unsigned index) const
    {
        return index == 1 && config.persistence_rule == PersistenceRule::RESOLVE_TIE ? 1 : deadline_mass;
    }
    std::vector<Component> components;

    static double Mass(double milliseconds) { return -std::expm1(-milliseconds / 600'000.0); }
    static double Uniform(RNG& rng) { return (rng.rand64() >> 11) * 0x1.0p-53; }

    void Add(double fraction, unsigned bob, unsigned at, double window)
    {
        const double mass{Mass(window)};
        double probability{mass};
        for (unsigned i{0}; i < bob; ++i) probability *= p * PrefixMass(i);
        components.push_back({fraction, bob, at, mass, fraction / probability});
    }

public:
    explicit Proposal(const Config& c)
        : config{c}, p{c.hashrates[0] / 100},
          deadline_mass{c.persistence_rule == PersistenceRule::UNLIMITED ? 1.0 : Mass(c.persistence_ms + 300)}
    {
        ValidateConfig(c);
        // Later races and workers on old jobs need support outside the first Bob prefix.
        const double window{double(2 * c.fetch_ms + 1'000)};
        for (unsigned i{0}; i < PREFIX; ++i) {
            Add(0.12 / PREFIX, 0, i, window);
            Add(0.08 / PREFIX, 0, i, 500);
        }
        Add(0.10, 1, 1, window);
        Add(0.25, 2, 2, window);
        Add(0.05, 1, 1, 500);
        Add(0.05, 2, 2, 500);
    }

    Draw Sample(uint64_t seed) const
    {
        RNG select(seed ^ 0x74e24b33352c6419ULL);
        RNG intervals(seed);
        RNG finders(seed ^ 0x9e3779b97f4a7c15ULL);
        const double r{Uniform(select)};
        double cumulative{NATURAL};
        const Component* chosen{nullptr};
        for (const auto& c : components) {
            cumulative += c.fraction;
            if (r < NATURAL || r >= cumulative) continue;
            chosen = &c;
            break;
        }

        // Condition the underlying quantiles, before millisecond rounding. Keep latent
        // draws beyond the cutoff so the likelihood is always on the same sample space.
        std::array<double, PREFIX> times{}, miners{};
        for (unsigned i{0}; i < PREFIX; ++i) {
            times[i] = Uniform(intervals);
            miners[i] = Uniform(finders);
            if (chosen && i < chosen->bob_prefix) {
                times[i] *= PrefixMass(i);
                miners[i] *= p;
            }
            if (chosen && i == chosen->short_at) times[i] *= chosen->short_mass;
        }
        double density{NATURAL};
        for (const auto& c : components) {
            if (times[c.short_at] >= c.short_mass) continue;
            unsigned i{0};
            while (i < c.bob_prefix && miners[i] < p && times[i] < PrefixMass(i)) ++i;
            if (i == c.bob_prefix) density += c.density_ratio;
        }

        Draw result{{}, 1 / density};
        Time t{config.public_child_ms.value_or(0)};
        for (unsigned i{0}; ; ++i) {
            const double u{i < PREFIX ? times[i] : Uniform(intervals)};
            t += std::max<Time>(1, std::llround(-600'000.0 * std::log1p(-u)));
            if (t >= config.horizon_ms) break;
            const double v{100 * (i < PREFIX ? miners[i] : Uniform(finders))};
            unsigned miner{0};
            double sum{config.hashrates[0]};
            while (miner + 1 < config.hashrates.size() && v >= sum) sum += config.hashrates[++miner];
            result.discoveries.push_back({t, miner});
        }
        return result;
    }
};

}
