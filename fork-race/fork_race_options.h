#pragma once

#include "fork_race.h"

#include <charconv>
#include <string_view>

namespace fork_race::cli {

constexpr Time MAX_TIME{86'400'000};

struct Options {
    Config config;
    uint64_t seed{1};
    unsigned runs{10'000};
    unsigned trial_offset{0};
    unsigned trace_trials{0};
    unsigned trace_differences{0};
    bool json{false};
};

inline uint64_t Unsigned(std::string_view value, std::string_view option, uint64_t maximum)
{
    uint64_t number{0};
    const auto [end, error]{std::from_chars(value.data(), value.data() + value.size(), number)};
    if (value.empty() || error != std::errc{} || end != value.data() + value.size() || number > maximum) {
        throw std::invalid_argument(std::string{option} + " requires an integer from 0 to " + std::to_string(maximum));
    }
    return number;
}

inline std::vector<std::string_view> Split(std::string_view value)
{
    std::vector<std::string_view> parts;
    do {
        const auto comma{value.find(',')};
        auto part{value.substr(0, comma)};
        const auto first{part.find_first_not_of(" \t")};
        if (first == std::string_view::npos) throw std::invalid_argument("List entries must not be empty");
        part = part.substr(first, part.find_last_not_of(" \t") - first + 1);
        parts.push_back(part);
        if (comma == std::string_view::npos) break;
        value.remove_prefix(comma + 1);
    } while (true);
    return parts;
}

inline std::vector<unsigned> MinerList(std::string_view value, size_t count, bool allow_all)
{
    if (value == "none") return {};
    std::vector<unsigned> ids;
    if (value == "all" && allow_all) {
        ids.resize(count);
        std::iota(ids.begin(), ids.end(), 0);
        return ids;
    }
    for (const auto part : Split(value)) {
        const auto id{static_cast<unsigned>(Unsigned(part, "Miner id", count - 1))};
        if (std::find(ids.begin(), ids.end(), id) != ids.end()) throw std::invalid_argument("Duplicate miner id");
        ids.push_back(id);
    }
    std::sort(ids.begin(), ids.end());
    return ids;
}

inline std::vector<std::pair<unsigned, unsigned>> ParseLinks(std::string_view value, size_t count)
{
    std::vector<std::pair<unsigned, unsigned>> links;
    if (value == "line" || value == "ring") {
        for (unsigned miner{1}; miner < count; ++miner) links.emplace_back(miner - 1, miner);
        if (value == "ring" && count > 2) links.emplace_back(0, count - 1);
    } else if (value == "complete") {
        for (unsigned left{0}; left < count; ++left) {
            for (unsigned right{left + 1}; right < count; ++right) links.emplace_back(left, right);
        }
    } else {
        for (const auto part : Split(value)) {
            const auto dash{part.find('-')};
            if (dash == std::string_view::npos) throw std::invalid_argument("Peer links require edges such as 0-1,1-2");
            unsigned left{static_cast<unsigned>(Unsigned(part.substr(0, dash), "Peer miner id", count - 1))};
            unsigned right{static_cast<unsigned>(Unsigned(part.substr(dash + 1), "Peer miner id", count - 1))};
            if (left > right) std::swap(left, right);
            links.emplace_back(left, right);
        }
    }
    std::sort(links.begin(), links.end());
    return links;
}

inline Options Parse(int argc, char** argv)
{
    Options options;
    std::string cached{"1"}, participants{"all"}, private_members{"none"}, links{"line"}, source_peers{"1"};
    std::optional<std::string> fetchers, servers;
    bool explicit_deadline{false};
    for (int i{1}; i < argc; ++i) {
        std::string_view option{argv[i]};
        if (option == "--json") {
            options.json = true;
            continue;
        }
        const auto equal{option.find('=')};
        std::string_view value;
        if (equal != std::string_view::npos) {
            value = option.substr(equal + 1);
            option = option.substr(0, equal);
        } else {
            if (i + 1 == argc) throw std::invalid_argument("Missing value for " + std::string{option});
            value = argv[++i];
        }
        auto& c{options.config};
        if (option == "--miners") {
            c.hashrates.clear();
            for (const auto part : Split(value)) {
                double number{0};
                const auto [end, error]{std::from_chars(part.data(), part.data() + part.size(), number)};
                if (error != std::errc{} || end != part.data() + part.size() || !std::isfinite(number) || number <= 0 || number > 100) {
                    throw std::invalid_argument("Hashrate entries must be positive finite percentages");
                }
                c.hashrates.push_back(number);
            }
            if (c.hashrates.size() < 2 || c.hashrates.size() > 64 || std::abs(std::accumulate(c.hashrates.begin(), c.hashrates.end(), 0.0) - 100.0) > 1e-9) {
                throw std::invalid_argument("Use 2 to 64 positive hashrates summing to 100");
            }
        } else if (option == "--cached-miners") {
            cached = value;
        } else if (option == "--relay-miners") {
            participants = value;
        } else if (option == "--fetch-miners") {
            fetchers = value;
        } else if (option == "--serve-miners") {
            servers = value;
        } else if (option == "--public-child-ms") {
            c.public_child_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--block-reward") {
            const auto [end, error]{std::from_chars(value.data(), value.data() + value.size(), c.block_reward)};
            if (error != std::errc{} || end != value.data() + value.size()) {
                throw std::invalid_argument("--block-reward requires a number");
            }
        } else if (option == "--first-seen") {
            if (value == "a") c.first_seen = FirstSeen::A;
            else if (value == "b") c.first_seen = FirstSeen::B;
            else throw std::invalid_argument("--first-seen requires a or b");
        } else if (option == "--tie-policy") {
            if (value == "first-seen") c.tie_policy = TiePolicy::FIRST_SEEN;
            else if (value == "own-block-first") c.tie_policy = TiePolicy::OWN_BLOCK_FIRST;
            else throw std::invalid_argument("--tie-policy requires first-seen or own-block-first");
        } else if (option == "--submit-delay-ms") {
            c.submit_delay_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--job-switch-ms") {
            c.job_switch_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--skip-equal-work-fetch") {
            c.skip_equal_work_fetch = Unsigned(value, option, 1) != 0;
        } else if (option == "--private-miners") {
            private_members = value;
        } else if (option == "--private-propagation-ms") {
            c.private_propagation_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--network-model") {
            if (value == "direct") c.network_model = NetworkModel::DIRECT;
            else if (value == "forwarding") c.network_model = NetworkModel::FORWARDING;
            else throw std::invalid_argument("--network-model requires direct or forwarding");
        } else if (option == "--peer-links") {
            links = value;
        } else if (option == "--stale-source-peers") {
            source_peers = value;
        } else if (option == "--seed") {
            options.seed = Unsigned(value, option, UINT64_MAX);
        } else if (option == "--runs") {
            options.runs = Unsigned(value, option, 1'000'000);
            if (options.runs == 0) throw std::invalid_argument("--runs must be positive");
        } else if (option == "--trace-trials") {
            options.trace_trials = Unsigned(value, option, 5);
        } else if (option == "--trace-differences") {
            options.trace_differences = Unsigned(value, option, 100);
        } else if (option == "--trial-offset") {
            options.trial_offset = Unsigned(value, option, 1'000'000);
        } else if (option == "--initial-deficit") {
            c.initial_deficit = Unsigned(value, option, 1);
        } else if (option == "--max-deficit") {
            c.max_deficit = Unsigned(value, option, 100);
        } else if (option == "--horizon-seconds") {
            c.horizon_ms = Unsigned(value, option, MAX_TIME / 1000) * 1000;
            if (c.horizon_ms == 0) throw std::invalid_argument("--horizon-seconds must be positive");
        } else if (option == "--propagation-ms") {
            c.propagation_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--stale-header-ms") {
            c.stale_header_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--fetch-ms") {
            c.fetch_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--validation-ms") {
            c.validation_ms = Unsigned(value, option, MAX_TIME);
        } else if (option == "--persistence-rule") {
            if (value == "strict") c.persistence_rule = PersistenceRule::STRICT;
            else if (value == "resolve-tie") c.persistence_rule = PersistenceRule::RESOLVE_TIE;
            else if (value == "unlimited") c.persistence_rule = PersistenceRule::UNLIMITED;
            else throw std::invalid_argument("--persistence-rule requires strict, resolve-tie or unlimited");
        } else if (option == "--persistence-ms") {
            explicit_deadline = true;
            c.persistence_ms = Unsigned(value, option, MAX_TIME);
        } else {
            throw std::invalid_argument("Unknown option: " + std::string{option});
        }
    }
    options.config.cached_miners = MinerList(cached, options.config.hashrates.size(), false);
    options.config.relay_miners = MinerList(participants, options.config.hashrates.size(), true);
    if (fetchers) options.config.fetch_miners = MinerList(*fetchers, options.config.hashrates.size(), true);
    if (servers) options.config.serve_miners = MinerList(*servers, options.config.hashrates.size(), true);
    options.config.private_miners = MinerList(private_members, options.config.hashrates.size(), true);
    options.config.peer_links = ParseLinks(links, options.config.hashrates.size());
    options.config.stale_source_peers = MinerList(source_peers, options.config.hashrates.size(), true);
    if (explicit_deadline && options.config.persistence_rule == PersistenceRule::UNLIMITED) {
        throw std::invalid_argument("Omit --persistence-ms with --persistence-rule unlimited");
    }
    ValidateConfig(options.config);
    if (options.trace_trials > options.runs) throw std::invalid_argument("--trace-trials must not exceed --runs");
    if ((options.trace_trials || options.trace_differences) && !options.json) throw std::invalid_argument("Tracing requires --json");
    if (options.trace_trials && options.trace_differences) throw std::invalid_argument("Choose --trace-trials or --trace-differences, not both");
    if (options.trial_offset + options.runs > 1'000'000) throw std::invalid_argument("--trial-offset plus --runs must not exceed 1000000");
    return options;
}

}
