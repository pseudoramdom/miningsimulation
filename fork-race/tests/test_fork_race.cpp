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
    assert(a.new_stale_blocks == b.new_stale_blocks);
    assert(a.unresolved_blocks == b.unresolved_blocks);
    assert(a.new_unresolved_blocks == b.new_unresolved_blocks);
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
        assert(result.unresolved_blocks == 2);
        assert(result.new_unresolved_blocks == 0);
        assert(result.stale_blocks == 0);
        assert(result.new_stale_blocks == 0);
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
    assert(!cold.weighted_switch_ms && warm.weighted_switch_ms);
    assert(cold.first_displacement_ms && !warm.first_displacement_ms);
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

void TestPrivateRelayDelivery()
{
    auto config{TestConfig()};
    config.private_miners = {0, 1};
    config.private_propagation_ms = 10;
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto result{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(result, "body", 1, 2) == 10);
    assert(FirstEventTime(result, "validated", 1, 2) == 60);
    assert(FirstEventTime(result, "body", 1, 3) == 1'010);
    assert(FirstEventTime(result, "body", 2, 3) == 1'100);
    assert(FirstEventTime(result, "body", 2, 2) == 2'100);
    assert(FirstEventTime(result, "private_send", 0, 2) == 0);
    assert(FirstEventTime(result, "private_arrival", 1, 2) == 10);

    const std::vector<Discovery> outsider_discoveries{{1'000, 2}};
    const auto outsider{Run(config, Relay::OFF, Policy::HONEST, outsider_discoveries, true)};
    for (int member : {0, 1}) {
        assert(FirstEventTime(outsider, "body", member, 3) == 1'100);
        assert(FirstEventTime(outsider, "private_send", member, 3) == 1'100);
        assert(FirstEventTime(outsider, "private_arrival", member, 3) == 1'110);
    }

    config.private_miners = {1, 2};
    const auto no_source{Run(config, Relay::OFF, Policy::HONEST, {}, true)};
    assert(!no_source.miners[1].bodies[2]);
    assert(!no_source.miners[2].bodies[2]);
    assert(std::none_of(no_source.events.begin(), no_source.events.end(), [](const auto& event) {
        return event.kind == "private_send";
    }));
    config.relay_miners = {1};
    const auto late_source{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    assert(FirstEventTime(late_source, "body", 1, 2) == 1'100);
    assert(FirstEventTime(late_source, "private_send", 1, 2) == 1'100);
    assert(FirstEventTime(late_source, "body", 2, 2) == 1'110);
    assert(FirstEventTime(late_source, "validated", 2, 2) == 1'160);
}

void TestPrivateRelayDeliveryRaces()
{
    auto config{TestConfig()};
    config.private_miners = {0, 1};
    config.private_propagation_ms = 10;
    config.validation_ms = 200;
    const std::vector<Discovery> early_child{{10, 0}};
    const auto waiting{Run(config, Relay::OFF, Policy::HONEST, early_child, true)};
    assert(FirstEventTime(waiting, "body", 1, 3) == 20);
    assert(FirstEventTime(waiting, "validated", 1, 2) == 210);
    assert(FirstEventTime(waiting, "validated", 1, 3) == 410);

    config.cached_miners = {0, 1, 2};
    config.private_miners.clear();
    const std::vector<Discovery> discoveries{{1'000, 0}, {1'800, 1}, {4'000, 2}};
    const auto ordinary{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    config.private_miners = {0, 1};
    for (Time delay : {100, 2'000}) {
        config.private_propagation_ms = delay;
        const auto slower{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
        AssertSameOutcome(ordinary, slower);
        for (const auto& event : ordinary.events) {
            if (event.kind == "body" || event.kind == "validated") {
                assert(FirstEventTime(slower, event.kind, event.miner, event.block) == event.time_ms);
            }
        }
    }

    config.private_miners = {0, 1, 2};
    config.private_propagation_ms = 0;
    config.cached_miners.clear();
    const auto instant{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(instant, "body", 1, 2) == 0);
    assert(FirstEventTime(instant, "validated", 1, 2) == config.validation_ms);
    const auto sends{std::count_if(instant.events.begin(), instant.events.end(), [](const auto& event) {
        return event.kind == "private_send";
    })};
    assert(sends == 6 * (discoveries.size() + 1));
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

void TestPersistenceRules()
{
    auto config{TestConfig()};
    config.initial_deficit = 1;
    config.cached_miners = {1, 2};
    config.propagation_ms = config.validation_ms = 0;
    config.persistence_ms = 500;
    for (auto rule : {PersistenceRule::STRICT, PersistenceRule::RESOLVE_TIE, PersistenceRule::UNLIMITED}) {
        config.persistence_rule = rule;
        const bool strict{rule == PersistenceRule::STRICT};
        const bool unlimited{rule == PersistenceRule::UNLIMITED};
        const auto run = [&](std::initializer_list<Discovery> schedule) {
            return Run(config, Relay::OFF, Policy::PERSIST, schedule, true);
        };

        // Expiration precedes discoveries at the same timestamp.
        const auto late{run({{500, 0}, {600, 0}})};
        assert(late.blocks[4].parent == (unlimited ? 2U : 3U));
        assert(late.rescued == unlimited);
        const auto tie{run({{499, 0}, {500, 0}})};
        assert(tie.blocks[5].parent == (strict ? 3U : 4U));
        assert(tie.rewards[0] == (strict ? 1U : 3U));
        if (rule == PersistenceRule::RESOLVE_TIE) assert(FirstEventTime(tie, "persistence_resolved", 0, 5) == 500);
        const auto cutoff{run({{499, 0}})};
        assert(!cutoff.unresolved);
        assert(cutoff.convergence_ms.has_value() == strict);
        const auto lost{run({{499, 0}, {600, 1}, {700, 0}})};
        assert(lost.blocks[6].parent == (unlimited ? 4U : 5U));
        const auto limit{run({{499, 0}, {600, 1}, {700, 1}, {800, 0}})};
        assert(limit.blocks[7].parent == 6);
        const auto second_tie{run({{100, 0}, {200, 1}, {300, 0}, {900, 0}})};
        assert(second_tie.rescued == !strict);
        const auto behind_again{run({{100, 0}, {200, 1}, {550, 0}})};
        assert(behind_again.blocks[6].parent == (unlimited ? 4U : 5U));
    }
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
    assert(result.network_settled_ms == result.settled_ms);
    assert(result.event_queue_drained_ms == result.settled_ms);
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
    config.initial_deficit = 1;
    const auto timed_out{Run(config, Relay::OFF, Policy::PERSIST, {}, true)};
    assert(timed_out.network_settled_ms == config.horizon_ms);
    assert(timed_out.event_queue_drained_ms == config.persistence_ms);
    assert(timed_out.settled_ms == timed_out.event_queue_drained_ms);
}

void TestControlledDisplacement()
{
    auto config{TestConfig()};
    config.public_child_ms = 1'200;
    config.job_switch_ms = 200;
    config.persistence_ms = 500;
    for (const auto relay : {Relay::HEADERS, Relay::BLOCKS}) {
        const auto honest{Run(config, relay, Policy::HONEST, {}, true)};
        const auto persist{Run(config, relay, Policy::PERSIST, {}, true)};
        for (const auto* result : {&honest, &persist}) {
            assert(result->blocks.size() == 4 && result->blocks[3].parent == 1);
            assert(FirstEventTime(*result, "supplied_public_child", 1, 3) == 1'200);
            assert(result->first_displacement_ms == 1'350);
            assert(result->rewards == std::vector<unsigned>({0, 2, 0}));
            assert(result->new_rewards == std::vector<unsigned>({0, 0, 0}));
            assert(result->cached_hashrate_at_child_pct == (relay == Relay::BLOCKS ? 100.0 : 30.0));
        }
        assert(honest.lower_work_job_ms == 200 && persist.lower_work_job_ms == 700);
        assert(honest.weighted_switch_ms == 297.5 && persist.weighted_switch_ms == 447.5);
        if (relay == Relay::BLOCKS) {
            assert(FirstEventTime(honest, "body", 2, 2) < *config.public_child_ms);
        } else {
            assert(!honest.miners[2].bodies[2]);
        }
        const std::vector<Discovery> discoveries{{1'500, 0}, {1'550, 0}};
        const auto switching{Run(config, relay, Policy::HONEST, discoveries)};
        const auto continuing{Run(config, relay, Policy::PERSIST, discoveries)};
        assert(switching.blocks[4].parent == 2 && continuing.blocks[4].parent == 2);
        assert(switching.blocks[5].parent == 3 && continuing.blocks[5].parent == 2);
    }
    config.horizon_ms = 1'450;
    const auto clipped{Run(config, Relay::HEADERS, Policy::PERSIST, {})};
    assert(clipped.lower_work_job_ms == 100 && clipped.event_queue_drained_ms == 2'050);
    assert(clipped.network_settled_ms == config.horizon_ms);
    for (const Time invalid : {0, 1'199, 1'200}) {
        const std::vector<Discovery> too_early{{invalid, 0}};
        bool rejected{false};
        try { Run(config, Relay::HEADERS, Policy::HONEST, too_early); }
        catch (const std::invalid_argument&) { rejected = true; }
        assert(rejected);
    }
}

void TestJobTiming()
{
    auto config{TestConfig()};
    config.job_switch_ms = 200;
    const auto tie{Run(config, Relay::HEADERS, Policy::HONEST, {})};
    assert(!tie.weighted_switch_ms && !tie.first_displacement_ms && tie.lower_work_job_ms == 0);
    assert(!tie.cached_hashrate_at_child_pct);

    config.initial_deficit = 1;
    config.cached_miners = {2};
    const auto behind{Run(config, Relay::HEADERS, Policy::HONEST, {}, true)};
    assert(behind.first_displacement_ms == 0 && behind.lower_work_job_ms == 200);
    assert(behind.weighted_switch_ms == 60);
    assert(behind.cached_hashrate_at_child_pct == 65);
    assert(FirstEventTime(behind, "mining_tip", 0, 2) == 0);
    assert(FirstEventTime(behind, "mining_tip", 0, 3) == 200);

    config.job_switch_ms = 500;
    const std::vector<Discovery> discoveries{{10, 1}, {500, 0}};
    const auto jobs{Run(config, Relay::HEADERS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(jobs, "job_issued", 0, 4) == 160);
    assert(FirstEventTime(jobs, "mining_tip", 0, 3) == 500);
    assert(jobs.blocks[5].parent == 3);
    assert(FirstEventTime(jobs, "mining_tip", 0, 4) == 660);
}

void TestBlockReward()
{
    auto config{TestConfig()};
    config.block_reward = 2.125;
    for (unsigned miner : {0U, 1U}) {
        const auto result{Run(config, Relay::BLOCKS, Policy::HONEST, std::vector<Discovery>{{100, miner}})};
        const auto value{Value(config, result)};
        assert(result.rewards[0] == (miner == 0 ? 2U : 0U));
        assert(value.target == (miner == 0 ? 3.125 : 0));
        assert(value.network == (miner == 0 ? 3.125 : 2));
    }
    const auto open{Value(config, Run(config, Relay::OFF, Policy::HONEST, {}))};
    assert(open.target == 0 && open.network == 0);
}

void TestEqualWorkPolicies()
{
    auto config{TestConfig()};
    config.cached_miners = {1, 2};
    config.first_seen = FirstSeen::A;
    config.propagation_ms = config.validation_ms = 0;
    for (auto policy : {Policy::HONEST, Policy::PERSIST}) {
        for (auto rule : {TiePolicy::FIRST_SEEN, TiePolicy::OWN_BLOCK_FIRST}) {
            config.tie_policy = rule;
            const bool own{rule == TiePolicy::OWN_BLOCK_FIRST};
            const auto initial{Run(config, Relay::OFF, policy, std::vector<Discovery>{{100, 0}}, true)};
            assert(initial.blocks[3].parent == (own ? 2U : 1U));
            assert(initial.rescued == own);
            assert(initial.first_displacement_ms.has_value() == !own);
            assert(initial.rewards[0] == (own ? 2U : 1U));
        }
    }

    config.first_seen = FirstSeen::B;
    config.submit_delay_ms = 200;
    config.job_switch_ms = 50;
    const std::vector<Discovery> schedule{{100, 1}, {150, 0}, {400, 0}};
    for (auto policy : {Policy::HONEST, Policy::PERSIST}) {
        config.persistence_ms = 0;
        for (auto rule : {TiePolicy::FIRST_SEEN, TiePolicy::OWN_BLOCK_FIRST}) {
            config.tie_policy = rule;
            const bool own{rule == TiePolicy::OWN_BLOCK_FIRST};
            const auto race{Run(config, Relay::OFF, policy, schedule, true)};
            assert(race.first_displacement_ms == 300);
            assert(race.blocks[4].parent == 2);
            assert(race.blocks[5].parent == (own ? 4U : 3U));
            assert(race.rescued == own);
            if (own) assert(FirstEventTime(race, "active_tip", 0, 4) == 350);
        }
    }
    config.initial_deficit = 1;
    const auto behind{Run(config, Relay::OFF, Policy::HONEST, {})};
    assert(behind.miners[0].active_tip == 3);
}

void TestSubmissionDelay()
{
    auto config{TestConfig()};
    config.submit_delay_ms = 200;
    config.job_switch_ms = 50;
    config.cached_miners = {1, 2};
    const std::vector<Discovery> discoveries{{100, 1}, {250, 1}, {350, 1}, {4999, 1}};
    for (auto network : {NetworkModel::DIRECT, NetworkModel::FORWARDING}) {
        config.network_model = network;
        const auto result{Run(config, Relay::HEADERS, Policy::HONEST, discoveries, true)};
        assert(result.blocks[3].found_ms == 100);
        assert(FirstEventTime(result, "submitted", 1, 3) == 300);
        assert(FirstEventTime(result, "active_tip", 1, 3) == 300);
        assert(FirstEventTime(result, "mining_tip", 1, 3) == 350);
        assert(FirstEventTime(result, "body", 0, 3) == 400);
        assert(result.blocks[4].parent == 1 && result.blocks[5].parent == 3);
        assert(result.weighted_switch_ms == 0.35 * 50 + 0.65 * 200);
        assert(FirstEventTime(result, "submitted", 1, 6) == 5199);
        assert(result.common_tip == 6 && result.network_settled_ms >= 5199);
    }
    config.public_child_ms = 100;
    const auto scheduled{Run(config, Relay::OFF, Policy::HONEST, {}, true)};
    assert(FirstEventTime(scheduled, "active_tip", 1, 3) == 100);
    assert(FirstEventTime(scheduled, "peer_send", 1, 3) == 100);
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
    config.public_child_ms = 20'000;
    config.horizon_ms += *config.public_child_ms;
    const auto after_child{GenerateDiscoveries(config, 42)};
    assert(after_child.size() == first.size());
    for (size_t i{0}; i < first.size(); ++i) {
        assert(after_child[i].time_ms == first[i].time_ms + *config.public_child_ms);
        assert(after_child[i].miner == first[i].miner);
    }
}

Config ForwardingConfig()
{
    auto config{TestConfig()};
    config.network_model = NetworkModel::FORWARDING;
    config.initial_deficit = 1;
    config.stale_source_peers.clear();
    return config;
}

void TestForwardingActiveChain()
{
    const auto config{ForwardingConfig()};
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto result{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(result, "body", 1, 4) == 1'100);
    assert(FirstEventTime(result, "peer_send", 1, 4) == 1'100);
    assert(FirstEventTime(result, "validated", 1, 4) == 1'150);
    assert(FirstEventTime(result, "body", 2, 4) == 1'200);
    for (const auto& miner : result.miners) assert(miner.active_tip == 4);
}

void TestForwardingCompetingBranches()
{
    const auto config{ForwardingConfig()};
    const std::vector<Discovery> equal_work{{1'000, 0}};
    const auto stopped{Run(config, Relay::OFF, Policy::PERSIST, equal_work, true)};
    assert(stopped.miners[1].validated[4]);
    assert(stopped.miners[1].active_tip == 3);
    assert(!stopped.miners[2].headers[4]);
    assert(FirstEventTime(stopped, "fetch", 1, 4) == 1'100);
    assert(FirstEventTime(stopped, "fetch", 1, 2) == 1'100);
    assert(FirstEventTime(stopped, "body", 1, 4) == 2'100);
    const std::vector<Discovery> overtakes{{1'000, 0}, {1'500, 0}};
    const auto crossed{Run(config, Relay::OFF, Policy::PERSIST, overtakes, true)};
    // Miner 1 already knows the parent header, so the stronger tip arrives with its body.
    // It still waits for the ancestors requested at 1'100 before activating and forwarding.
    assert(FirstEventTime(crossed, "body", 1, 5) == 1'600);
    assert(FirstEventTime(crossed, "peer_send", 1, 5) == 2'250);
    for (const auto& miner : crossed.miners) assert(miner.active_tip == 5);
    // Miner 2 never heard of the branch, so it downloads the tip with its ancestors.
    for (const unsigned block : {2, 4, 5}) {
        assert(FirstEventTime(crossed, "fetch", 2, block) == 2'350);
        assert(FirstEventTime(crossed, "body", 2, block) == 3'350);
    }
}

void TestForwardingCompactReconstruction()
{
    auto config{ForwardingConfig()};
    config.initial_deficit = 0;
    config.cached_miners = {1};
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto fetched = [](const Result& result, unsigned block) {
        return std::any_of(result.events.begin(), result.events.end(), [&](const auto& event) {
            return event.kind == "fetch" && event.miner == 2 && event.block == block;
        });
    };
    // Miner 1 holds B, so the stronger child needs no download and crosses in one validation.
    const auto off{Run(config, Relay::OFF, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(off, "body", 1, 3) == 1'100);
    assert(FirstEventTime(off, "active_tip", 1, 3) == 1'150);
    // Without stale relay miner 2 has no parent header: it downloads both blocks.
    assert(FirstEventTime(off, "fetch", 2, 3) == 1'250);
    assert(FirstEventTime(off, "fetch", 2, 2) == 1'250);
    assert(FirstEventTime(off, "active_tip", 2, 3) == 2'350);
    // A known stale header makes the child usable at once; only the parent is downloaded.
    const auto headers{Run(config, Relay::HEADERS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(headers, "body", 2, 3) == 1'250);
    assert(!fetched(headers, 3));
    assert(FirstEventTime(headers, "fetch", 2, 2) == 1'250);
    assert(FirstEventTime(headers, "active_tip", 2, 3) == 2'350);
    // With the stale block already downloaded nothing is fetched when the child arrives.
    const auto blocks{Run(config, Relay::BLOCKS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(blocks, "body", 2, 2) == 1'100);
    assert(FirstEventTime(blocks, "body", 2, 3) == 1'250);
    assert(!fetched(blocks, 3));
    assert(FirstEventTime(blocks, "active_tip", 2, 3) == 1'300);
}

void TestForwardingPublicStaleRelay()
{
    auto config{ForwardingConfig()};
    config.relay_miners = {1, 2};
    config.stale_source_peers = {1};
    const auto headers{Run(config, Relay::HEADERS, Policy::HONEST, {}, true)};
    const auto blocks{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    for (const int miner : {1, 2}) {
        assert(headers.miners[miner].headers[2]);
        assert(!headers.miners[miner].bodies[2]);
        assert(blocks.miners[miner].validated[2]);
    }
    assert(FirstEventTime(headers, "stale_arrival", 2, 2) == 200);
    assert(FirstEventTime(blocks, "body", 1, 2) == 1'100);
    assert(FirstEventTime(blocks, "body", 2, 2) == 2'200);
    assert(std::none_of(blocks.events.begin(), blocks.events.end(), [](const auto& event) {
        return event.kind == "stale_send" && event.miner == 2 && event.peer_miner == 1;
    }));
    for (const auto participants : {std::vector<unsigned>{1}, std::vector<unsigned>{2}}) {
        config.relay_miners = participants;
        const auto isolated{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
        assert(!isolated.miners[2].headers[2]);
    }
    config.relay_miners = {1, 2};
    config.stale_source_peers.clear();
    const auto no_source{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    assert(!no_source.miners[1].headers[2]);
    assert(!no_source.miners[2].headers[2]);
    config.cached_miners = {1};
    const auto cached_source{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    assert(FirstEventTime(cached_source, "body", 2, 2) == 1'100);
}

void TestForwardingSubsequentStaleAndPrivateRelay()
{
    auto config{ForwardingConfig()};
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto headers{Run(config, Relay::HEADERS, Policy::PERSIST, discoveries, true)};
    const auto blocks{Run(config, Relay::BLOCKS, Policy::PERSIST, discoveries, true)};
    assert(headers.miners[2].headers[4]);
    assert(!headers.miners[2].bodies[4]);
    assert(blocks.miners[2].validated[4]);
    assert(blocks.miners[2].active_tip == 3);
    assert(FirstEventTime(headers, "stale_arrival", 2, 4) == 1'200);
    assert(FirstEventTime(blocks, "body", 2, 4) == 3'200);
    config.private_miners = {0, 2};
    const auto private_relay{Run(config, Relay::OFF, Policy::PERSIST, discoveries, true)};
    assert(FirstEventTime(private_relay, "body", 2, 4) == 1'010);
    assert(private_relay.miners[2].active_tip == 3);
}

void TestSelectiveStaleRelay()
{
    auto config{ForwardingConfig()};
    config.relay_miners = {1, 2};
    config.stale_source_peers = {1};
    config.fetch_miners = {2};
    config.serve_miners = {1};

    const auto cold{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    assert(cold.miners[2].headers[2]);
    assert(!cold.miners[1].bodies[2] && !cold.miners[2].bodies[2]);
    assert(std::any_of(cold.events.begin(), cold.events.end(), [](const auto& event) {
        return event.kind == "stale_arrival" && event.miner == 2 && event.block == 2 && !event.have_block;
    }));

    config.cached_miners = {1};
    const auto incidental{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    assert(FirstEventTime(incidental, "fetch", 2, 2) == 100);
    assert(incidental.miners[2].bodies[2]);
    assert(std::any_of(incidental.events.begin(), incidental.events.end(), [](const auto& event) {
        return event.kind == "stale_arrival" && event.miner == 2 && event.block == 2 && event.have_block;
    }));
    assert(!Run(config, Relay::HEADERS, Policy::HONEST, {}).miners[2].bodies[2]);

    config.serve_miners = std::vector<unsigned>{};
    const auto unwilling{Run(config, Relay::BLOCKS, Policy::HONEST, {})};
    assert(unwilling.miners[2].headers[2] && !unwilling.miners[2].bodies[2]);

    config.cached_miners.clear();
    config.serve_miners.reset();
    config.fetch_miners = {1};
    const auto headers_first{Run(config, Relay::BLOCKS, Policy::HONEST, {}, true)};
    assert(FirstEventTime(headers_first, "stale_arrival", 2, 2) == 200);
    assert(FirstEventTime(headers_first, "body", 1, 2) == 1'100);
    assert(!headers_first.miners[2].bodies[2]);

    config.network_model = NetworkModel::DIRECT;
    config.serve_miners = std::vector<unsigned>{};
    const auto direct{Run(config, Relay::BLOCKS, Policy::HONEST, {})};
    assert(direct.miners[1].bodies[2] && direct.miners[2].headers[2] && !direct.miners[2].bodies[2]);
}

void TestOrdinaryEqualWorkRelay()
{
    auto config{ForwardingConfig()};
    config.initial_deficit = 0;
    config.stale_source_peers = {1};
    config.relay_miners = {1};
    for (bool skip_fetch : {false, true}) {
        config.skip_equal_work_fetch = skip_fetch;
        for (Relay relay : {Relay::OFF, Relay::HEADERS, Relay::BLOCKS}) {
            const auto result{Run(config, relay, Policy::HONEST, {})};
            assert(result.miners[1].headers[2]);
            assert(result.miners[1].bodies[2] == (!skip_fetch || relay == Relay::BLOCKS));
            assert(result.miners[1].active_tip == 1);
        }
    }
}

void TestForwardingZeroDelayAndOrdering()
{
    auto config{ForwardingConfig()};
    config.propagation_ms = config.stale_header_ms = config.fetch_ms = config.validation_ms = 0;
    const std::vector<Discovery> discoveries{{1'000, 0}, {1'000, 2}};
    for (const auto relay : {Relay::OFF, Relay::HEADERS, Relay::BLOCKS}) {
        const auto result{Run(config, relay, Policy::HONEST, discoveries, true)};
        assert(result.blocks[5].parent == 4);
        assert(result.events.size() < 200);
        for (const auto& miner : result.miners) assert(miner.active_tip == 5);
    }
}

void TestForwardingHeaderOnlyFetchRecovery()
{
    auto config{ForwardingConfig()};
    config.initial_deficit = 0;
    config.horizon_ms = 1'000'000;
    config.propagation_ms = 10'000;
    config.fetch_ms = 60'000;
    config.validation_ms = 120'000;
    config.stale_header_ms = 10;
    const std::vector<Discovery> discoveries{{1'000, 2}, {2'000, 1}, {700'000, 2}};
    const auto result{Run(config, Relay::HEADERS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(result, "stale_arrival", 0, 3) == 11'010);
    assert(FirstEventTime(result, "fetch_unavailable", 0, 3) == 11'010);
    assert(FirstEventTime(result, "body", 1, 3) == 71'000);
    // Stronger tips whose parent header is known arrive with their body, so only
    // validation and the missing ancestor download remain.
    assert(FirstEventTime(result, "active_tip", 1, 5) == 830'000);
    assert(FirstEventTime(result, "stale_send", 1, 4) == 830'000);
    assert(FirstEventTime(result, "body", 0, 5) == 840'000);
    assert(FirstEventTime(result, "fetch", 0, 3) == 840'000);
    assert(FirstEventTime(result, "body", 0, 3) == 900'000);
    for (const auto& miner : result.miners) assert(miner.active_tip == 5);
    const auto blocks{Run(config, Relay::BLOCKS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(blocks, "stale_send", 1, 3) == 71'000);
    assert(FirstEventTime(blocks, "body", 0, 3) == 131'010);
}

void TestForwardingStaleAfterValidationRace()
{
    auto config{ForwardingConfig()};
    config.initial_deficit = 0;
    // Miner 1 finds its own block while the target's stronger child is still validating.
    const std::vector<Discovery> discoveries{{1'000, 0}, {1'175, 1}};
    const auto result{Run(config, Relay::HEADERS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(result, "body", 1, 3) == 1'100);
    assert(FirstEventTime(result, "active_tip", 1, 4) == 1'175);
    assert(FirstEventTime(result, "validated", 1, 3) == 1'200);
    assert(FirstEventTime(result, "stale_send", 1, 3) == 1'200);
    assert(FirstEventTime(result, "stale_arrival", 2, 3) == 1'300);
}

void TestForwardingInitialAnnouncement()
{
    auto config{ForwardingConfig()};
    config.initial_deficit = 0;
    // At equal work the target's neighbor downloads its block but does not forward it.
    const auto tied{Run(config, Relay::OFF, Policy::HONEST, {}, true)};
    assert(FirstEventTime(tied, "peer_send", 0, 2) == 0);
    assert(FirstEventTime(tied, "fetch", 1, 2) == 100);
    assert(FirstEventTime(tied, "validated", 1, 2) == 1'150);
    assert(tied.miners[1].active_tip == 1);
    assert(!tied.miners[2].headers[2]);
    // A block that is already behind is not the target's tip, so nothing is announced.
    config.initial_deficit = 1;
    const auto behind{Run(config, Relay::OFF, Policy::HONEST, {}, true)};
    assert(!behind.miners[1].headers[2]);
}

bool OnChain(const Result& result, unsigned ancestor, unsigned tip)
{
    while (result.blocks[tip].height > result.blocks[ancestor].height) tip = result.blocks[tip].parent;
    return tip == ancestor;
}

void TestForwardingActiveBlockIsNotStale()
{
    auto config{ForwardingConfig()};
    config.hashrates = {25, 25, 25, 25};
    config.peer_links = {{0, 1}, {1, 2}, {2, 3}, {1, 3}};
    config.initial_deficit = 0;
    config.cached_miners = {2};
    config.relay_miners = {0, 1, 2, 3};
    config.private_miners = {0, 3};
    config.validation_ms = config.stale_header_ms = 0;
    // Miner 3 adopts the target's branch over the private link and announces the displaced
    // A as stale. A is still miner 1's active tip, so miner 1 must not pass that on.
    const std::vector<Discovery> discoveries{{1'000, 0}};
    const auto result{Run(config, Relay::HEADERS, Policy::HONEST, discoveries, true)};
    assert(FirstEventTime(result, "stale_send", 3, 1) == 1'010);
    for (const auto& event : result.events) {
        if (event.kind == "stale_send" && event.miner >= 0) assert(!OnChain(result, event.block, event.active_tip));
    }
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
            config.job_switch_ms = seed >= 4 ? 2'500 : 0;
            config.public_child_ms = deficit == 0 && seed >= 4 ? std::optional<Time>{1'050} : std::nullopt;
            config.network_model = seed % 4 >= 2 ? NetworkModel::FORWARDING : NetworkModel::DIRECT;
            config.private_miners = seed % 2 == 0 ? std::vector<unsigned>{0, 2} : std::vector<unsigned>{};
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
                        if (block >= 3U + deficit + config.public_child_ms.has_value()) ++new_rewards[accepted.miner];
                    }
                    assert(result.rewards == rewards);
                    assert(result.new_rewards == new_rewards);
                    const auto accepted{std::accumulate(rewards.begin(), rewards.end(), 0U)};
                    const auto new_accepted{std::accumulate(new_rewards.begin(), new_rewards.end(), 0U)};
                    assert(accepted + result.stale_blocks + result.unresolved_blocks == result.blocks.size() - 1);
                    assert(new_accepted + result.new_stale_blocks + result.new_unresolved_blocks == discoveries.size());
                    assert(result.new_stale_blocks <= result.stale_blocks);
                    assert(result.new_unresolved_blocks <= result.unresolved_blocks);
                    assert(result.lower_work_job_ms >= 0 && result.lower_work_job_ms <= config.horizon_ms);
                    assert(result.network_settled_ms >= config.horizon_ms);
                    assert(result.network_settled_ms <= result.event_queue_drained_ms);
                    assert(result.settled_ms == result.event_queue_drained_ms);
                    std::vector<std::vector<bool>> validated(config.hashrates.size(),
                                                             std::vector<bool>(result.blocks.size(), false));
                    auto bodies{validated};
                    Time previous{-1};
                    for (const auto& event : result.events) {
                        assert(event.time_ms >= previous);
                        if (event.kind == "mined") assert(event.time_ms < config.horizon_ms);
                        if (event.kind == "body" || event.kind == "mined") bodies[event.miner][event.block] = true;
                        if (event.kind == "private_send" || event.kind == "private_arrival") {
                            assert(std::find(config.private_miners.begin(), config.private_miners.end(), event.miner) != config.private_miners.end());
                            assert(std::find(config.private_miners.begin(), config.private_miners.end(), event.peer_miner) != config.private_miners.end());
                            assert(event.miner != event.peer_miner);
                            const int sender{event.kind == "private_send" ? event.miner : event.peer_miner};
                            assert(bodies[sender][event.block]);
                        }
                        if (config.network_model == NetworkModel::FORWARDING) {
                            if (event.kind == "fetch" || event.kind == "fetch_arrival") {
                                assert(event.peer_miner < 0 ? event.block == 2 : bodies[event.peer_miner][event.block]);
                            }
                            if (event.kind == "fetch_unavailable") {
                                assert(event.peer_miner < 0 ? event.block != 2 : !bodies[event.peer_miner][event.block]);
                            }
                            if (event.kind == "peer_send" || event.kind == "stale_send") {
                                if (event.miner >= 0) {
                                    const std::pair<unsigned, unsigned> edge{std::minmax(static_cast<unsigned>(event.miner), static_cast<unsigned>(event.peer_miner))};
                                    const auto links{PeerLinks(config)};
                                    assert(std::find(links.begin(), links.end(), std::pair<unsigned, unsigned>{edge.first, edge.second}) != links.end());
                                    if (event.kind == "peer_send" || relay == Relay::BLOCKS) {
                                        for (unsigned block{event.block}; block; block = result.blocks[block].parent) assert(bodies[event.miner][block]);
                                    }
                                } else {
                                    assert(event.kind == "stale_send" && event.block == 2);
                                    assert(std::find(config.stale_source_peers.begin(), config.stale_source_peers.end(), event.peer_miner) != config.stale_source_peers.end());
                                }
                                if (event.kind == "stale_send") {
                                    assert(relay != Relay::OFF);
                                    if (event.miner >= 0) assert(!OnChain(result, event.block, event.active_tip));
                                    assert(std::find(config.relay_miners.begin(), config.relay_miners.end(), event.peer_miner) != config.relay_miners.end());
                                    assert(event.miner < 0 || std::find(config.relay_miners.begin(), config.relay_miners.end(), event.miner) != config.relay_miners.end());
                                }
                            }
                        }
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
    TestPrivateRelayDelivery();
    TestPrivateRelayDeliveryRaces();
    TestPersistenceLimits();
    TestPersistenceRules();
    TestCutoffAndSettlement();
    TestControlledDisplacement();
    TestJobTiming();
    TestSubmissionDelay();
    TestEqualWorkPolicies();
    TestBlockReward();
    TestDiscoveryStreams();
    TestForwardingActiveChain();
    TestForwardingCompetingBranches();
    TestForwardingCompactReconstruction();
    TestForwardingPublicStaleRelay();
    TestSelectiveStaleRelay();
    TestOrdinaryEqualWorkRelay();
    TestForwardingSubsequentStaleAndPrivateRelay();
    TestForwardingZeroDelayAndOrdering();
    TestForwardingHeaderOnlyFetchRecovery();
    TestForwardingStaleAfterValidationRace();
    TestForwardingInitialAnnouncement();
    TestForwardingActiveBlockIsNotStale();
    TestStateInvariants();
    std::cout << "Fork-race tests passed.\n";
}
