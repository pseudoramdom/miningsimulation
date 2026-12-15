#pragma once

#include <algorithm>
#include <bit>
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

struct Config {
    std::vector<double> hashrates{30, 35, 35};
    int initial_deficit{0};
    std::vector<unsigned> cached_miners{1};
    std::vector<unsigned> relay_miners{0, 1, 2};
    Time horizon_ms{3'600'000};
    Time propagation_ms{100};
    Time stale_header_ms{100};
    Time fetch_ms{1000};
    Time validation_ms{50};
    Time persistence_ms{60'000};
    int max_deficit{1};
};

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
    Time settled_ms{0};
    std::optional<Time> convergence_ms;
    std::vector<TraceEvent> events;
};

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
    if (config.horizon_ms <= 0 || config.horizon_ms > 86'400'000 ||
        config.propagation_ms < 0 || config.stale_header_ms < 0 ||
        config.fetch_ms < 0 || config.validation_ms < 0 || config.persistence_ms < 0 ||
        config.propagation_ms > 86'400'000 || config.stale_header_ms > 86'400'000 ||
        config.fetch_ms > 86'400'000 || config.validation_ms > 86'400'000 ||
        config.persistence_ms > 86'400'000) {
        throw std::invalid_argument("Horizon must be positive; times must be between 0 and 86400000 ms.");
    }
    if (config.max_deficit < 0 || config.max_deficit > 100) {
        throw std::invalid_argument("Maximum persistence deficit must be between 0 and 100.");
    }
    for (const auto* ids : {&config.cached_miners, &config.relay_miners}) {
        std::vector<bool> seen(config.hashrates.size(), false);
        for (const unsigned id : *ids) {
            if (id >= config.hashrates.size() || seen[id]) {
                throw std::invalid_argument("Miner lists must contain distinct existing miner IDs.");
            }
            seen[id] = true;
        }
    }
}

inline std::vector<Discovery> GenerateDiscoveries(const Config& config, uint64_t seed)
{
    ValidateConfig(config);
    RNG intervals(seed);
    RNG finders(seed ^ 0x9e3779b97f4a7c15ULL);
    std::vector<Discovery> discoveries;
    Time time{0};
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

enum class EventKind { STALE_HEADER, NORMAL_BLOCK, FETCH_BODY, VALIDATE, TIMEOUT, MINE };

struct Event {
    Time time;
    EventKind kind;
    unsigned miner;
    unsigned block;
    uint64_t sequence;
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
    uint64_t m_sequence{0};
    Time m_now{0};
    unsigned m_initial_blocks{0};
    unsigned m_best_b{2};
    std::optional<Time> m_deadline;
    bool m_abandoned{false};
    std::optional<Time> m_converged_since;

    bool Descends(unsigned block, unsigned ancestor) const
    {
        // Convergence checks visit the initial fork after every event, even on long chains.
        if (ancestor == 2) return m_descends_b[block];
        while (m_result.blocks[block].height > m_result.blocks[ancestor].height) {
            block = m_result.blocks[block].parent;
        }
        return block == ancestor;
    }

    void Schedule(Time time, EventKind kind, unsigned miner, unsigned block)
    {
        m_queue.push({time, kind, miner, block, m_sequence++});
    }

    void Record(const std::string& kind, unsigned miner, unsigned block)
    {
        if (!m_capture) return;
        const auto& state{m_result.miners[miner]};
        m_result.events.push_back({m_now, kind, static_cast<int>(miner), block,
                                   state.active_tip, state.mining_tip});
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

    void UpdateMining(unsigned miner)
    {
        auto& state{m_result.miners[miner]};
        unsigned selected{state.active_tip};
        if (miner == 0 && m_policy == Policy::PERSIST && !m_abandoned) {
            const int deficit{static_cast<int>(m_result.blocks[state.active_tip].height) -
                              static_cast<int>(m_result.blocks[m_best_b].height)};
            if (!m_deadline && deficit > 0 && !Descends(state.active_tip, 2)) {
                m_deadline = m_now + m_config.persistence_ms;
                Schedule(*m_deadline, EventKind::TIMEOUT, 0, m_best_b);
                Record("persistence_started", 0, m_best_b);
            }
            if (deficit > m_config.max_deficit || (m_deadline && m_now >= *m_deadline)) {
                m_abandoned = true;
                Record("persistence_abandoned", 0, m_best_b);
            } else if (m_deadline) {
                selected = m_best_b;
            }
        }
        if (state.mining_tip != selected) {
            state.mining_tip = selected;
            Record("mining_tip", miner, selected);
        }
    }

    void ConsiderValidated(unsigned miner, unsigned block)
    {
        auto& state{m_result.miners[miner]};
        if (miner == 0 && Descends(block, 2) &&
            m_result.blocks[block].height > m_result.blocks[m_best_b].height) {
            m_best_b = block;
        }
        if (m_result.blocks[block].height > m_result.blocks[state.active_tip].height) {
            state.active_tip = block;
            Record("active_tip", miner, block);
        }
        UpdateMining(miner);
    }

    void ReceiveHeader(unsigned miner, unsigned block)
    {
        auto& state{m_result.miners[miner]};
        if (!state.headers[block]) {
            state.headers[block] = true;
            Record("header", miner, block);
        }
    }

    void RequestBody(unsigned miner, unsigned block)
    {
        if (m_result.miners[miner].bodies[block] || m_requested[miner][block]) return;
        m_requested[miner][block] = true;
        Record("fetch", miner, block);
        Schedule(m_now + m_config.fetch_ms, EventKind::FETCH_BODY, miner, block);
    }

    void FetchAncestors(unsigned miner, unsigned block)
    {
        const auto& state{m_result.miners[miner]};
        if (m_result.blocks[block].height < m_result.blocks[state.active_tip].height) return;
        for (unsigned ancestor{m_result.blocks[block].parent}; ancestor != 0;
             ancestor = m_result.blocks[ancestor].parent) {
            if (state.validated[ancestor]) break;
            RequestBody(miner, ancestor);
        }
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

    void ReceiveBody(unsigned miner, unsigned block)
    {
        ReceiveHeader(miner, block);
        auto& state{m_result.miners[miner]};
        if (!state.bodies[block]) {
            state.bodies[block] = true;
            Record("body", miner, block);
            auto& pending{m_pending_validation[miner]};
            // Missing ancestors can arrive after descendants; preserve ascending validation order.
            pending.insert(std::lower_bound(pending.begin(), pending.end(), block), block);
        }
        FetchAncestors(miner, block);
        QueueValidations(miner);
    }

    void Mine(unsigned miner)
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
        }
        auto& state{m_result.miners[miner]};
        state.headers[block] = true;
        state.bodies[block] = true;
        state.validated[block] = true;
        Record("mined", miner, block);
        ConsiderValidated(miner, block);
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
        m_pending_validation.resize(m_config.hashrates.size());
        m_requested.resize(m_config.hashrates.size(), std::vector<bool>(m_initial_blocks, false));
        m_validating = m_requested;
        for (unsigned miner{0}; miner < m_result.miners.size(); ++miner) {
            auto& state{m_result.miners[miner]};
            state.headers.assign(m_initial_blocks, true);
            state.bodies.assign(m_initial_blocks, true);
            state.validated.assign(m_initial_blocks, true);
            const bool cached{miner == 0 || std::find(m_config.cached_miners.begin(), m_config.cached_miners.end(), miner) != m_config.cached_miners.end()};
            state.headers[2] = cached;
            state.bodies[2] = cached;
            state.validated[2] = cached;
            state.active_tip = miner == 0 && m_config.initial_deficit == 0 ? 2 : a_tip;
            state.mining_tip = state.active_tip;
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
        TrackConvergence();
        if (m_relay != Relay::OFF) {
            for (const unsigned miner : m_config.relay_miners) {
                Schedule(m_config.stale_header_ms, EventKind::STALE_HEADER, miner, 2);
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
            if (!candidate) ++m_result.stale_blocks;
        }
        m_result.settled_ms = std::max(m_now, m_config.horizon_ms);
        m_result.convergence_ms = m_converged_since;
    }

public:
    Experiment(const Config& config, Relay relay, Policy policy, bool capture)
        : m_config{config}, m_relay{relay}, m_policy{policy}, m_capture{capture}
    {}

    Result Execute(std::span<const Discovery> discoveries)
    {
        Initialize();
        Time previous{-1};
        for (const auto& discovery : discoveries) {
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
            m_now = event.time;
            switch (event.kind) {
            case EventKind::STALE_HEADER:
                ReceiveHeader(event.miner, event.block);
                if (m_relay == Relay::BLOCKS) RequestBody(event.miner, event.block);
                break;
            case EventKind::NORMAL_BLOCK:
            case EventKind::FETCH_BODY:
                ReceiveBody(event.miner, event.block);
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
            case EventKind::TIMEOUT:
                UpdateMining(0);
                break;
            case EventKind::MINE:
                Mine(event.miner);
                break;
            }
            TrackConvergence();
        }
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
