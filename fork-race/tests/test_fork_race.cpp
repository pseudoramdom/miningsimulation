#include <algorithm>
#include <cassert>
#include <iostream>
#include <numeric>
#include <span>
#include <vector>

#include "../fork_race.h"

using namespace fork_race;

Config TestConfig()
{
    Config config;
    config.horizon_ms = 5'000;
    config.propagation_ms = 100;
    config.stale_header_ms = 100;
    config.fetch_ms = 1'000;
    config.validation_ms = 50;
    config.persistence_ms = 10'000;
    config.cached_miners.clear();
    return config;
}

void AssertSameOutcome(const Result& a, const Result& b)
{
    assert(a.common_tip == b.common_tip);
    assert(a.unresolved == b.unresolved);
    assert(a.rescued == b.rescued);
    assert(a.rewards == b.rewards);
    assert(a.new_rewards == b.new_rewards);
    assert(a.stale_blocks == b.stale_blocks);
    assert(a.blocks.size() == b.blocks.size());
    for (size_t i{0}; i < a.blocks.size(); ++i) {
        assert(a.blocks[i].id == b.blocks[i].id);
        assert(a.blocks[i].parent == b.blocks[i].parent);
        assert(a.blocks[i].miner == b.blocks[i].miner);
        assert(a.blocks[i].height == b.blocks[i].height);
        assert(a.blocks[i].found_ms == b.blocks[i].found_ms);
    }
    assert(a.miners.size() == b.miners.size());
    for (size_t i{0}; i < a.miners.size(); ++i) {
        assert(a.miners[i].active_tip == b.miners[i].active_tip);
        assert(a.miners[i].mining_tip == b.miners[i].mining_tip);
    }
}

Time FirstEventTime(const Result& result, std::string_view kind, int miner, unsigned block)
{
    const auto event{std::find_if(result.events.begin(), result.events.end(), [&](const TraceEvent& event) {
        return event.kind == kind && event.miner == miner && event.block == block;
    })};
    assert(event != result.events.end());
    return event->time_ms;
}

void TestHonestTie()
{
    const auto config{TestConfig()};
    for (const auto relay : {Relay::OFF, Relay::HEADERS, Relay::BLOCKS}) {
        const auto result{Run(config, relay, Policy::HONEST, {}, true)};
        assert(result.miners[0].active_tip == 2);
        assert(result.miners[0].mining_tip == 2);
        assert(result.miners[1].active_tip == 1);
        assert(result.miners[2].active_tip == 1);
        assert(result.common_tip == 0);
        assert(result.unresolved);
        assert(!result.rescued);
        assert(std::accumulate(result.rewards.begin(), result.rewards.end(), 0U) == 0);
    }
}

void TestBehindOneOnlyCatchesUp()
{
    auto config{TestConfig()};
    config.initial_deficit = 1;
    const std::vector<Discovery> discoveries{{50, 0}};
    const auto result{Run(config, Relay::BLOCKS, Policy::PERSIST, discoveries, true)};
    assert(result.blocks.size() == 5);
    assert(result.blocks[4].parent == 2);
    assert(result.blocks[4].height == result.blocks[3].height);
    assert(!result.rescued);
    assert(result.rewards[0] == 0);
    for (const auto& miner : result.miners) assert(miner.active_tip == 3);
}

void TestFetchAndValidation()
{
    const auto config{TestConfig()};
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto cold{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    const auto warm{Run(config, Relay::BLOCKS, Policy::HONEST, discoveries, true)};
    assert(cold.rescued && warm.rescued);
    for (int miner : {1, 2}) {
        const auto parent_body{FirstEventTime(cold, "body", miner, 2)};
        const auto parent_validated{FirstEventTime(cold, "validated", miner, 2)};
        const auto child_validated{FirstEventTime(cold, "validated", miner, 3)};
        const auto adopted{FirstEventTime(cold, "active_tip", miner, 3)};
        assert(parent_body >= discoveries[0].time_ms + config.propagation_ms + config.fetch_ms);
        assert(parent_validated >= parent_body + config.validation_ms);
        assert(child_validated >= parent_validated + config.validation_ms);
        assert(adopted >= child_validated);
        assert(FirstEventTime(warm, "active_tip", miner, 3) < adopted);
    }
}

void TestRaceOutcomeAndRewards()
{
    const auto config{TestConfig()};
    const std::vector<Discovery> discoveries{{1'000, 0}, {1'800, 1}, {4'000, 1}};
    const auto cold{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    const auto warm{Run(config, Relay::BLOCKS, Policy::HONEST, discoveries, true)};
    assert(!cold.rescued && warm.rescued);
    assert(!cold.unresolved && !warm.unresolved);
    assert(cold.blocks[4].parent == 1);
    assert(warm.blocks[4].parent == 3);
    assert(cold.rewards == std::vector<unsigned>({0, 3, 0}));
    assert(warm.rewards == std::vector<unsigned>({2, 2, 0}));
    assert(cold.new_rewards == std::vector<unsigned>({0, 2, 0}));
    assert(warm.new_rewards == std::vector<unsigned>({1, 2, 0}));
    for (const auto* result : {&cold, &warm}) {
        const auto accepted{std::accumulate(result->rewards.begin(), result->rewards.end(), 0U)};
        assert(accepted == result->blocks[result->common_tip].height);
        assert(accepted + result->stale_blocks + 1 == result->blocks.size());
    }
}

void TestDisplacedBranchRevival()
{
    auto config{TestConfig()};
    config.initial_deficit = 1;
    const std::vector<Discovery> discoveries{{1'000, 0}, {2'000, 0}};
    const auto result{Run(config, Relay::BLOCKS, Policy::PERSIST, discoveries, true)};
    assert(result.blocks[4].parent == 2);
    assert(result.blocks[5].parent == 4);
    assert(result.rescued);
    assert(!result.unresolved);
    assert(result.rewards == std::vector<unsigned>({3, 0, 0}));
    assert(result.new_rewards == std::vector<unsigned>({2, 0, 0}));
    assert(result.stale_blocks == 2);
    for (const auto& miner : result.miners) assert(miner.active_tip == 5);
}

void TestRelayControls()
{
    auto config{TestConfig()};
    const std::vector<Discovery> discoveries{{1'000, 0}, {1'800, 1}, {4'000, 1}};
    config.relay_miners.clear();
    for (const auto policy : {Policy::HONEST, Policy::PERSIST}) {
        const auto baseline{Run(config, Relay::OFF, policy, discoveries)};
        AssertSameOutcome(baseline, Run(config, Relay::HEADERS, policy, discoveries));
        AssertSameOutcome(baseline, Run(config, Relay::BLOCKS, policy, discoveries));
    }
    config.relay_miners = {0, 1, 2};
    config.cached_miners = {0, 1, 2};
    for (const auto policy : {Policy::HONEST, Policy::PERSIST}) {
        const auto baseline{Run(config, Relay::OFF, policy, discoveries)};
        AssertSameOutcome(baseline, Run(config, Relay::HEADERS, policy, discoveries));
        AssertSameOutcome(baseline, Run(config, Relay::BLOCKS, policy, discoveries));
    }
    config.cached_miners.clear();
    config.fetch_ms = 0;
    config.validation_ms = 0;
    const auto baseline{Run(config, Relay::OFF, Policy::HONEST, discoveries)};
    AssertSameOutcome(baseline, Run(config, Relay::BLOCKS, Policy::HONEST, discoveries));
}

void TestPersistenceLimits()
{
    auto config{TestConfig()};
    config.initial_deficit = 1;
    config.persistence_ms = 500;
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto expired{Run(config, Relay::OFF, Policy::PERSIST, discoveries, true)};
    assert(expired.blocks[4].parent == 3);
    config.persistence_ms = 10'000;
    const auto continuing{Run(config, Relay::OFF, Policy::PERSIST, discoveries, true)};
    assert(continuing.blocks[4].parent == 2);
    config.max_deficit = 0;
    const auto abandoned{Run(config, Relay::OFF, Policy::PERSIST, discoveries, true)};
    assert(abandoned.blocks[4].parent == 3);
    const auto honest{Run(config, Relay::OFF, Policy::HONEST, discoveries)};
    AssertSameOutcome(abandoned, honest);
}

void TestCutoffAndSettlement()
{
    auto config{TestConfig()};
    config.horizon_ms = 1'050;
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto result{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    assert(result.blocks.size() == 4);
    assert(result.rescued);
    assert(result.settled_ms > config.horizon_ms);
    assert(std::count_if(result.events.begin(), result.events.end(), [](const TraceEvent& event) {
        return event.kind == "mined";
    }) == 1);
    for (const Time time : {-1, 1'050, 2'000}) {
        bool rejected{false};
        try {
            const std::vector<Discovery> invalid{{time, 1}};
            Run(config, Relay::OFF, Policy::HONEST, invalid);
        } catch (const std::invalid_argument&) {
            rejected = true;
        }
        assert(rejected);
    }
}

void TestDiscoveryStreams()
{
    auto config{TestConfig()};
    config.horizon_ms = 3'600'000;
    const auto first{GenerateDiscoveries(config, 42)};
    const auto second{GenerateDiscoveries(config, 42)};
    const auto other{GenerateDiscoveries(config, 43)};
    assert(!first.empty());
    assert(first.size() == second.size());
    bool different{first.size() != other.size()};
    Time previous{-1};
    for (size_t i{0}; i < first.size(); ++i) {
        assert(first[i].time_ms == second[i].time_ms);
        assert(first[i].miner == second[i].miner);
        assert(first[i].time_ms >= previous);
        assert(first[i].time_ms < config.horizon_ms);
        assert(first[i].miner < config.hashrates.size());
        if (i < other.size()) different |= first[i].time_ms != other[i].time_ms || first[i].miner != other[i].miner;
        previous = first[i].time_ms;
    }
    assert(different);
    const auto result{Run(config, Relay::OFF, Policy::HONEST, first)};
    AssertSameOutcome(result, Run(config, Relay::OFF, Policy::HONEST, second));
}

void TestStateInvariants()
{
    auto config{TestConfig()};
    config.horizon_ms = 86'400'000;
    config.fetch_ms = 30'000;
    config.persistence_ms = 600'000;
    config.relay_miners = {0, 2};
    for (int deficit : {0, 1}) {
        config.initial_deficit = deficit;
        for (uint64_t seed{0}; seed < 8; ++seed) {
            const auto discoveries{GenerateDiscoveries(config, seed)};
            for (const auto relay : {Relay::OFF, Relay::HEADERS, Relay::BLOCKS}) {
                for (const auto policy : {Policy::HONEST, Policy::PERSIST}) {
                    const auto result{Run(config, relay, policy, discoveries, true)};
                    for (size_t i{1}; i < result.blocks.size(); ++i) {
                        const auto& block{result.blocks[i]};
                        assert(block.id == i);
                        assert(block.parent < block.id);
                        assert(block.height == result.blocks[block.parent].height + 1);
                    }
                    for (size_t i{0}; i < result.miners.size(); ++i) {
                        const auto& miner{result.miners[i]};
                        assert(miner.headers.size() == result.blocks.size());
                        assert(miner.bodies.size() == result.blocks.size());
                        assert(miner.validated.size() == result.blocks.size());
                        assert(miner.validated[miner.active_tip]);
                        assert(miner.validated[miner.mining_tip]);
                        if (i != 0 || policy == Policy::HONEST) assert(miner.active_tip == miner.mining_tip);
                        for (size_t j{0}; j < result.blocks.size(); ++j) {
                            if (miner.bodies[j]) assert(miner.headers[j]);
                            if (miner.validated[j]) {
                                assert(miner.bodies[j]);
                                assert(miner.validated[result.blocks[j].parent]);
                                assert(result.blocks[j].height <= result.blocks[miner.active_tip].height);
                            }
                        }
                    }
                    std::vector<unsigned> rewards(config.hashrates.size());
                    std::vector<unsigned> new_rewards(config.hashrates.size());
                    for (unsigned block{result.common_tip}; block != 0; block = result.blocks[block].parent) {
                        const auto& accepted{result.blocks[block]};
                        ++rewards[accepted.miner];
                        if (block >= 3U + deficit) ++new_rewards[accepted.miner];
                    }
                    assert(result.rewards == rewards);
                    assert(result.new_rewards == new_rewards);
                    std::vector<std::vector<bool>> validated(config.hashrates.size(),
                                                             std::vector<bool>(result.blocks.size(), false));
                    Time previous{-1};
                    for (const auto& event : result.events) {
                        assert(event.time_ms >= previous);
                        if (event.kind == "mined") assert(event.time_ms < config.horizon_ms);
                        if (event.kind == "validated" || event.kind == "mined") {
                            assert(event.block == 0 || validated[event.miner][result.blocks[event.block].parent]);
                            validated[event.miner][event.block] = true;
                        }
                        previous = event.time_ms;
                    }
                }
            }
        }
    }
}

int main()
{
    TestHonestTie();
    TestBehindOneOnlyCatchesUp();
    TestFetchAndValidation();
    TestRaceOutcomeAndRewards();
    TestDisplacedBranchRevival();
    TestRelayControls();
    TestPersistenceLimits();
    TestCutoffAndSettlement();
    TestDiscoveryStreams();
    TestStateInvariants();
    std::cout << "Fork-race tests passed.\n";
}
