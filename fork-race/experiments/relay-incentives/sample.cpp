#include "../../fork_race_options.h"
#include "proposal.h"

#include <iomanip>
#include <iostream>

namespace {

using namespace fork_race;
using namespace fork_race::sampling;

struct Outcome {
    double blocks, network, saved;

    Outcome operator-(const Outcome& other) const
    {
        return {blocks - other.blocks, network - other.network, saved - other.saved};
    }
};

struct Signed {
    unsigned positive{0}, negative{0};
    double up{0}, down{0}, squared{0}, mass{0}, largest{0};
    int example_up{-1}, example_down{-1};

    void Add(double x, double weight, int trial)
    {
        if (x == 0) return;
        mass += weight;
        const double value{x * weight};
        squared += value * value;
        largest = std::max(largest, std::abs(value));
        if (x > 0) {
            if (!positive++) example_up = trial;
            up += value;
        } else {
            if (!negative++) example_down = trial;
            down += value;
        }
    }

    void Write(const char* name, const char* metric, unsigned n) const
    {
        std::cout << name << ',' << metric << ',' << (up + down) / n << ',' << positive << ',' << negative
                  << ',' << up / n << ',' << down / n << ',' << mass / n << ',' << squared << ',' << largest
                  << ',' << example_up << ',' << example_down << '\n';
    }
};

struct Contrast {
    Signed reward, marginal, saved;

    void Add(const Config& config, Outcome x, double weight, int trial)
    {
        const auto v{Value(config, x.blocks, x.network, x.saved)};
        reward.Add(v.target, weight, trial);
        marginal.Add(MarginalIncentive(config, v.target, v.network), weight, trial);
        saved.Add(x.saved, weight, trial);
    }

    void Write(const char* name, unsigned n) const
    {
        reward.Write(name, "D", n);
        marginal.Write(name, "M", n);
        saved.Write(name, "W", n);
    }
};

void Sample(const cli::Options& options, bool conditional)
{
    const auto& config{options.config};
    if (options.trace_differences || options.json || options.trace_trials) {
        throw std::invalid_argument("The paired sampler produces CSV only.");
    }
    const Proposal proposal{config};
    RNG seeds{options.seed};
    for (unsigned i{0}; i < options.trial_offset; ++i) seeds.rand64();
    Contrast off, headers, blocks, switching, staying, interaction;
    Signed weight, unresolved, split;
    for (unsigned i{0}; i < options.runs; ++i) {
        const int trial{static_cast<int>(options.trial_offset + i)};
        const uint64_t seed{seeds.rand64()};
        const auto draw{conditional ? proposal.Sample(seed) : Draw{GenerateDiscoveries(config, seed), 1}};
        bool open{false}, divided{false};
        const auto outcome = [&](Relay relay, Policy policy) {
            const auto result{Run(config, relay, policy, draw.discoveries)};
            open |= result.unresolved;
            divided |= !result.convergence_ms.has_value();
            return Outcome{double(result.rewards[0]), double(result.blocks[result.common_tip].height), double(result.rescued)};
        };
        const auto os{outcome(Relay::OFF, Policy::HONEST)}, op{outcome(Relay::OFF, Policy::PERSIST)};
        const auto hs{outcome(Relay::HEADERS, Policy::HONEST)}, hp{outcome(Relay::HEADERS, Policy::PERSIST)};
        const auto bs{outcome(Relay::BLOCKS, Policy::HONEST)}, bp{outcome(Relay::BLOCKS, Policy::PERSIST)};
        off.Add(config, op - os, draw.weight, trial);
        headers.Add(config, hp - hs, draw.weight, trial);
        blocks.Add(config, bp - bs, draw.weight, trial);
        switching.Add(config, bs - hs, draw.weight, trial);
        staying.Add(config, bp - hp, draw.weight, trial);
        interaction.Add(config, (bp - bs) - (hp - hs), draw.weight, trial);
        weight.Add(1, draw.weight, trial);
        unresolved.Add(open, draw.weight, trial);
        split.Add(divided, draw.weight, trial);
    }
    std::cout << std::setprecision(17)
              << "comparison,metric,mean,positive,negative,up,down,mass,squared,largest,example_up,example_down\n";
    off.Write("off", options.runs);
    headers.Write("headers", options.runs);
    blocks.Write("downloads", options.runs);
    switching.Write("switch", options.runs);
    staying.Write("stay", options.runs);
    interaction.Write("delta", options.runs);
    weight.Write("diagnostic", "weight", options.runs);
    unresolved.Write("diagnostic", "unresolved", options.runs);
    split.Write("diagnostic", "split", options.runs);
}

}

int main(int argc, char** argv)
{
    try {
        if (argc < 2 || (std::string_view{argv[1]} != "direct" && std::string_view{argv[1]} != "conditional")) {
            throw std::invalid_argument("Usage: sample direct|conditional [fork-race options]");
        }
        Sample(cli::Parse(argc - 1, argv + 1), std::string_view{argv[1]} == "conditional");
        return 0;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
