#pragma once

#include <algorithm>
#include <bit>
#include <cassert>
#include <cmath>
#include <cstdint>
#include <limits>
#include <numeric>
#include <optional>
#include <queue>
#include <span>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "../xoroshiro128++.h"

namespace fork_race {

using Time = int64_t;

enum class Relay { OFF, HEADERS, BLOCKS };
enum class Policy { HONEST, PERSIST };
enum class TiePolicy { FIRST_SEEN, OWN_BLOCK_FIRST };
enum class FirstSeen { A, B };
enum class PersistenceRule { STRICT, RESOLVE_TIE, UNLIMITED };
enum class NetworkModel { DIRECT, FORWARDING };

struct Config {
    std::vector<double> hashrates{30, 35, 35};
    int initial_deficit{0};
    TiePolicy tie_policy{TiePolicy::FIRST_SEEN};
    FirstSeen first_seen{FirstSeen::B};
    std::vector<unsigned> cached_miners{1};
    std::vector<unsigned> relay_miners{0, 1, 2};
    std::optional<std::vector<unsigned>> fetch_miners;
    std::optional<std::vector<unsigned>> serve_miners;
    std::vector<unsigned> private_miners;
    NetworkModel network_model{NetworkModel::DIRECT};
    bool skip_equal_work_fetch{false};
    std::vector<std::pair<unsigned, unsigned>> peer_links;
    std::vector<unsigned> stale_source_peers{1};
    Time private_propagation_ms{10};
    Time horizon_ms{3'600'000};
    Time propagation_ms{100};
    Time stale_header_ms{100};
    Time fetch_ms{1000};
    Time validation_ms{50};
    PersistenceRule persistence_rule{PersistenceRule::STRICT};
    Time persistence_ms{60'000};
    int max_deficit{1};
    std::optional<Time> public_child_ms;
    Time job_switch_ms{0};
    Time submit_delay_ms{0};
    double block_reward{1};
};

inline std::vector<std::pair<unsigned, unsigned>> PeerLinks(const Config& config)
{
    auto links{config.peer_links};
    if (links.empty()) {
        for (unsigned miner{1}; miner < config.hashrates.size(); ++miner) links.emplace_back(miner - 1, miner);
    }
    for (auto& [left, right] : links) if (left > right) std::swap(left, right);
    std::sort(links.begin(), links.end());
    return links;
}

struct Discovery {
    Time time_ms;
    unsigned miner;
};

struct Block {
    unsigned id;
    unsigned parent;
    int miner;
    unsigned height;
    Time found_ms;
};

struct MinerState {
    unsigned active_tip{0};
    unsigned mining_tip{0};
    std::vector<bool> headers;
    std::vector<bool> bodies;
    std::vector<bool> validated;
};

struct TraceEvent {
    Time time_ms;
    std::string kind;
    int miner;
    unsigned block;
    unsigned active_tip;
    unsigned mining_tip;
    int peer_miner{-1};
    bool have_block{false};
};

struct Result {
    std::vector<Block> blocks;
    std::vector<MinerState> miners;
    unsigned common_tip{0};
    bool unresolved{false};
    bool rescued{false};
    std::vector<unsigned> rewards;
    std::vector<unsigned> new_rewards;
    unsigned stale_blocks{0};
    unsigned new_stale_blocks{0};
    unsigned unresolved_blocks{0};
    unsigned new_unresolved_blocks{0};
    Time settled_ms{0};
    Time network_settled_ms{0};
    Time event_queue_drained_ms{0};
    std::optional<Time> convergence_ms;
    std::optional<Time> first_displacement_ms;
    std::optional<double> weighted_switch_ms;
    std::optional<double> cached_hashrate_at_child_pct;
    Time lower_work_job_ms{0};
    std::vector<TraceEvent> events;
};

struct Payoff {
    double target;
    double network;
};

inline Payoff Value(const Config& config, double target, double network, double rescued)
{
    const double value{target - rescued + config.block_reward * rescued};
    return {value, network - target + value};
}

inline Payoff Value(const Config& config, const Result& result)
{
    return Value(config, result.rewards.at(0), std::accumulate(result.rewards.begin(), result.rewards.end(), 0U), result.rescued);
}

inline double MarginalIncentive(const Config& config, double target_difference, double network_difference)
{
    return target_difference - (config.hashrates[0] / 100) * network_difference;
}

inline void ValidateConfig(const Config& config)
{
    if (config.hashrates.size() < 2 || config.hashrates.size() > 64) {
        throw std::invalid_argument("Use between 2 and 64 miners.");
    }
    for (const double hashrate : config.hashrates) {
        if (!std::isfinite(hashrate) || hashrate <= 0 || hashrate > 100) {
            throw std::invalid_argument("Miner shares must be finite and greater than zero.");
        }
    }
    const double sum{std::accumulate(config.hashrates.begin(), config.hashrates.end(), 0.0)};
    if (std::abs(sum - 100.0) > 1e-8) {
        throw std::invalid_argument("Miner shares must sum to 100.");
    }
    if (config.initial_deficit < 0 || config.initial_deficit > 1) {
        throw std::invalid_argument("Initial deficit must be 0 or 1.");
    }
    if (config.public_child_ms && (*config.public_child_ms < 0 || *config.public_child_ms >= config.horizon_ms || config.initial_deficit != 0)) {
        throw std::invalid_argument("A scheduled public child requires an equal-work start and a time inside the discovery horizon.");
    }
    if (config.horizon_ms <= 0 || config.horizon_ms > 86'400'000 ||
        config.propagation_ms < 0 || config.stale_header_ms < 0 ||
        config.submit_delay_ms < 0 || config.submit_delay_ms > 86'400'000 ||
        config.fetch_ms < 0 || config.validation_ms < 0 || config.persistence_ms < 0 ||
        config.private_propagation_ms < 0 || config.private_propagation_ms > 86'400'000 ||
        config.propagation_ms > 86'400'000 || config.stale_header_ms > 86'400'000 ||
        config.fetch_ms > 86'400'000 || config.validation_ms > 86'400'000 ||
        config.persistence_ms > 86'400'000 || config.job_switch_ms < 0 || config.job_switch_ms > 86'400'000) {
        throw std::invalid_argument("Horizon must be positive; times must be between 0 and 86400000 ms.");
    }
    if (!std::isfinite(config.block_reward) || config.block_reward <= 0 || config.block_reward > 1'000'000) {
        throw std::invalid_argument("B reward must be positive and at most 1000000.");
    }
    if (config.max_deficit < 0 || config.max_deficit > 100) {
        throw std::invalid_argument("Maximum persistence deficit must be between 0 and 100.");
    }
    if (config.private_miners.size() == 1) {
        throw std::invalid_argument("Private relay requires at least two members, or an empty list to disable it.");
    }
    for (const auto* ids : {&config.cached_miners, &config.relay_miners, &config.private_miners, &config.stale_source_peers,
                            config.fetch_miners ? &*config.fetch_miners : nullptr, config.serve_miners ? &*config.serve_miners : nullptr}) {
        if (!ids) continue;
        std::vector<bool> seen(config.hashrates.size(), false);
        for (const unsigned id : *ids) {
            if (id >= config.hashrates.size() || seen[id]) {
                throw std::invalid_argument("Miner lists must contain distinct existing miner IDs.");
            }
            seen[id] = true;
        }
    }
    const auto links{PeerLinks(config)};
    std::vector<bool> reached(config.hashrates.size(), false);
    reached[0] = true;
    for (size_t i{0}; i < links.size(); ++i) {
        const auto [left, right]{links[i]};
        if (left >= config.hashrates.size() || right >= config.hashrates.size() || left == right ||
            (i && links[i - 1] == links[i])) throw std::invalid_argument("Peer links must connect distinct existing miners without duplicates.");
    }
    for (size_t pass{0}; pass < config.hashrates.size(); ++pass) {
        for (const auto [left, right] : links) if (reached[left] || reached[right]) reached[left] = reached[right] = true;
    }
    if (std::find(reached.begin(), reached.end(), false) != reached.end()) throw std::invalid_argument("Peer graph must be connected.");
}

inline std::vector<Discovery> GenerateDiscoveries(const Config& config, uint64_t seed)
{
    ValidateConfig(config);
    RNG intervals(seed);
    RNG finders(seed ^ 0x9e3779b97f4a7c15ULL);
    std::vector<Discovery> discoveries;
    Time time{config.public_child_ms.value_or(0)};
    while (true) {
        const double interval{intervals.exporand(600'000.0)};
        if (interval > static_cast<double>(config.horizon_ms - time)) break;
        time += std::max<Time>(1, static_cast<Time>(std::llround(interval)));
        if (time >= config.horizon_ms) break;
        const double sample{static_cast<double>(finders.rand64() >> 11) * 0x1.0p-53 * 100.0};
        double cumulative{0};
        unsigned finder{static_cast<unsigned>(config.hashrates.size() - 1)};
        for (unsigned miner{0}; miner < config.hashrates.size(); ++miner) {
            cumulative += config.hashrates[miner];
            if (sample < cumulative) {
                finder = miner;
                break;
            }
        }
        discoveries.push_back({time, finder});
    }
    return discoveries;
}

namespace detail {

enum class EventKind { STALE_HEADER, NORMAL_BLOCK, FETCH_BODY, PRIVATE_BLOCK, PEER_ANNOUNCEMENT, STALE_ANNOUNCEMENT, VALIDATE, SUBMIT, TIMEOUT, JOB_ARRIVAL, PUBLIC_CHILD, MINE };

struct Event {
    Time time;
    EventKind kind;
    unsigned miner;
    unsigned block;
    uint64_t sequence;
    int source_miner{-1};
    bool have_block{false};
};

struct LaterEvent {
    bool operator()(const Event& left, const Event& right) const
    {
        if (left.time != right.time) return left.time > right.time;
        if (left.kind != right.kind) return left.kind > right.kind;
        return left.sequence > right.sequence;
    }
};

class Experiment {
    const Config& m_config;
    Relay m_relay;
    Policy m_policy;
    bool m_capture;
    Result m_result;
    std::priority_queue<Event, std::vector<Event>, LaterEvent> m_queue;
    std::vector<std::vector<bool>> m_requested;
    std::vector<std::vector<bool>> m_validating;
    std::vector<std::vector<unsigned>> m_pending_validation;
    std::vector<bool> m_descends_b;
    std::vector<std::vector<unsigned>> m_neighbors;
    std::vector<std::vector<uint64_t>> m_peer_sent, m_peer_received, m_stale_sent, m_stale_received;
    std::vector<std::vector<bool>> m_stale_known;
    uint64_t m_sequence{0};
    Time m_now{0};
    Time m_last_network_event{0};
    Time m_child_publication_ms{0};
    unsigned m_initial_blocks{0};
    unsigned m_best_b{2};
    std::optional<Time> m_deadline;
    bool m_persistence_ended{false};
    std::optional<Time> m_converged_since;
    std::vector<unsigned> m_issued_jobs;
    std::vector<bool> m_switched;
    unsigned m_switch_count{0};
    double m_weighted_switch_ms{0};

    bool Forwarding() const { return m_config.network_model == NetworkModel::FORWARDING; }

    bool RelayParticipant(unsigned miner) const
    {
        return m_relay != Relay::OFF && std::find(m_config.relay_miners.begin(), m_config.relay_miners.end(), miner) != m_config.relay_miners.end();
    }

    static bool Selected(const std::optional<std::vector<unsigned>>& miners, unsigned miner)
    {
        return !miners || std::find(miners->begin(), miners->end(), miner) != miners->end();
    }

    bool FetchesStale(unsigned miner) const
    {
        return m_relay == Relay::BLOCKS && Selected(m_config.fetch_miners, miner);
    }

    bool SourceBody(int source, unsigned block) const
    {
        return source < 0 ? block == 0 || block == 2 : m_result.miners[source].bodies[block];
    }

    bool SourceBranch(int source, unsigned block) const
    {
        for (; block; block = m_result.blocks[block].parent) if (!SourceBody(source, block)) return false;
        return true;
    }

    bool Descends(unsigned block, unsigned ancestor) const
    {
        // Convergence checks visit the initial fork after every event, even on long chains.
        if (ancestor == 2) return m_descends_b[block];
        while (m_result.blocks[block].height > m_result.blocks[ancestor].height) {
            block = m_result.blocks[block].parent;
        }
        return block == ancestor;
    }

    void Schedule(Time time, EventKind kind, unsigned miner, unsigned block, int source_miner = -1, bool have_block = false)
    {
        m_queue.push({time, kind, miner, block, m_sequence++, source_miner, have_block});
    }

    void Record(const std::string& kind, unsigned miner, unsigned block, int peer_miner = -1, bool have_block = false)
    {
        if (!m_capture) return;
        const auto& state{m_result.miners[miner]};
        m_result.events.push_back({m_now, kind, static_cast<int>(miner), block,
                                   state.active_tip, state.mining_tip, peer_miner, have_block});
    }

    void SendPrivate(unsigned miner, unsigned block)
    {
        if (std::find(m_config.private_miners.begin(), m_config.private_miners.end(), miner) == m_config.private_miners.end()) return;
        for (const unsigned recipient : m_config.private_miners) {
            if (recipient == miner) continue;
            Record("private_send", miner, block, static_cast<int>(recipient));
            Schedule(m_now + m_config.private_propagation_ms, EventKind::PRIVATE_BLOCK,
                     recipient, block, static_cast<int>(miner));
        }
    }

    void SendPeer(unsigned miner, unsigned block)
    {
        if (!Forwarding()) return;
        assert(SourceBranch(miner, block));
        for (const unsigned recipient : m_neighbors[miner]) {
            const uint64_t bit{uint64_t{1} << recipient};
            if ((m_peer_sent[miner][block] | m_peer_received[miner][block]) & bit) continue;
            m_peer_sent[miner][block] |= bit;
            Record("peer_send", miner, block, recipient);
            Schedule(m_now + m_config.propagation_ms, EventKind::PEER_ANNOUNCEMENT, recipient, block, miner);
        }
    }

    void SendStale(unsigned miner, unsigned block)
    {
        if (!Forwarding() || !RelayParticipant(miner) || !m_result.miners[miner].headers[block]) return;
        const auto& state{m_result.miners[miner]};
        if (Descends(state.active_tip, block)) return;
        if (!m_stale_known[miner][block] && m_result.blocks[block].height > m_result.blocks[state.active_tip].height) return;
        m_stale_known[miner][block] = true;
        const bool serves{Selected(m_config.serve_miners, miner)};
        const bool have_block{serves && state.bodies[block]};
        const bool waiting_for_branch{serves && FetchesStale(miner) && !SourceBranch(miner, block)};
        for (const unsigned recipient : m_neighbors[miner]) {
            const uint64_t bit{uint64_t{1} << recipient};
            if (!RelayParticipant(recipient) || ((m_stale_sent[miner][block] | m_stale_received[miner][block] | m_peer_received[miner][block]) & bit)) continue;
            if (waiting_for_branch && FetchesStale(recipient)) continue;
            m_stale_sent[miner][block] |= bit;
            Record("stale_send", miner, block, recipient, have_block);
            Schedule(m_now + m_config.stale_header_ms, EventKind::STALE_ANNOUNCEMENT, recipient, block, miner, have_block);
        }
    }

    void RetryStale(unsigned miner)
    {
        if (!Forwarding() || !RelayParticipant(miner)) return;
        for (unsigned block{1}; block < m_result.blocks.size(); ++block) {
            if (m_stale_known[miner][block]) SendStale(miner, block);
        }
    }

    void TrackConvergence()
    {
        const bool branch_b{Descends(m_result.miners.front().mining_tip, 2)};
        const bool converged{std::all_of(m_result.miners.begin(), m_result.miners.end(), [&](const auto& state) {
            return Descends(state.mining_tip, 2) == branch_b;
        })};
        if (!converged) {
            m_converged_since.reset();
        } else if (!m_converged_since) {
            m_converged_since = m_now;
        }
    }

    void TrackSwitch(unsigned miner)
    {
        // Block 3 is the first height-two child, including A2 when it is supplied.
        if (m_result.blocks.size() <= 3 || m_switched[miner] || !Descends(m_result.miners[miner].mining_tip, 3)) return;
        m_switched[miner] = true;
        m_weighted_switch_ms += (m_now - m_child_publication_ms) * (m_config.hashrates[miner] / 100.0);
        if (++m_switch_count == m_result.miners.size()) m_result.weighted_switch_ms = m_weighted_switch_ms;
    }

    void RecordCacheAtChild()
    {
        double hashpower{0};
        for (unsigned miner{0}; miner < m_result.miners.size(); ++miner) {
            if (m_result.miners[miner].bodies[2]) hashpower += m_config.hashrates[miner];
        }
        m_result.cached_hashrate_at_child_pct = hashpower;
    }

    void AccumulateLowerWorkTime(Time until)
    {
        const Time end{std::min(until, m_config.horizon_ms)};
        if (end <= m_now) return;
        const auto& target{m_result.miners[0]};
        if (m_result.blocks[target.mining_tip].height < m_result.blocks[target.active_tip].height) {
            m_result.lower_work_job_ms += end - m_now;
        }
    }

    void ApplyJob(unsigned miner, unsigned block)
    {
        m_result.miners[miner].mining_tip = block;
        Record("mining_tip", miner, block);
        TrackSwitch(miner);
    }

    void UpdateMining(unsigned miner)
    {
        auto& state{m_result.miners[miner]};
        unsigned selected{state.active_tip};
        const int deficit{static_cast<int>(m_result.blocks[state.active_tip].height) -
                          static_cast<int>(m_result.blocks[m_best_b].height)};
        if (miner == 0 && !m_result.first_displacement_ms && deficit > 0 && !Descends(state.active_tip, 2)) {
            m_result.first_displacement_ms = m_now;
            Record("first_displacement", 0, state.active_tip);
            if (m_policy == Policy::PERSIST) {
                if (m_config.persistence_rule != PersistenceRule::UNLIMITED) {
                    m_deadline = m_now + m_config.persistence_ms;
                    Schedule(*m_deadline, EventKind::TIMEOUT, 0, m_best_b);
                }
                Record("persistence_started", 0, m_best_b);
            }
        }
        if (miner == 0 && m_policy == Policy::PERSIST && m_result.first_displacement_ms && !m_persistence_ended) {
            // A zero deficit can also mean that B already became the active branch.
            const bool finish_tie{m_config.persistence_rule == PersistenceRule::RESOLVE_TIE &&
                                  deficit == 0 && !Descends(state.active_tip, 2)};
            if (deficit > m_config.max_deficit || (m_deadline && m_now >= *m_deadline && !finish_tie)) {
                m_persistence_ended = true;
                const bool won_tie{m_config.persistence_rule == PersistenceRule::RESOLVE_TIE && Descends(state.active_tip, 2)};
                Record(won_tie ? "persistence_resolved" : "persistence_abandoned", 0, m_best_b);
            } else {
                selected = m_best_b;
            }
        }
        if (m_issued_jobs[miner] == selected) return;
        m_issued_jobs[miner] = selected;
        if (m_config.job_switch_ms == 0) {
            ApplyJob(miner, selected);
        } else {
            Record("job_issued", miner, selected);
            Schedule(m_now + m_config.job_switch_ms, EventKind::JOB_ARRIVAL, miner, selected);
        }
    }

    void ConsiderValidated(unsigned miner, unsigned block)
    {
        auto& state{m_result.miners[miner]};
        if (miner == 0 && Descends(block, 2) &&
            m_result.blocks[block].height > m_result.blocks[m_best_b].height) {
            m_best_b = block;
        }
        const auto& candidate{m_result.blocks[block]};
        const auto& current{m_result.blocks[state.active_tip]};
        const bool prefer_own{miner == 0 && m_config.tie_policy == TiePolicy::OWN_BLOCK_FIRST &&
                              candidate.height == current.height && candidate.miner == 0 && current.miner != 0};
        if (candidate.height > current.height || prefer_own) {
            if (prefer_own && Descends(block, 2)) m_best_b = block;
            const unsigned previous{state.active_tip};
            state.active_tip = block;
            Record("active_tip", miner, block);
            SendPeer(miner, block);
            if (!Descends(block, previous)) SendStale(miner, previous);
        }
        UpdateMining(miner);
        SendStale(miner, block);
    }

    void ReceiveHeader(unsigned miner, unsigned block)
    {
        auto& state{m_result.miners[miner]};
        if (!state.headers[block]) {
            state.headers[block] = true;
            Record("header", miner, block);
        }
    }

    void ReceiveBranchHeaders(unsigned miner, unsigned block)
    {
        if (m_result.miners[miner].headers[block]) return;
        if (block) ReceiveBranchHeaders(miner, m_result.blocks[block].parent);
        ReceiveHeader(miner, block);
    }

    void RequestBody(unsigned miner, unsigned block, int source = -1)
    {
        if (m_result.miners[miner].bodies[block] || m_requested[miner][block]) return;
        if (Forwarding() && !SourceBody(source, block)) {
            Record("fetch_unavailable", miner, block, source);
            return;
        }
        m_requested[miner][block] = true;
        Record("fetch", miner, block, Forwarding() ? source : -1);
        Schedule(m_now + m_config.fetch_ms, EventKind::FETCH_BODY, miner, block, source);
    }

    void FetchAncestors(unsigned miner, unsigned block, int source = -1)
    {
        const auto& state{m_result.miners[miner]};
        if (m_result.blocks[block].height < m_result.blocks[state.active_tip].height) return;
        for (unsigned ancestor{m_result.blocks[block].parent}; ancestor != 0;
             ancestor = m_result.blocks[ancestor].parent) {
            if (state.validated[ancestor]) break;
            RequestBody(miner, ancestor, source);
        }
    }

    void RequestBranch(unsigned miner, unsigned block, int source)
    {
        for (unsigned ancestor{block}; ancestor && !m_result.miners[miner].validated[ancestor];
             ancestor = m_result.blocks[ancestor].parent) RequestBody(miner, ancestor, source);
    }

    void ReceivePeer(unsigned miner, unsigned block, int source)
    {
        assert(source >= 0 && SourceBranch(source, block));
        m_peer_received[miner][block] |= uint64_t{1} << source;
        Record("peer_arrival", miner, block, source);
        const auto& state{m_result.miners[miner]};
        const unsigned parent{m_result.blocks[block].parent};
        const unsigned height{m_result.blocks[block].height};
        const unsigned active_height{m_result.blocks[state.active_tip].height};
        // A compact block is usable without extending the active tip: it needs a known
        // parent header, more work than the tip, and a height at most two above it.
        // Only onward announcement before validation requires extending the tip.
        const bool reconstructs{parent == state.active_tip ||
                                (state.headers[parent] && height > active_height && height <= active_height + 2)};
        ReceiveBranchHeaders(miner, block);
        if (reconstructs) {
            ReceiveBody(miner, block, source);
        } else if (height > active_height || (height == active_height && !m_config.skip_equal_work_fetch)) {
            RequestBranch(miner, block, source);
        }
        SendStale(miner, block);
    }

    void ReceiveStale(unsigned miner, unsigned block, int source, bool have_block)
    {
        if (!RelayParticipant(miner)) return;
        if (source >= 0) m_stale_received[miner][block] |= uint64_t{1} << source;
        Record("stale_arrival", miner, block, source, have_block);
        ReceiveBranchHeaders(miner, block);
        m_stale_known[miner][block] = true;
        const auto& state{m_result.miners[miner]};
        if ((FetchesStale(miner) && have_block) || m_result.blocks[block].height > m_result.blocks[state.active_tip].height) {
            RequestBranch(miner, block, source);
        }
        SendStale(miner, block);
    }

    void QueueValidations(unsigned miner)
    {
        const auto& state{m_result.miners[miner]};
        auto& pending{m_pending_validation[miner]};
        for (auto it{pending.begin()}; it != pending.end();) {
            const unsigned block{*it};
            if (state.bodies[block] && !state.validated[block] && !m_validating[miner][block] &&
                state.validated[m_result.blocks[block].parent]) {
                m_validating[miner][block] = true;
                Schedule(m_now + m_config.validation_ms, EventKind::VALIDATE, miner, block);
                it = pending.erase(it);
            } else {
                ++it;
            }
        }
    }

    void ReceiveBody(unsigned miner, unsigned block, int source = -1)
    {
        ReceiveHeader(miner, block);
        auto& state{m_result.miners[miner]};
        if (!state.bodies[block]) {
            state.bodies[block] = true;
            Record("body", miner, block);
            auto& pending{m_pending_validation[miner]};
            // Missing ancestors can arrive after descendants; preserve ascending validation order.
            pending.insert(std::lower_bound(pending.begin(), pending.end(), block), block);
            SendPrivate(miner, block);
            if (Forwarding() && m_result.blocks[block].parent == state.active_tip) SendPeer(miner, block);
        }
        FetchAncestors(miner, block, source);
        QueueValidations(miner);
        SendStale(miner, block);
        RetryStale(miner);
    }

    void Mine(unsigned miner, Time submit_delay)
    {
        const unsigned parent{m_result.miners[miner].mining_tip};
        const unsigned block{static_cast<unsigned>(m_result.blocks.size())};
        m_result.blocks.push_back({block, parent, static_cast<int>(miner),
                                   m_result.blocks[parent].height + 1, m_now});
        m_descends_b.push_back(m_descends_b[parent]);
        for (unsigned id{0}; id < m_result.miners.size(); ++id) {
            auto& state{m_result.miners[id]};
            state.headers.push_back(false);
            state.bodies.push_back(false);
            state.validated.push_back(false);
            m_requested[id].push_back(false);
            m_validating[id].push_back(false);
            if (Forwarding()) {
                m_peer_sent[id].push_back(0);
                m_peer_received[id].push_back(0);
                m_stale_sent[id].push_back(0);
                m_stale_received[id].push_back(0);
                m_stale_known[id].push_back(false);
            }
        }
        Record("mined", miner, block);
        if (submit_delay) {
            Schedule(m_now + submit_delay, EventKind::SUBMIT, miner, block);
        } else {
            Submit(miner, block);
        }
    }

    void Submit(unsigned miner, unsigned block)
    {
        if (block == 3) {
            m_child_publication_ms = m_now;
            RecordCacheAtChild();
        }
        auto& state{m_result.miners[miner]};
        state.headers[block] = true;
        state.bodies[block] = true;
        state.validated[block] = true;
        ConsiderValidated(miner, block);
        SendPrivate(miner, block);
        if (Forwarding()) {
            SendPeer(miner, block);
            SendStale(miner, block);
            return;
        }
        for (unsigned recipient{0}; recipient < m_result.miners.size(); ++recipient) {
            if (recipient != miner) {
                Schedule(m_now + m_config.propagation_ms, EventKind::NORMAL_BLOCK, recipient, block);
            }
        }
    }

    void Initialize()
    {
        m_result.blocks = {{0, 0, -1, 0, 0}, {1, 0, 1, 1, 0}, {2, 0, 0, 1, 0}};
        unsigned a_tip{1};
        if (m_config.initial_deficit == 1) {
            m_result.blocks.push_back({3, 1, 1, 2, 0});
            a_tip = 3;
        }
        m_initial_blocks = m_result.blocks.size();
        m_descends_b.assign(m_initial_blocks, false);
        m_descends_b[2] = true;
        m_result.miners.resize(m_config.hashrates.size());
        m_switched.resize(m_config.hashrates.size(), false);
        m_issued_jobs.resize(m_config.hashrates.size());
        m_pending_validation.resize(m_config.hashrates.size());
        m_requested.resize(m_config.hashrates.size(), std::vector<bool>(m_initial_blocks, false));
        m_validating = m_requested;
        if (Forwarding()) {
            m_neighbors.resize(m_config.hashrates.size());
            for (const auto [left, right] : PeerLinks(m_config)) {
                m_neighbors[left].push_back(right);
                m_neighbors[right].push_back(left);
            }
            m_peer_sent.resize(m_config.hashrates.size(), std::vector<uint64_t>(m_initial_blocks));
            m_peer_received = m_stale_sent = m_stale_received = m_peer_sent;
            m_stale_known = m_requested;
        }
        for (unsigned miner{0}; miner < m_result.miners.size(); ++miner) {
            auto& state{m_result.miners[miner]};
            state.headers.assign(m_initial_blocks, true);
            state.bodies.assign(m_initial_blocks, true);
            state.validated.assign(m_initial_blocks, true);
            const bool cached{miner == 0 || std::find(m_config.cached_miners.begin(), m_config.cached_miners.end(), miner) != m_config.cached_miners.end()};
            state.headers[2] = cached;
            state.bodies[2] = cached;
            state.validated[2] = cached;
            const bool on_b{miner == 0 && m_config.initial_deficit == 0 &&
                            (m_config.first_seen == FirstSeen::B || m_config.tie_policy == TiePolicy::OWN_BLOCK_FIRST)};
            state.active_tip = on_b ? 2 : a_tip;
            state.mining_tip = state.active_tip;
            // At the supplied displacement the workers still have the target's old job.
            if (miner == 0 && m_config.initial_deficit == 1 && m_config.job_switch_ms > 0) state.mining_tip = 2;
            m_issued_jobs[miner] = state.mining_tip;
            for (unsigned block{0}; block < m_initial_blocks; ++block) {
                if (state.headers[block]) {
                    Record("header", miner, block);
                    Record("body", miner, block);
                    Record("validated", miner, block);
                }
            }
            Record("active_tip", miner, state.active_tip);
            Record("mining_tip", miner, state.mining_tip);
        }
        UpdateMining(0);
        if (m_config.initial_deficit == 1) RecordCacheAtChild();
        for (unsigned miner{0}; miner < m_result.miners.size(); ++miner) TrackSwitch(miner);
        TrackConvergence();
        // The target announces its active tip like any other, so its neighbors
        // download the equal-work block without forwarding it further.
        // Bob also publishes his own B when he saw A first and continues mining A.
        if (Forwarding() && m_config.initial_deficit == 0) SendPeer(0, 2);
        for (const unsigned miner : m_config.private_miners) {
            if (m_result.miners[miner].bodies[2]) SendPrivate(miner, 2);
        }
        if (m_relay != Relay::OFF) {
            if (Forwarding()) {
                for (const unsigned miner : m_config.stale_source_peers) {
                    if (!RelayParticipant(miner)) continue;
                    if (m_capture) m_result.events.push_back({0, "stale_send", -1, 2, 0, 0, static_cast<int>(miner), true});
                    Schedule(m_config.stale_header_ms, EventKind::STALE_ANNOUNCEMENT, miner, 2, -1, true);
                }
                for (unsigned miner{0}; miner < m_result.miners.size(); ++miner) SendStale(miner, 2);
            } else {
                for (const unsigned miner : m_config.relay_miners) {
                    Schedule(m_config.stale_header_ms, EventKind::STALE_HEADER, miner, 2);
                }
            }
        }
    }

    void Finish()
    {
        m_result.common_tip = m_result.miners.front().active_tip;
        for (const auto& state : m_result.miners) {
            while (!Descends(state.active_tip, m_result.common_tip)) {
                m_result.common_tip = m_result.blocks[m_result.common_tip].parent;
            }
        }
        m_result.unresolved = std::any_of(m_result.miners.begin(), m_result.miners.end(), [&](const auto& state) {
            return state.active_tip != m_result.common_tip;
        });
        m_result.rescued = Descends(m_result.common_tip, 2);
        m_result.rewards.assign(m_result.miners.size(), 0);
        m_result.new_rewards.assign(m_result.miners.size(), 0);
        for (unsigned block{m_result.common_tip}; block != 0; block = m_result.blocks[block].parent) {
            const int miner{m_result.blocks[block].miner};
            ++m_result.rewards[miner];
            if (block >= m_initial_blocks) ++m_result.new_rewards[miner];
        }
        for (unsigned block{1}; block < m_result.blocks.size(); ++block) {
            const bool candidate{std::any_of(m_result.miners.begin(), m_result.miners.end(), [&](const auto& state) {
                return Descends(state.active_tip, block);
            })};
            if (!candidate) {
                ++m_result.stale_blocks;
                if (block >= m_initial_blocks) ++m_result.new_stale_blocks;
            } else if (!Descends(m_result.common_tip, block)) {
                ++m_result.unresolved_blocks;
                if (block >= m_initial_blocks) ++m_result.new_unresolved_blocks;
            }
        }
        m_result.settled_ms = std::max(m_now, m_config.horizon_ms);
        m_result.event_queue_drained_ms = m_result.settled_ms;
        m_result.network_settled_ms = std::max(m_last_network_event, m_config.horizon_ms);
        m_result.convergence_ms = m_converged_since;
    }

public:
    Experiment(const Config& config, Relay relay, Policy policy, bool capture)
        : m_config{config}, m_relay{relay}, m_policy{policy}, m_capture{capture}
    {}

    Result Execute(std::span<const Discovery> discoveries)
    {
        Initialize();
        if (m_config.public_child_ms) Schedule(*m_config.public_child_ms, EventKind::PUBLIC_CHILD, 1, 0);
        Time previous{-1};
        for (const auto& discovery : discoveries) {
            if (m_config.public_child_ms && discovery.time_ms <= *m_config.public_child_ms) {
                throw std::invalid_argument("Random discoveries must follow the supplied public child.");
            }
            if (discovery.time_ms < 0 || discovery.time_ms >= m_config.horizon_ms ||
                discovery.time_ms < previous || discovery.miner >= m_result.miners.size()) {
                throw std::invalid_argument("Discoveries must be ordered, inside the horizon, and reference existing miners.");
            }
            previous = discovery.time_ms;
            Schedule(discovery.time_ms, EventKind::MINE, discovery.miner, 0);
        }
        while (!m_queue.empty()) {
            const Event event{m_queue.top()};
            m_queue.pop();
            AccumulateLowerWorkTime(event.time);
            m_now = event.time;
            if (event.kind <= EventKind::SUBMIT) m_last_network_event = m_now;
            switch (event.kind) {
            case EventKind::STALE_HEADER:
                ReceiveHeader(event.miner, event.block);
                if (FetchesStale(event.miner)) RequestBody(event.miner, event.block);
                break;
            case EventKind::NORMAL_BLOCK:
                ReceiveBody(event.miner, event.block);
                break;
            case EventKind::FETCH_BODY:
                if (Forwarding()) {
                    assert(SourceBody(event.source_miner, event.block));
                    Record("fetch_arrival", event.miner, event.block, event.source_miner);
                }
                ReceiveBody(event.miner, event.block, event.source_miner);
                break;
            case EventKind::PRIVATE_BLOCK:
                Record("private_arrival", event.miner, event.block, event.source_miner);
                ReceiveBody(event.miner, event.block, event.source_miner);
                break;
            case EventKind::VALIDATE: {
                auto& state{m_result.miners[event.miner]};
                if (!state.validated[event.block]) {
                    state.validated[event.block] = true;
                    Record("validated", event.miner, event.block);
                    ConsiderValidated(event.miner, event.block);
                    QueueValidations(event.miner);
                }
                break;
            }
            case EventKind::SUBMIT:
                Record("submitted", event.miner, event.block);
                Submit(event.miner, event.block);
                break;
            case EventKind::TIMEOUT:
                UpdateMining(0);
                break;
            case EventKind::JOB_ARRIVAL:
                ApplyJob(event.miner, event.block);
                break;
            case EventKind::PUBLIC_CHILD:
                assert(m_result.miners[1].mining_tip == 1 && m_result.blocks.size() == 3);
                Mine(1, 0);
                m_initial_blocks = m_result.blocks.size();
                Record("supplied_public_child", 1, 3);
                break;
            case EventKind::MINE:
                Mine(event.miner, m_config.submit_delay_ms);
                break;
            case EventKind::PEER_ANNOUNCEMENT:
                ReceivePeer(event.miner, event.block, event.source_miner);
                break;
            case EventKind::STALE_ANNOUNCEMENT:
                ReceiveStale(event.miner, event.block, event.source_miner, event.have_block);
                break;
            }
            TrackConvergence();
        }
        AccumulateLowerWorkTime(m_config.horizon_ms);
        Finish();
        return std::move(m_result);
    }
};

}

inline Result Run(const Config& config, Relay relay, Policy policy, std::span<const Discovery> discoveries,
                  bool capture_trace = false)
{
    ValidateConfig(config);
    return detail::Experiment(config, relay, policy, capture_trace).Execute(discoveries);
}

}
