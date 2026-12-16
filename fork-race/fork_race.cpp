#include "fork_race_options.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <iomanip>
#include <iostream>
#include <limits>
#include <numeric>
#include <sstream>
#include <stdexcept>
#include <string_view>
#include <type_traits>

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>

EM_JS(void, ReportProgress, (unsigned completed), {
    Module['onTrialProgress']?.(completed);
});
#endif

namespace {

using namespace fork_race;
using cli::Options;
using cli::Parse;

constexpr std::array RELAYS{Relay::OFF, Relay::HEADERS, Relay::BLOCKS};
constexpr std::array POLICIES{Policy::HONEST, Policy::PERSIST};
const char* Name(Relay relay)
{
    switch (relay) {
    case Relay::OFF: return "off";
    case Relay::HEADERS: return "headers";
    case Relay::BLOCKS: return "blocks";
    }
    throw std::logic_error("Unknown relay mode");
}

const char* Name(Policy policy)
{
    return policy == Policy::HONEST ? "honest" : "persist";
}

const char* Name(PersistenceRule rule)
{
    switch (rule) {
    case PersistenceRule::STRICT: return "strict";
    case PersistenceRule::RESOLVE_TIE: return "resolve-tie";
    case PersistenceRule::UNLIMITED: return "unlimited";
    }
    throw std::logic_error("Unknown persistence rule");
}

const char* Name(TiePolicy policy)
{
    return policy == TiePolicy::FIRST_SEEN ? "first-seen" : "own-block-first";
}

void Usage(std::ostream& out)
{
    out << "Usage: fork-race [options]\n"
        << "Compare off/headers/blocks relay with honest/persistent mining at a supplied fork.\n\n"
        << "  --miners LIST          Positive hashrate percentages, sum 100 (30,35,35)\n"
        << "  --initial-deficit N    B starts equal to A (0) or one block behind (1)\n"
        << "  --public-child-ms N    Supply A2 after this equal-work prelude, before random discoveries\n"
        << "  --block-reward VALUE   Reward multiplier on B alone, positive up to 1000000 (1)\n"
        << "  --first-seen a|b       Block the target saw first in a supplied tie (b)\n"
        << "  --tie-policy NAME      Target follows first-seen (default) or own-block-first\n"
        << "  --submit-delay-ms N    Delay from worker discovery to node publication (0)\n"
        << "  --job-switch-ms N      Delay from issuing a mining job to workers switching (0)\n"
        << "  --cached-miners LIST   Other miners already holding validated B (1; or none)\n"
        << "  --relay-miners LIST    Miners sending/receiving public stale announcements (all; or none)\n"
        << "  --fetch-miners LIST    Participants requesting available stale bodies in blocks mode (all participants)\n"
        << "  --serve-miners LIST    Participants willing to serve stale bodies on hand (all participants)\n"
        << "  --private-miners LIST  Members of a private full-block relay group (none; or all)\n"
        << "  --private-propagation-ms N  Full-block delivery delay between private members (10)\n"
        << "  --network-model NAME   direct (baseline) or forwarding (neighbor announcements)\n"
        << "  --skip-equal-work-fetch N  Ordinary equal-work receipt on peer links: 0 fetch body, 1 keep header only\n"
        << "  --peer-links LIST      line, ring, complete, or undirected edges 0-1,1-2 (line)\n"
        << "  --stale-source-peers LIST  External stale source's neighbors (1; all or none)\n"
        << "  --horizon-seconds N    Stop discoveries after N seconds, then drain delivery (3600)\n"
        << "  --propagation-ms N     Normal block delivery delay (100)\n"
        << "  --stale-header-ms N    Stale announcement delay; per hop in forwarding (100)\n"
        << "  --fetch-ms N           Missing ancestor/body fetch delay (1000)\n"
        << "  --validation-ms N      Per-block validation delay after parent is ready (50)\n"
        << "  --persistence-rule NAME  strict (default), resolve-tie at expiry, or unlimited (no deadline)\n"
        << "  --persistence-ms N     Deadline after first displacement for timed rules (60000)\n"
        << "  --max-deficit N        Maximum work deficit for persistence (1)\n"
        << "  --runs N               Independent paired trials (10000; maximum 1000000)\n"
        << "  --seed N               Reproducible unsigned 64-bit seed (1)\n"
        << "  --trial-offset N       Skip N trials in the master seed stream (0; offset+runs <= 1000000)\n"
        << "  --trace-trials N       Include first N trials' traces in JSON (0; maximum 5)\n"
        << "  --trace-differences N  Trace first N nonzero extra-incentive trials (0; maximum 100)\n"
        << "  --json                 Write versioned results to stdout\n"
        << "  --help                 Show this help\n\n"
        << "Miner 0 owns B; miner 1 owns the initial A branch. Every new block is published.\n"
        << "Rewards are conditional common-chain rewards per trial, not long-run profit.\n"
        << "Times are bounded at one day. Read docs/model.md for assumptions and accounting.\n";
}

struct Moments {
    unsigned count{0};
    double mean{0}, m2{0};

    void Add(double value)
    {
        ++count;
        const double delta{value - mean};
        mean += delta / count;
        m2 += delta * (value - mean);
    }

    double SE() const
    {
        return count > 1 ? std::sqrt(std::max(0.0, m2) / (count - 1) / count) : 0;
    }

    void Fields(std::ostream& out, bool show_interval) const
    {
        out << "\"count\":" << count << ",\"mean\":";
        if (!count) {
            out << "null,\"se\":null,\"ci95\":null";
            return;
        }
        out << mean << ",\"se\":";
        if (count < 2) {
            out << "null,\"ci95\":null";
            return;
        }
        const double se{SE()};
        out << se << ",\"ci95\":";
        if (show_interval) out << '[' << mean - 1.96 * se << ',' << mean + 1.96 * se << ']';
        else out << "null";
    }

    void Json(std::ostream& out) const
    {
        out << '{';
        Fields(out, true);
        out << '}';
    }
};

struct PairedGap : Moments {
    unsigned positive{0}, negative{0};
    double positive_sum{0}, negative_sum{0};

    void Add(double gap)
    {
        Moments::Add(gap);
        if (gap > 0) {
            ++positive;
            positive_sum += gap;
        } else if (gap < 0) {
            ++negative;
            negative_sum += gap;
        }
    }

    unsigned Nonzero() const { return positive + negative; }

    // Rare changes can give a zero sample variance even with millions of trials.
    bool ShowInterval() const { return Nonzero() >= 30; }

    void Json(std::ostream& out) const
    {
        out << '{';
        Fields(out, ShowInterval());
        out << ",\"positive_trials\":" << positive << ",\"negative_trials\":" << negative
            << ",\"positive_sum\":" << positive_sum << ",\"negative_sum\":" << negative_sum << '}';
    }

    void Print(std::ostream& out) const
    {
        out << mean;
        if (ShowInterval()) {
            const double width{1.96 * SE()};
            out << " [" << mean - width << ", " << mean + width << ']';
        } else {
            out << " [fewer than 30 changes]";
        }
        out << " (" << positive << " positive, " << negative << " negative)";
    }
};

struct Rate {
    unsigned count{0}, successes{0};

    void Add(bool value) { ++count; successes += value; }

    void Json(std::ostream& out) const
    {
        const double n{static_cast<double>(count)}, p{successes / n};
        const double z2{1.96 * 1.96}, denominator{1 + z2 / n};
        const double center{(p + z2 / (2 * n)) / denominator};
        const double width{1.96 * std::sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / denominator};
        out << "{\"count\":" << count << ",\"successes\":" << successes << ",\"probability\":" << p
            << ",\"ci95\":[" << std::max(0.0, center - width) << ',' << std::min(1.0, center + width) << "]}";
    }
};

struct JointMoments {
    unsigned count{0};
    std::array<double, 12> mean{};
    std::array<std::array<double, 12>, 12> m2{};

    void Add(const std::array<double, 12>& values)
    {
        ++count;
        std::array<double, 12> delta{};
        for (size_t i{0}; i < mean.size(); ++i) {
            delta[i] = values[i] - mean[i];
            mean[i] += delta[i] / count;
        }
        const double factor{static_cast<double>(count - 1) / count};
        for (size_t i{0}; i < mean.size(); ++i) {
            for (size_t j{0}; j < mean.size(); ++j) m2[i][j] += delta[i] * delta[j] * factor;
        }
    }

    void ShareJson(std::ostream& out, const std::array<int, 6>& weights) const
    {
        out << "{\"count\":" << count << ",\"mean\":";
        double estimate{0};
        std::array<long double, 12> gradient{};
        for (size_t i{0}; i < weights.size(); ++i) {
            if (!weights[i]) continue;
            const double target{mean[2 * i]}, accepted{mean[2 * i + 1]};
            if (!count || accepted == 0) {
                out << "null,\"se\":null,\"ci95\":null}";
                return;
            }
            estimate += weights[i] * target / accepted;
            gradient[2 * i] = weights[i] / accepted;
            gradient[2 * i + 1] = -weights[i] * target / (accepted * accepted);
        }
        out << estimate << ",\"se\":";
        if (count < 2) {
            out << "null,\"ci95\":null}";
            return;
        }
        // Ratios share the same discoveries; their uncertainty needs cross-case covariance.
        long double variance{0}, correction{0}, magnitude{0};
        for (size_t i{0}; i < mean.size(); ++i) {
            for (size_t j{0}; j < mean.size(); ++j) {
                const long double term{gradient[i] * m2[i][j] * gradient[j]};
                const long double sum{variance + term};
                correction += std::abs(variance) >= std::abs(term) ? (variance - sum) + term : (term - sum) + variance;
                variance = sum;
                magnitude += std::abs(term);
            }
        }
        variance += correction;
        // Identical paired cases lie in the covariance nullspace; product roundoff is not uncertainty.
        if (std::abs(variance) <= 32 * std::numeric_limits<double>::epsilon() * magnitude) variance = 0;
        const double se{std::sqrt(static_cast<double>(std::max(0.0L, variance) / count / (count - 1)))};
        out << se << ",\"ci95\":[" << estimate - 1.96 * se << ',' << estimate + 1.96 * se << "]}";
    }

    void Json(std::ostream& out) const
    {
        out << "{\"count\":" << count << ",\"mean\":[";
        for (size_t i{0}; i < mean.size(); ++i) {
            if (i) out << ',';
            out << mean[i];
        }
        out << "],\"m2\":[";
        for (size_t i{0}; i < mean.size(); ++i) {
            if (i) out << ',';
            out << '[';
            for (size_t j{0}; j < mean.size(); ++j) {
                if (j) out << ',';
                out << m2[i][j];
            }
            out << ']';
        }
        out << "]}";
    }
};

bool OnB(const Result& result, unsigned tip)
{
    while (tip && tip != 2) tip = result.blocks.at(tip).parent;
    return tip == 2;
}

bool RescueUnresolved(const Result& result)
{
    return !result.rescued && std::any_of(result.miners.begin(), result.miners.end(), [&](const MinerState& miner) {
        return OnB(result, miner.active_tip);
    });
}

struct Summary {
    Moments target_value, accepted_value;
    Moments target_rewards, target_new_rewards, accepted_rewards, new_accepted_rewards, stale_blocks, settled_ms, convergence;
    Moments new_stale_blocks, unresolved_blocks, new_unresolved_blocks, network_settled_ms, event_queue_drained_ms;
    Rate rescued, rescue_unresolved, unresolved, displaced;
    Moments first_displacement, weighted_switch, lower_work_job, cached_hashrate;

    void Add(const Config& config, const Result& result)
    {
        const auto payoff{Value(config, result)};
        target_value.Add(payoff.target);
        accepted_value.Add(payoff.network);
        target_rewards.Add(result.rewards.at(0));
        target_new_rewards.Add(result.new_rewards.at(0));
        accepted_rewards.Add(std::accumulate(result.rewards.begin(), result.rewards.end(), 0U));
        new_accepted_rewards.Add(std::accumulate(result.new_rewards.begin(), result.new_rewards.end(), 0U));
        stale_blocks.Add(result.stale_blocks);
        new_stale_blocks.Add(result.new_stale_blocks);
        unresolved_blocks.Add(result.unresolved_blocks);
        new_unresolved_blocks.Add(result.new_unresolved_blocks);
        settled_ms.Add(result.settled_ms);
        network_settled_ms.Add(result.network_settled_ms);
        event_queue_drained_ms.Add(result.event_queue_drained_ms);
        if (result.convergence_ms) convergence.Add(*result.convergence_ms);
        displaced.Add(result.first_displacement_ms.has_value());
        if (result.first_displacement_ms) first_displacement.Add(*result.first_displacement_ms);
        if (result.weighted_switch_ms) weighted_switch.Add(*result.weighted_switch_ms);
        lower_work_job.Add(result.lower_work_job_ms);
        if (result.cached_hashrate_at_child_pct) cached_hashrate.Add(*result.cached_hashrate_at_child_pct);
        rescued.Add(result.rescued);
        rescue_unresolved.Add(RescueUnresolved(result));
        unresolved.Add(result.unresolved);
    }

    void Json(std::ostream& out, const JointMoments& joint, const JointMoments& new_joint, size_t index) const
    {
        out << "{\"target_rewards\":"; target_rewards.Json(out);
        out << ",\"target_new_rewards\":"; target_new_rewards.Json(out);
        out << ",\"target_value\":"; target_value.Json(out);
        out << ",\"accepted_value\":"; accepted_value.Json(out);
        out << ",\"accepted_rewards\":"; accepted_rewards.Json(out);
        out << ",\"new_accepted_rewards\":"; new_accepted_rewards.Json(out);
        out << ",\"stale_blocks\":"; stale_blocks.Json(out);
        out << ",\"new_stale_blocks\":"; new_stale_blocks.Json(out);
        out << ",\"unresolved_blocks\":"; unresolved_blocks.Json(out);
        out << ",\"new_unresolved_blocks\":"; new_unresolved_blocks.Json(out);
        out << ",\"settled_ms\":"; settled_ms.Json(out);
        out << ",\"network_settled_ms\":"; network_settled_ms.Json(out);
        out << ",\"event_queue_drained_ms\":"; event_queue_drained_ms.Json(out);
        out << ",\"convergence_ms_including_settlement\":"; convergence.Json(out);
        out << ",\"displaced\":"; displaced.Json(out);
        out << ",\"first_displacement_ms\":"; first_displacement.Json(out);
        out << ",\"weighted_switch_ms\":"; weighted_switch.Json(out);
        out << ",\"lower_work_job_ms\":"; lower_work_job.Json(out);
        out << ",\"cached_hashrate_at_child_pct\":"; cached_hashrate.Json(out);
        out << ",\"rescued\":"; rescued.Json(out);
        out << ",\"rescue_unresolved\":"; rescue_unresolved.Json(out);
        out << ",\"unresolved\":"; unresolved.Json(out);
        std::array<int, 6> weights{};
        weights[index] = 1;
        out << ",\"target_reward_share\":"; joint.ShareJson(out, weights);
        out << ",\"target_new_reward_share\":"; new_joint.ShareJson(out, weights);
        out << '}';
    }
};

struct Outcome {
    bool resolved{false};
    std::optional<Time> convergence;
    unsigned stale{0}, new_stale{0};
    std::optional<double> weighted_switch;
    bool displaced{false};
};

struct PairedOutcome {
    std::string name;
    size_t positive, negative;
    unsigned both_converged{0}, positive_only_converged{0}, negative_only_converged{0}, neither_converged{0};
    unsigned both_resolved{0}, positive_only_resolved{0}, negative_only_resolved{0}, neither_resolved{0};
    unsigned both_switched{0}, positive_only_switched{0}, negative_only_switched{0}, neither_switched{0};
    Moments weighted_switch;
    Moments convergence, stale, new_stale, stale_both_resolved, new_stale_both_resolved;

    void Add(const std::array<Outcome, 6>& outcomes)
    {
        const auto& p{outcomes[positive]};
        const auto& n{outcomes[negative]};
        if (p.weighted_switch && n.weighted_switch) {
            ++both_switched;
            weighted_switch.Add(*p.weighted_switch - *n.weighted_switch);
        } else if (p.weighted_switch) {
            ++positive_only_switched;
        } else if (n.weighted_switch) {
            ++negative_only_switched;
        } else {
            ++neither_switched;
        }
        if (p.convergence && n.convergence) {
            ++both_converged;
            convergence.Add(*p.convergence - *n.convergence);
        } else if (p.convergence) {
            ++positive_only_converged;
        } else if (n.convergence) {
            ++negative_only_converged;
        } else {
            ++neither_converged;
        }
        const double delta{static_cast<double>(p.stale) - n.stale};
        const double new_delta{static_cast<double>(p.new_stale) - n.new_stale};
        stale.Add(delta);
        new_stale.Add(new_delta);
        if (p.resolved && n.resolved) {
            ++both_resolved;
            stale_both_resolved.Add(delta);
            new_stale_both_resolved.Add(new_delta);
        } else if (p.resolved) {
            ++positive_only_resolved;
        } else if (n.resolved) {
            ++negative_only_resolved;
        } else {
            ++neither_resolved;
        }
    }

    void Json(std::ostream& out) const
    {
        out << "{\"name\":\"" << name << "\",\"both_converged\":" << both_converged
            << ",\"positive_only_converged\":" << positive_only_converged << ",\"negative_only_converged\":" << negative_only_converged
            << ",\"neither_converged\":" << neither_converged << ",\"both_resolved\":" << both_resolved
            << ",\"positive_only_resolved\":" << positive_only_resolved << ",\"negative_only_resolved\":" << negative_only_resolved
            << ",\"neither_resolved\":" << neither_resolved << ",\"convergence_difference_ms_both\":";
        convergence.Json(out);
        out << ",\"both_switched\":" << both_switched << ",\"positive_only_switched\":" << positive_only_switched
            << ",\"negative_only_switched\":" << negative_only_switched << ",\"neither_switched\":" << neither_switched
            << ",\"weighted_switch_difference_ms_both\":"; weighted_switch.Json(out);
        out << ",\"stale_blocks_difference\":"; stale.Json(out);
        out << ",\"new_stale_blocks_difference\":"; new_stale.Json(out);
        out << ",\"stale_blocks_difference_both_resolved\":"; stale_both_resolved.Json(out);
        out << ",\"new_stale_blocks_difference_both_resolved\":"; new_stale_both_resolved.Json(out);
        out << '}';
    }
};

struct Comparison {
    std::string name;
    std::array<int, 6> weights;
    PairedGap rewards, new_rewards, value, marginal;

    Comparison(std::string name_, std::array<int, 6> weights_)
        : name{std::move(name_)}, weights{weights_} {}

    void Add(const Config& config, const std::array<double, 12>& joint, const std::array<double, 6>& newly_mined)
    {
        double reward{0}, new_reward{0}, accepted{0};
        for (size_t i{0}; i < weights.size(); ++i) {
            reward += weights[i] * joint[2 * i];
            accepted += weights[i] * joint[2 * i + 1];
            new_reward += weights[i] * newly_mined[i];
        }
        // B is the only supplied block owned by the target. Take paired
        // differences in integer counts before applying a fractional reward.
        const auto payoff{Value(config, reward, accepted, reward - new_reward)};
        const double incentive{MarginalIncentive(config, payoff.target, payoff.network)};
        marginal.Add(incentive);
        value.Add(payoff.target);
        rewards.Add(reward);
        new_rewards.Add(new_reward);
    }
};

template <typename T>
void Array(std::ostream& out, const std::vector<T>& values)
{
    out << '[';
    for (size_t i{0}; i < values.size(); ++i) {
        if (i) out << ',';
        if constexpr (std::is_same_v<T, bool>) {
            out << (values[i] ? "true" : "false");
        } else {
            out << values[i];
        }
    }
    out << ']';
}

void ConfigJson(std::ostream& out, const Config& c)
{
    out << "{\"hashrates_pct\":"; Array(out, c.hashrates);
    out << ",\"initial_deficit\":" << c.initial_deficit << ",\"cached_miners\":"; Array(out, c.cached_miners);
    out << ",\"relay_miners\":"; Array(out, c.relay_miners);
    out << ",\"fetch_miners\":"; Array(out, c.fetch_miners.value_or(c.relay_miners));
    out << ",\"serve_miners\":"; Array(out, c.serve_miners.value_or(c.relay_miners));
    out << ",\"block_reward\":" << c.block_reward;
    out << ",\"tie_policy\":\"" << Name(c.tie_policy) << "\",\"first_seen\":\""
        << (c.first_seen == FirstSeen::B ? "b" : "a") << '"';
    out << ",\"submit_delay_ms\":" << c.submit_delay_ms;
    out << ",\"job_switch_ms\":" << c.job_switch_ms << ",\"public_child_ms\":";
    if (c.public_child_ms) out << *c.public_child_ms; else out << "null";
    out << ",\"skip_equal_work_fetch\":" << (c.skip_equal_work_fetch ? "true" : "false");
    out << ",\"private_miners\":"; Array(out, c.private_miners);
    out << ",\"private_propagation_ms\":" << c.private_propagation_ms;
    out << ",\"network_model\":\"" << (c.network_model == NetworkModel::DIRECT ? "direct" : "forwarding") << "\",\"peer_links\":[";
    const auto links{PeerLinks(c)};
    for (size_t i{0}; i < links.size(); ++i) {
        if (i) out << ',';
        out << '[' << links[i].first << ',' << links[i].second << ']';
    }
    out << "],\"stale_source_peers\":"; Array(out, c.stale_source_peers);
    out << ",\"horizon_ms\":" << c.horizon_ms << ",\"propagation_ms\":" << c.propagation_ms
        << ",\"stale_header_ms\":" << c.stale_header_ms << ",\"fetch_ms\":" << c.fetch_ms
        << ",\"validation_ms\":" << c.validation_ms << ",\"persistence_rule\":\"" << Name(c.persistence_rule)
        << "\",\"persistence_ms\":";
    if (c.persistence_rule == PersistenceRule::UNLIMITED) out << "null"; else out << c.persistence_ms;
    out << ",\"max_deficit\":" << c.max_deficit << ",\"block_interval_ms\":600000,\"target_miner\":0,\"stale_parent\":2"
        << ",\"initial_stale_source\":\"external_non_mining_relay_with_full_block\""
        << ",\"reward_per_block\":1,\"difficulty\":\"fixed\",\"publication\":\"immediate\"}";
}

void ResultJson(std::ostream& out, const Result& result, bool forwarding)
{
    out << "{\"common_tip\":" << result.common_tip << ",\"unresolved\":" << (result.unresolved ? "true" : "false")
        << ",\"rescued\":" << (result.rescued ? "true" : "false")
        << ",\"rescue_unresolved\":" << (RescueUnresolved(result) ? "true" : "false") << ",\"rewards\":";
    Array(out, result.rewards);
    out << ",\"new_rewards\":"; Array(out, result.new_rewards);
    out << ",\"stale_blocks\":" << result.stale_blocks << ",\"settled_ms\":" << result.settled_ms
        << ",\"new_stale_blocks\":" << result.new_stale_blocks << ",\"unresolved_blocks\":" << result.unresolved_blocks
        << ",\"new_unresolved_blocks\":" << result.new_unresolved_blocks
        << ",\"network_settled_ms\":" << result.network_settled_ms
        << ",\"event_queue_drained_ms\":" << result.event_queue_drained_ms
        << ",\"convergence_ms_including_settlement\":";
    if (result.convergence_ms) out << *result.convergence_ms; else out << "null";
    out << ",\"first_displacement_ms\":";
    if (result.first_displacement_ms) out << *result.first_displacement_ms; else out << "null";
    out << ",\"weighted_switch_ms\":";
    if (result.weighted_switch_ms) out << *result.weighted_switch_ms; else out << "null";
    out << ",\"lower_work_job_ms\":" << result.lower_work_job_ms;
    out << ",\"cached_hashrate_at_child_pct\":";
    if (result.cached_hashrate_at_child_pct) out << *result.cached_hashrate_at_child_pct; else out << "null";
    out << ",\"blocks\":[";
    for (size_t i{0}; i < result.blocks.size(); ++i) {
        if (i) out << ',';
        const auto& b{result.blocks[i]};
        out << "{\"id\":" << b.id << ",\"parent\":" << b.parent << ",\"miner\":" << b.miner
            << ",\"height\":" << b.height << ",\"found_ms\":" << b.found_ms << '}';
    }
    out << "],\"miners\":[";
    for (size_t i{0}; i < result.miners.size(); ++i) {
        if (i) out << ',';
        const auto& m{result.miners[i]};
        out << "{\"id\":" << i << ",\"active_tip\":" << m.active_tip << ",\"mining_tip\":" << m.mining_tip << ",\"headers\":";
        Array(out, m.headers);
        out << ",\"bodies\":"; Array(out, m.bodies);
        out << ",\"validated\":"; Array(out, m.validated);
        out << '}';
    }
    out << "],\"events\":[";
    for (size_t i{0}; i < result.events.size(); ++i) {
        if (i) out << ',';
        const auto& e{result.events[i]};
        out << "{\"time_ms\":" << e.time_ms << ",\"kind\":\"" << e.kind << "\",\"miner\":" << e.miner
            << ",\"block\":" << e.block << ",\"active_tip\":" << e.active_tip << ",\"mining_tip\":" << e.mining_tip;
        if (e.peer_miner >= 0 || (forwarding && (e.kind == "fetch" || e.kind == "fetch_arrival" ||
            e.kind == "fetch_unavailable" || e.kind == "stale_arrival"))) out << ",\"peer_miner\":" << e.peer_miner;
        if (e.kind == "stale_send" || e.kind == "stale_arrival") out << ",\"have_block\":" << (e.have_block ? "true" : "false");
        out << '}';
    }
    out << "]}";
}

void Experiment(const Options& options)
{
    struct DisplacementGroup {
        const char* name;
        unsigned trials{0};
        int64_t reward_sum{0}, new_reward_sum{0};
    };
    // Index bits encode displacement under headers (1) and blocks (2).
    std::array<DisplacementGroup, 4> groups{{{"neither"}, {"headers_only"}, {"blocks_only"}, {"both"}}};
    std::array<Summary, 6> summaries;
    JointMoments reward_joint, new_reward_joint;
    std::vector<Comparison> comparisons{
        {"persist_minus_honest_off", {-1, 1, 0, 0, 0, 0}},
        {"persist_minus_honest_headers", {0, 0, -1, 1, 0, 0}},
        {"persist_minus_honest_blocks", {0, 0, 0, 0, -1, 1}},
        {"headers_minus_off_honest", {-1, 0, 1, 0, 0, 0}},
        {"headers_minus_off_persist", {0, -1, 0, 1, 0, 0}},
        {"blocks_minus_headers_honest", {0, 0, -1, 0, 1, 0}},
        {"blocks_minus_headers_persist", {0, 0, 0, -1, 0, 1}},
        {"blocks_minus_off_honest", {-1, 0, 0, 0, 1, 0}},
        {"blocks_minus_off_persist", {0, -1, 0, 0, 0, 1}},
        {"added_persistence_incentive_blocks_vs_headers", {0, 0, 1, -1, -1, 1}},
        {"added_persistence_incentive_blocks_vs_off", {1, -1, 0, 0, -1, 1}},
    };
    std::vector<PairedOutcome> paired_outcomes;
    for (const auto& comparison : comparisons) {
        if (std::count_if(comparison.weights.begin(), comparison.weights.end(), [](int weight) { return weight != 0; }) != 2) continue;
        const size_t positive{static_cast<size_t>(std::find(comparison.weights.begin(), comparison.weights.end(), 1) - comparison.weights.begin())};
        const size_t negative{static_cast<size_t>(std::find(comparison.weights.begin(), comparison.weights.end(), -1) - comparison.weights.begin())};
        paired_outcomes.push_back({comparison.name, positive, negative});
    }
    RNG seeds(options.seed);
    for (unsigned trial{0}; trial < options.trial_offset; ++trial) seeds.rand64();
    std::ostringstream traces;
    traces << std::setprecision(17) << '[';
    unsigned matched_traces{0}, captured_traces{0};
    for (unsigned trial{0}; trial < options.runs; ++trial) {
#ifdef __EMSCRIPTEN__
        if (trial != 0 && trial % 128 == 0) ReportProgress(trial);
#endif
        const uint64_t seed{seeds.rand64()};
        const auto discoveries{GenerateDiscoveries(options.config, seed)};
        std::array<double, 6> rewards{}, new_rewards{};
        std::array<double, 12> joint_values{}, new_joint_values{};
        std::array<Outcome, 6> outcomes;
        size_t index{0};
        for (const auto relay : RELAYS) {
            for (const auto policy : POLICIES) {
                const auto result{Run(options.config, relay, policy, discoveries, false)};
                summaries[index].Add(options.config, result);
                rewards[index] = result.rewards.at(0);
                new_rewards[index] = result.new_rewards.at(0);
                joint_values[2 * index] = rewards[index];
                joint_values[2 * index + 1] = std::accumulate(result.rewards.begin(), result.rewards.end(), 0U);
                new_joint_values[2 * index] = new_rewards[index];
                new_joint_values[2 * index + 1] = std::accumulate(result.new_rewards.begin(), result.new_rewards.end(), 0U);
                outcomes[index] = {!result.unresolved, result.convergence_ms, result.stale_blocks, result.new_stale_blocks,
                                   result.weighted_switch_ms, result.first_displacement_ms.has_value()};
                ++index;
            }
        }
        for (auto& comparison : comparisons) comparison.Add(options.config, joint_values, new_rewards);
        reward_joint.Add(joint_values);
        new_reward_joint.Add(new_joint_values);
        for (auto& outcome : paired_outcomes) outcome.Add(outcomes);
        const double reward_difference{rewards[5] - rewards[4] - rewards[3] + rewards[2]};
        const double new_reward_difference{new_rewards[5] - new_rewards[4] - new_rewards[3] + new_rewards[2]};
        assert(outcomes[2].displaced == outcomes[3].displaced && outcomes[4].displaced == outcomes[5].displaced);
        auto& group{groups[outcomes[2].displaced + 2 * outcomes[4].displaced]};
        ++group.trials;
        group.reward_sum += static_cast<int64_t>(reward_difference);
        group.new_reward_sum += static_cast<int64_t>(new_reward_difference);
        const bool matches{reward_difference != 0 || new_reward_difference != 0};
        matched_traces += matches;
        if (trial < options.trace_trials || (options.trace_differences && matches && captured_traces < options.trace_differences)) {
            if (captured_traces++) traces << ',';
            traces << "{\"trial_index\":" << options.trial_offset + trial << ",\"master_seed\":\"" << options.seed
                << "\",\"seed\":\"" << seed << "\",\"target_reward_difference\":" << reward_difference
                << ",\"target_new_reward_difference\":" << new_reward_difference << ",\"discoveries\":[";
            for (size_t i{0}; i < discoveries.size(); ++i) {
                if (i) traces << ',';
                traces << "{\"time_ms\":" << discoveries[i].time_ms << ",\"miner\":" << discoveries[i].miner << '}';
            }
            traces << "],\"cases\":[";
            index = 0;
            for (const auto relay : RELAYS) {
                for (const auto policy : POLICIES) {
                    const auto result{Run(options.config, relay, policy, discoveries, true)};
                    if (index) traces << ',';
                    traces << "{\"relay\":\"" << Name(relay) << "\",\"policy\":\"" << Name(policy) << "\",\"result\":";
                    ResultJson(traces, result, options.config.network_model == NetworkModel::FORWARDING);
                    traces << '}';
                    ++index;
                }
            }
            traces << "]}";
        }
    }
    traces << ']';

    if (options.json) {
        std::cout << std::setprecision(17)
            << "{\"schema_version\":2,\"model\":\"conditional-fork-race\",\"model_version\":7,\"seed\":\"" << options.seed
            << "\",\"trials\":" << options.runs << ",\"trial_offset\":" << options.trial_offset << ",\"config\":";
        ConfigJson(std::cout, options.config);
        std::cout << ",\"accounting\":\"common_prefix_after_discovery_horizon_and_network_settlement\""
            << ",\"mean_interval_method\":\"normal_approximation_1.96_standard_errors\""
            << ",\"share_interval_method\":\"ratio_of_sums_delta_method_with_paired_cross_case_covariance\""
            << ",\"settled_ms_alias\":\"event_queue_drained_ms_including_policy_timeouts\""
            << ",\"probability_interval_method\":\"wilson_95_percent\",\"cases\":[";
        size_t index{0};
        for (const auto relay : RELAYS) {
            for (const auto policy : POLICIES) {
                if (index) std::cout << ',';
                std::cout << "{\"relay\":\"" << Name(relay) << "\",\"policy\":\"" << Name(policy) << "\",\"metrics\":";
                summaries[index].Json(std::cout, reward_joint, new_reward_joint, index);
                ++index;
                std::cout << '}';
            }
        }
        std::cout << "],\"comparisons\":[";
        for (size_t i{0}; i < comparisons.size(); ++i) {
            if (i) std::cout << ',';
            const auto& comparison{comparisons[i]};
            std::cout << "{\"name\":\"" << comparison.name << "\",\"nonzero_reward_trials\":" << comparison.rewards.Nonzero()
                << ",\"nonzero_new_reward_trials\":" << comparison.new_rewards.Nonzero() << ",\"target_reward_difference\":";
            comparison.rewards.Json(std::cout);
            std::cout << ",\"target_new_reward_difference\":"; comparison.new_rewards.Json(std::cout);
            std::cout << ",\"nonzero_value_trials\":" << comparison.value.Nonzero();
            std::cout << ",\"target_value_difference\":"; comparison.value.Json(std::cout);
            std::cout << ",\"nonzero_marginal_trials\":" << comparison.marginal.Nonzero();
            std::cout << ",\"marginal_share_incentive\":"; comparison.marginal.Json(std::cout);
            std::cout << ",\"target_reward_share_difference\":"; reward_joint.ShareJson(std::cout, comparison.weights);
            std::cout << ",\"target_new_reward_share_difference\":"; new_reward_joint.ShareJson(std::cout, comparison.weights);
            std::cout << '}';
        }
        std::cout << "],\"reward_joint_moments\":"; reward_joint.Json(std::cout);
        std::cout << ",\"new_reward_joint_moments\":"; new_reward_joint.Json(std::cout);
        std::cout << ",\"paired_outcomes\":[";
        for (size_t i{0}; i < paired_outcomes.size(); ++i) {
            if (i) std::cout << ',';
            paired_outcomes[i].Json(std::cout);
        }
        std::cout << "],\"displacement_groups\":[";
        for (const auto& group : groups) {
            if (&group != &groups.front()) std::cout << ',';
            std::cout << "{\"name\":\"" << group.name << "\",\"trials\":" << group.trials
                << ",\"target_reward_difference_sum\":" << group.reward_sum
                << ",\"target_new_reward_difference_sum\":" << group.new_reward_sum << '}';
        }
        std::cout << "],\"traces\":" << traces.str();
        if (options.trace_differences) {
            std::cout << ",\"trace_selection\":{\"comparison\":\"added_persistence_incentive_blocks_vs_headers\""
                << ",\"metric\":\"total_or_new_reward_nonzero\",\"limit\":" << options.trace_differences
                << ",\"matched\":" << matched_traces << ",\"captured\":" << captured_traces
                << ",\"truncated\":" << (matched_traces > captured_traces ? "true" : "false") << '}';
        }
        std::cout << "}\n";
        return;
    }

    std::cout << "Conditional fork race: " << options.runs << " paired trials, seed " << options.seed
        << ", trial offset " << options.trial_offset << ", discovery horizon " << options.config.horizon_ms / 1000 << " seconds\n"
        << "Target owns B; initial deficit " << options.config.initial_deficit << ". B reward "
        << options.config.block_reward << "x, fixed difficulty.\n"
        << "Target tie policy: " << Name(options.config.tie_policy);
    if (!options.config.initial_deficit) std::cout << ", first seen " << (options.config.first_seen == FirstSeen::B ? "B" : "A");
    std::cout << "\nPersistence: " << Name(options.config.persistence_rule);
    if (options.config.persistence_rule != PersistenceRule::UNLIMITED) std::cout << " (" << options.config.persistence_ms << " ms)";
    std::cout << ", maximum deficit " << options.config.max_deficit
        << (options.config.max_deficit == 1 ? " block.\n" : " blocks.\n")
        << "Rewards below include the initial B if rescued; new rewards exclude initial blocks.\n\n"
        << std::left << std::setw(10) << "Relay" << std::setw(10) << "Policy" << std::right
        << std::setw(12) << "B rescued %" << std::setw(14) << "B undecided %"
        << std::setw(13) << "Blocks/run" << std::setw(13) << "New/run" << std::setw(15) << "Block share %" << std::setw(15) << "Value/run" << '\n';
    size_t index{0};
    for (const auto relay : RELAYS) {
        for (const auto policy : POLICIES) {
            const auto& s{summaries[index++]};
            std::cout << std::left << std::setw(10) << Name(relay) << std::setw(10) << Name(policy)
                << std::right << std::fixed << std::setprecision(5)
                << std::setw(12) << 100.0 * s.rescued.successes / options.runs
                << std::setw(14) << 100.0 * s.rescue_unresolved.successes / options.runs
                << std::setw(13) << s.target_rewards.mean << std::setw(13) << s.target_new_rewards.mean;
            if (s.accepted_rewards.mean > 0) std::cout << std::setw(15) << 100.0 * s.target_rewards.mean / s.accepted_rewards.mean;
            else std::cout << std::setw(15) << "unavailable";
            std::cout << std::setw(15) << s.target_value.mean << '\n';
        }
    }
    std::cout << std::defaultfloat << std::setprecision(8)
              << "\nPaired reward units per trial (approximate 95% intervals)\n"
              << "Marginal share incentive = target value change minus target hash fraction times network value change.\n";
    for (const auto& comparison : comparisons) {
        std::cout << "  " << comparison.name << ": ";
        comparison.value.Print(std::cout);
        std::cout << ", marginal share incentive ";
        comparison.marginal.Print(std::cout);
        std::cout << '\n';
    }
    std::cout << "\nUnresolved branches contribute only their shared prefix. Zero observed differences do not rule out rare effects.\n"
        << "These supplied-fork results do not measure opportunity frequency or long-run profitability.\n"
        << "Use --json for full metrics, uncertainty, configuration, and optional traces.\n";
}

}

int main(int argc, char** argv)
{
    try {
        if (argc == 2 && std::string_view{argv[1]} == "--help") {
            Usage(std::cout);
            return 0;
        }
        Experiment(Parse(argc, argv));
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "fork-race: " << error.what() << "\nUse --help for options.\n";
        return 1;
    }
}
