#include <algorithm>
#include <cassert>
#include <cmath>
#include <initializer_list>
#include <iostream>
#include <numeric>
#include <optional>
#include <stdexcept>
#include <vector>

#include "../fork_race.h"

using namespace fork_race;

struct Samples {
    double sum{0};
    double squares{0};
    unsigned count{0};

    void Add(double observed, double expected = 0)
    {
        const double difference{observed - expected};
        sum += difference;
        squares += difference * difference;
        ++count;
    }

    double StandardError() const
    {
        return std::sqrt((squares - sum * sum / count) / (count - 1) / count);
    }

    void Compare(const char* metric, double expected) const
    {
        std::cout << "  " << metric << ": " << sum / count << " (SE " << StandardError()
                  << ", expected " << expected << ")\n";
        assert(std::abs(sum / count - expected) <= 5 * StandardError());
    }

    void Check(unsigned unresolved) const
    {
        // Allow for every still-pending block moving the estimate in the least favorable direction.
        assert(std::abs(sum) + unresolved <= 5 * count * StandardError());
    }
};

void TestHonestMining(Time delay_ms, double stale_rate, double target_share)
{
    Config config;
    config.hashrates = {30, 27, 13, 10, 10, 5, 3, 1, 1};
    config.initial_deficit = 1;
    config.cached_miners = {1, 2, 3, 4, 5, 6, 7, 8};
    config.horizon_ms = 86'400'000;
    config.propagation_ms = delay_ms;
    config.validation_ms = config.fetch_ms = config.persistence_ms = 0;
    constexpr unsigned DAYS{2'000};
    RNG seeds{42};
    std::vector<unsigned> found(config.hashrates.size());
    unsigned discoveries{0}, stale{0}, unresolved{0};
    // Blocks in the same race are dependent. Estimate the sampling error from independent days.
    Samples stale_counts, target_rewards;
    for (unsigned day{0}; day < DAYS; ++day) {
        const auto schedule{GenerateDiscoveries(config, seeds.rand64())};
        const auto result{Run(config, Relay::OFF, Policy::HONEST, schedule)};
        for (const auto& discovery : schedule) ++found[discovery.miner];
        // The supplied A, B and A2 cannot be part of an unconditional stale rate.
        const unsigned accepted{std::accumulate(result.new_rewards.begin(), result.new_rewards.end(), 0U)};
        assert(accepted + result.new_stale_blocks + result.new_unresolved_blocks == schedule.size());
        discoveries += schedule.size();
        stale += result.new_stale_blocks;
        unresolved += result.new_unresolved_blocks;
        stale_counts.Add(result.new_stale_blocks, stale_rate * schedule.size());
        target_rewards.Add(result.new_rewards[0], target_share * accepted);
    }
    const double expected{DAYS * config.horizon_ms / 600'000.0};
    assert(std::abs(discoveries - expected) < 5 * std::sqrt(expected));
    for (size_t i{0}; i < found.size(); ++i) {
        const double p{config.hashrates[i] / 100};
        assert(std::abs(found[i] - discoveries * p) < 5 * std::sqrt(discoveries * p * (1 - p)));
    }
    stale_counts.Check(unresolved);
    target_rewards.Check(unresolved);
    std::cout << delay_ms << " ms, " << stale << " stale out of " << discoveries
              << " discoveries, " << unresolved << " pending\n";
}

void TestInstantPropagationBound()
{
    Config config;
    config.initial_deficit = 1;
    config.cached_miners = {1, 2};
    config.propagation_ms = config.validation_ms = config.fetch_ms = 0;
    config.horizon_ms = config.persistence_ms = 60'000;
    const double x{config.persistence_ms / 600'000.0};
    const double lambda{x * config.hashrates[0] / 100};
    const double two_or_more{1 - (1 + lambda) * std::exp(-lambda)};
    const double only_one{lambda * std::exp(-x)};
    const double bound{two_or_more - only_one};

    constexpr int TRIALS{100'000};
    RNG seeds{42};
    int total_gain{0}, total_bound{0};
    for (int i{0}; i < TRIALS; ++i) {
        const auto schedule{GenerateDiscoveries(config, seeds.rand64())};
        const auto honest{Run(config, Relay::OFF, Policy::HONEST, schedule)};
        const auto persist{Run(config, Relay::OFF, Policy::PERSIST, schedule)};
        assert(!honest.unresolved && !persist.unresolved);
        const int gain{int(persist.rewards[0]) - int(honest.rewards[0])};
        const auto found{std::count_if(schedule.begin(), schedule.end(), [](const auto& d) { return d.miner == 0; })};
        // Only the original B can be gained. A lone target discovery can only tie and is lost.
        const int limit{(found >= 2) - (found == 1 && schedule.size() == 1)};
        assert(gain <= limit);
        total_gain += gain;
        total_bound += limit;
    }
    const double variance{two_or_more + only_one - bound * bound};
    assert(std::abs(total_bound - TRIALS * bound) <= 5 * std::sqrt(TRIALS * variance));
    std::cout << "Instant propagation, mean gain " << double(total_gain) / TRIALS
              << ", theoretical upper bound " << bound << '\n';
}

struct Benchmark {
    double win;
    double gap;
    double chain_change;
};

Benchmark InstantBenchmark(PersistenceRule rule, double p, double x)
{
    const double q{1 - p}, repeat{p * q};
    if (rule == PersistenceRule::UNLIMITED) {
        const double d{1 - repeat}, win{p * p / d};
        return {win, win - p * q * q / (d * d), -p / d};
    }

    const auto poisson_tail = [x](unsigned n) {
        double mass{std::exp(-x)}, tail{1};
        for (unsigned i{1}; i <= n; ++i) {
            tail -= mass;
            mass *= x / i;
        }
        return std::max(0.0, tail);
    };

    Benchmark result{};
    double reach{p};
    for (unsigned k{1}; reach > 1e-16; ++k, reach *= repeat) {
        // Tie k needs 2k-1 discoveries. Only a strict win also needs discovery 2k before expiry.
        const double tie{reach * poisson_tail(2 * k - 1)};
        const double win{p * (rule == PersistenceRule::STRICT ? reach * poisson_tail(2 * k) : tie)};
        result.win += win;
        // Charge each tie one reward, then refund all k plus B if Bob wins.
        result.gap += (k + 1) * win - tie;
        result.chain_change -= tie;
    }
    return result;
}

std::vector<Discovery> UntilDecision(const Config& config, uint64_t seed)
{
    // With instant relay the unlimited race ends last. Subsequent discoveries
    // add identical rewards to both strategies, even if a deadline has passed.
    auto schedule{GenerateDiscoveries(config, seed)};
    int deficit{config.initial_deficit};
    for (size_t i{0}; i < schedule.size(); ++i) {
        deficit += schedule[i].miner == 0 ? -1 : 1;
        if (deficit < 0 || deficit > 1) {
            schedule.resize(i + 1);
            return schedule;
        }
    }
    throw std::runtime_error("Calibration horizon censored a race");
}

struct PayoffSamples {
    Config config;
    Samples target, network, marginal;

    PayoffSamples(const Config& base, double multiplier) : config{base}
    {
        config.block_reward = multiplier;
    }

    void Add(const Result& honest, const Result& persist)
    {
        const auto before{Value(config, honest)}, after{Value(config, persist)};
        target.Add(after.target, before.target);
        network.Add(after.network, before.network);
        // Use the baseline share p because the supplied public blocks skew Bob's observed share.
        marginal.Add(MarginalIncentive(config, after.target - before.target, after.network - before.network));
    }

    void Compare(double p, const Benchmark& expected) const
    {
        // Recovering B changes both Bob's rewards and the total paid to miners.
        const double premium{(config.block_reward - 1) * expected.win};
        std::cout << "  B reward multiplier " << config.block_reward << "x\n";
        target.Compare("reward gap", expected.gap + premium);
        network.Compare("network reward change", expected.chain_change + premium);
        marginal.Compare("share-adjusted gap", expected.gap - p * expected.chain_change + (1 - p) * premium);
    }
};

void CheckInstantPolicies(const Config& config, const std::vector<Discovery>& schedule, Policy policy, const Result& off)
{
    const auto check = [&](const Result& result) {
        assert(result.common_tip == off.common_tip);
        assert(result.rescued == off.rescued && result.unresolved == off.unresolved);
        assert(result.rewards == off.rewards && result.new_rewards == off.new_rewards);
    };
    for (const auto relay : {Relay::HEADERS, Relay::BLOCKS}) {
        check(Run(config, relay, policy, schedule));
    }

    // With instant delivery a tie reached by Bob puts his own block on top.
    // Even a strict timeout then follows B until the tie breaks.
    if (policy == Policy::PERSIST && config.persistence_rule == PersistenceRule::STRICT) return;
    Config own{config};
    own.first_seen = FirstSeen::A;
    own.tie_policy = TiePolicy::OWN_BLOCK_FIRST;
    check(Run(own, Relay::OFF, policy, schedule));
    if (policy == Policy::PERSIST && config.persistence_rule == PersistenceRule::RESOLVE_TIE) {
        own.persistence_rule = PersistenceRule::STRICT;
        check(Run(own, Relay::OFF, policy, schedule));
    }
}

constexpr Time DEADLINE_MS{60'000};

void TestPersistence(PersistenceRule rule, double p, const char* label, unsigned trials,
                     std::initializer_list<double> multipliers = {1.0}, int initial_deficit = 1)
{
    Config config;
    config.hashrates = {100 * p, 50 * (1 - p), 50 * (1 - p)};
    config.initial_deficit = initial_deficit;
    config.cached_miners = {1, 2};
    config.propagation_ms = config.validation_ms = config.fetch_ms = config.stale_header_ms = 0;
    config.persistence_rule = rule;
    config.persistence_ms = DEADLINE_MS;
    config.horizon_ms = 86'400'000;
    const auto behind{InstantBenchmark(rule, p, config.persistence_ms / 600'000.0)};
    // Starting tied, Bob saves B under both policies if he discovers the next block.
    // Otherwise A2 puts him one behind and the original benchmark applies.
    const double immediate_win{initial_deficit == 0 ? p : 0};
    const double displaced{1 - immediate_win};
    const Benchmark delta{displaced * behind.win, displaced * behind.gap, displaced * behind.chain_change};

    RNG seeds{42};
    Samples wins, gaps, chain_changes;
    // Reward multipliers change accounting only. Reuse the exact same races.
    std::vector<PayoffSamples> payoffs;
    for (const double multiplier : multipliers) payoffs.emplace_back(config, multiplier);
    for (unsigned i{0}; i < trials; ++i) {
        const auto schedule{UntilDecision(config, seeds.rand64())};
        const auto honest{Run(config, Relay::OFF, Policy::HONEST, schedule)};
        const auto persist{Run(config, Relay::OFF, Policy::PERSIST, schedule)};
        assert(!honest.unresolved && !persist.unresolved);
        assert(persist.miners[0].mining_tip == persist.common_tip);
        if (i < 1'000) {
            CheckInstantPolicies(config, schedule, Policy::HONEST, honest);
            CheckInstantPolicies(config, schedule, Policy::PERSIST, persist);
        }
        const int gap{int(persist.rewards[0]) - int(honest.rewards[0])};
        const int change{int(persist.blocks[persist.common_tip].height) - int(honest.blocks[honest.common_tip].height)};
        assert(honest.rescued == (initial_deficit == 0 && schedule.front().miner == 0));
        assert(gap == (persist.rescued && !honest.rescued ? 1 : change));
        wins.Add(persist.rescued);
        gaps.Add(gap);
        chain_changes.Add(change);
        for (auto& samples : payoffs) samples.Add(honest, persist);
    }

    std::cout << label << (initial_deficit ? ", one behind, " : ", equal work, ")
              << 100 * p << "% hashpower, " << trials << " paired trials (seed 42)\n";
    wins.Compare("win probability", immediate_win + delta.win);
    gaps.Compare("block gap", delta.gap);
    chain_changes.Compare("chain length change", delta.chain_change);
    for (const auto& samples : payoffs) samples.Compare(p, delta);
}

void TestPersistenceBenchmarks()
{
    using enum PersistenceRule;
    struct Roots {
        PersistenceRule rule;
        const char* label;
        double reward_absolute, reward_marginal;
        std::optional<double> hash_absolute;
        double hash_marginal;
    };
    // At x = 0.1 the strict upper bound is negative for all p > 0, since (px)^2/2 < px exp(-x).
    constexpr Roots checks[]{
        {STRICT, "Strict 60 s", 66.8076777374, 65.9504608869, std::nullopt, 0.9104727831},
        {RESOLVE_TIE, "Resolve ties at 60 s", 2.3329920981, 1.4757029973, 0.4998984651, 0.3332932192},
        {UNLIMITED, "Unlimited", 2.0675105485, 1.0964436407, 0.4301597090, 0.3058542795},
    };
    constexpr double P{0.30}, X{DEADLINE_MS / 600'000.0};
    for (const auto& test : checks) {
        const auto expected{InstantBenchmark(test.rule, P, X)};
        assert(std::abs(expected.gap + (test.reward_absolute - 1) * expected.win) < 1e-9);
        assert(std::abs(expected.gap - P * expected.chain_change +
                        (1 - P) * (test.reward_marginal - 1) * expected.win) < 1e-9);
        TestPersistence(test.rule, P, test.label, 250'000, {0.5, 1.0, 2.5, test.reward_absolute, test.reward_marginal});
        TestPersistence(test.rule, P, test.label, 50'000, {2.5}, 0);

        if (test.hash_absolute) {
            const auto count{InstantBenchmark(test.rule, *test.hash_absolute, X)};
            assert(std::abs(count.gap) < 1e-9);
            TestPersistence(test.rule, *test.hash_absolute, "Block-count break-even", 100'000);
        }
        const auto share{InstantBenchmark(test.rule, test.hash_marginal, X)};
        assert(std::abs(share.gap - test.hash_marginal * share.chain_change) < 1e-9);
        TestPersistence(test.rule, test.hash_marginal, "Marginal share break-even", 100'000);
    }
}

int main()
{
    // d985f51 README, hashrate-weighted stale rate and accepted share of the 30% miner.
    TestHonestMining(100, 0.00013434224, 0.299996);
    TestHonestMining(10'000, 0.013060291, 0.300974);
    TestInstantPropagationBound();
    TestPersistenceBenchmarks();
}
