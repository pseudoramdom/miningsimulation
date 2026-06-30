#include <algorithm>
#include <iostream>
#include <future>
#include <limits>
#include <numeric>
#include <optional>
#include <string>
#include <string_view>
#include <thread>

#include "simulation.h"

//! How long to run each simulation for.
static constexpr std::chrono::months SIM_DURATION{12};

//! How many simulations to run in parallel.
static constexpr int SIM_RUNS{16 * 2'048};
//! Default hashrate for miner 0.
static constexpr uint64_t DEFAULT_MINER0_HASHRATE{40};
//! Hashrate held fixed by miners 2 through 8. Miner 1 gets the remainder.
static constexpr uint64_t FIXED_OTHER_HASHRATE{12 + 11 + 8 + 5 + 3 + 1 + 1};
//! Largest miner 0 share that keeps the configured hashrates summing to 100.
static constexpr uint64_t MAX_MINER0_HASHRATE{100 - FIXED_OTHER_HASHRATE};

struct RunConfig {
    std::vector<std::chrono::milliseconds> block_propagations{DEFAULT_BLOCK_PROPAGATION};
    std::vector<uint64_t> miner0_hashrates{DEFAULT_MINER0_HASHRATE};
    std::vector<uint64_t> miner_hashrates;
    std::chrono::milliseconds duration{std::chrono::duration_cast<std::chrono::milliseconds>(SIM_DURATION)};
    unsigned int runs{SIM_RUNS};
    bool miner0_selfish{true};
    std::optional<unsigned> selfish_miner_id{0};
    bool json{false};
};

/** Statistics about a miner's revenue in function of the best chain. */
struct MinerStats {
    //! The count of blocks found by this miner in the best chain.
    long blocks_found;
    //! The ratio of blocks found by this miner in the best chain.
    double blocks_share;
    //! The ratio of blocks found in the best chain over stale blocks for this miner.
    double stale_rate;
    //! The ratio of stale blocks over all blocks found by this miner.
    double stale_fraction;
    //! The count of blocks created by this miner that were reorged out.
    long stale_blocks;

    /** Compute revenue statistics for this miner in the given best chain. */
    explicit MinerStats(const Miner& miner, std::span<const Block> best_chain)
    {
        blocks_found = std::count_if(best_chain.begin(), best_chain.end(), [&miner](const Block& b) {
            return b.miner_id == miner.id;
        });
        // -1 for the genesis block.
        blocks_share = blocks_found == 0 ? 0.0 : static_cast<double>(blocks_found) / (best_chain.size() - 1);
        stale_rate = blocks_found == 0 ? 0.0 : static_cast<double>(miner.stale_blocks) / blocks_found;
        stale_fraction = miner.stale_blocks == 0 ? 0.0 : static_cast<double>(miner.stale_blocks) / (miner.stale_blocks + blocks_found);
        stale_blocks = miner.stale_blocks;
    }

    explicit MinerStats(): blocks_found{0}, blocks_share{0.0}, stale_rate{0.0}, stale_fraction{0.0}, stale_blocks{0} {}

    MinerStats& operator+=(const MinerStats& other)
    {
        blocks_found += other.blocks_found;
        blocks_share += other.blocks_share;
        stale_rate += other.stale_rate;
        stale_fraction += other.stale_fraction;
        stale_blocks += other.stale_blocks;
        return *this;
    }
};

std::vector<uint64_t> DefaultMinerHashrates(uint64_t miner0_hashrate)
{
    assert(miner0_hashrate <= MAX_MINER0_HASHRATE);

    const uint64_t miner1_hashrate{100 - FIXED_OTHER_HASHRATE - miner0_hashrate};
    return {miner0_hashrate, miner1_hashrate, 12, 11, 8, 5, 3, 1, 1};
}

/** Set the hashrate distribution for the simulation. Must add up to 1. */
std::vector<Miner> SetupMiners(std::chrono::milliseconds block_propagation, std::span<const uint64_t> hashrates, std::optional<unsigned> selfish_miner_id)
{
    assert(std::accumulate(hashrates.begin(), hashrates.end(), uint64_t{0}) == 100);

    // Use hashrate data from https://mainnet.observer/charts/mining-pools-hashrate-distribution.
    // Assume homogenous propagation time (optimistic, as bigger pools are more likely to be better
    // connected). According to historical data from https://www.dsn.kastel.kit.edu/bitcoin the vast
    // majority of blocks reach relevant nodes within a second nowadays, improved from close to 10
    // seconds a decade ago.
    std::vector<Miner> miners;
    miners.reserve(hashrates.size());
    for (size_t i{0}; i < hashrates.size(); ++i) {
        miners.emplace_back(i, hashrates[i], block_propagation, selfish_miner_id.has_value() && selfish_miner_id.value() == i);
    }

    return miners;
}

void PrintUsage(const char* argv0)
{
    std::cerr << "Usage: " << argv0 << " [block-propagation-ms[,block-propagation-ms]...]" << std::endl;
    std::cerr << "       " << argv0 << " [--propagation-ms LIST] [--miner0-hashrates LIST] [--miner0-selfish|--miner0-honest]" << std::endl;
    std::cerr << "       " << argv0 << " [--propagation-ms LIST] [--miners LIST] [--selfish-miner ID|none] [--runs N] [--duration-days N] [--json]" << std::endl;
    std::cerr << "  LIST is a comma-separated list of non-negative integers." << std::endl;
    std::cerr << "  Defaults: propagation=" << DEFAULT_BLOCK_PROPAGATION.count()
              << " ms, miner0-hashrate=" << DEFAULT_MINER0_HASHRATE << "%, runs=" << SIM_RUNS
              << ", duration=365 days, miner0-selfish." << std::endl;
    std::cerr << "  Miner 0 hashrates must be <= " << MAX_MINER0_HASHRATE
              << "% so miner shares still sum to 100." << std::endl;
    std::cerr << "  --miners values must sum to 100." << std::endl;
}

bool EndsWithComma(std::string_view value)
{
    while (!value.empty() && IsSpace(value.back())) {
        value.remove_suffix(1);
    }
    return !value.empty() && value.back() == ',';
}

std::optional<std::string> ReadListArgument(int argc, char* argv[], int& i, std::string_view arg, std::string_view option_name)
{
    std::string value;
    const std::string option_with_equals{std::string{option_name} + "="};
    if (arg.starts_with(option_with_equals)) {
        value = arg.substr(option_with_equals.size());
    } else {
        if (i + 1 >= argc) return std::nullopt;
        value = argv[++i];
    }

    while (EndsWithComma(value) && i + 1 < argc && !std::string_view{argv[i + 1]}.starts_with("-")) {
        value.push_back(' ');
        value += argv[++i];
    }

    return value;
}

std::optional<std::vector<uint64_t>> ParseMiner0Hashrates(std::string_view arg)
{
    const auto hashrates{ParseUnsignedIntegerList(arg)};
    if (!hashrates.has_value()) return std::nullopt;

    for (const auto hashrate: hashrates.value()) {
        if (hashrate > MAX_MINER0_HASHRATE) return std::nullopt;
    }
    return hashrates;
}

std::optional<uint64_t> ParseSingleUnsigned(std::string_view arg)
{
    const auto parsed{ParseUnsignedIntegerList(arg)};
    if (!parsed.has_value() || parsed->size() != 1) return std::nullopt;
    return parsed->front();
}

std::optional<std::vector<uint64_t>> ParseMinerHashrates(std::string_view arg)
{
    const auto hashrates{ParseUnsignedIntegerList(arg)};
    if (!hashrates.has_value() || hashrates->empty()) return std::nullopt;

    if (std::accumulate(hashrates->begin(), hashrates->end(), uint64_t{0}) != 100) {
        return std::nullopt;
    }
    return hashrates;
}

bool IsNoneValue(std::string_view arg)
{
    return arg == "none" || arg == "off" || arg == "honest";
}

std::optional<unsigned> ParseSelfishMinerId(std::string_view arg, size_t miner_count)
{
    if (IsNoneValue(arg)) return std::optional<unsigned>{};

    const auto parsed{ParseSingleUnsigned(arg)};
    if (!parsed.has_value() || parsed.value() >= miner_count) return std::nullopt;
    return static_cast<unsigned>(parsed.value());
}

std::optional<RunConfig> ParseRunConfig(int argc, char* argv[])
{
    RunConfig config;
    bool propagation_set{false};
    bool custom_miners_set{false};

    for (int i{1}; i < argc; ++i) {
        std::string_view arg{argv[i]};

        if (arg == "--json") {
            config.json = true;
        } else if (arg == "--runs" || arg.starts_with("--runs=")) {
            const auto value{ReadListArgument(argc, argv, i, arg, "--runs")};
            if (!value.has_value()) return std::nullopt;

            const auto parsed{ParseSingleUnsigned(value.value())};
            if (!parsed.has_value() || parsed.value() == 0 || parsed.value() > std::numeric_limits<unsigned int>::max()) return std::nullopt;
            config.runs = static_cast<unsigned int>(parsed.value());
        } else if (arg == "--duration-days" || arg.starts_with("--duration-days=")) {
            const auto value{ReadListArgument(argc, argv, i, arg, "--duration-days")};
            if (!value.has_value()) return std::nullopt;

            const auto parsed{ParseSingleUnsigned(value.value())};
            if (!parsed.has_value() || parsed.value() == 0) return std::nullopt;
            config.duration = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::days{parsed.value()});
        } else if (arg == "--miner0-selfish") {
            config.miner0_selfish = true;
            config.selfish_miner_id = 0;
        } else if (arg == "--miner0-honest") {
            config.miner0_selfish = false;
            config.selfish_miner_id.reset();
        } else if (arg == "--propagation-ms" || arg.starts_with("--propagation-ms=")) {
            const auto value{ReadListArgument(argc, argv, i, arg, "--propagation-ms")};
            if (!value.has_value()) return std::nullopt;

            const auto parsed{ParseBlockPropagationList(value.value())};
            if (!parsed.has_value()) return std::nullopt;
            config.block_propagations = parsed.value();
            propagation_set = true;
        } else if (arg == "--miner0-hashrates" || arg.starts_with("--miner0-hashrates=")) {
            const auto value{ReadListArgument(argc, argv, i, arg, "--miner0-hashrates")};
            if (!value.has_value()) return std::nullopt;

            const auto parsed{ParseMiner0Hashrates(value.value())};
            if (!parsed.has_value()) return std::nullopt;
            config.miner0_hashrates = parsed.value();
        } else if (arg == "--miners" || arg.starts_with("--miners=")) {
            const auto value{ReadListArgument(argc, argv, i, arg, "--miners")};
            if (!value.has_value()) return std::nullopt;

            const auto parsed{ParseMinerHashrates(value.value())};
            if (!parsed.has_value()) return std::nullopt;
            config.miner_hashrates = parsed.value();
            custom_miners_set = true;
        } else if (arg == "--selfish-miner" || arg.starts_with("--selfish-miner=")) {
            const auto value{ReadListArgument(argc, argv, i, arg, "--selfish-miner")};
            if (!value.has_value()) return std::nullopt;

            const size_t miner_count{custom_miners_set ? config.miner_hashrates.size() : DefaultMinerHashrates(config.miner0_hashrates.front()).size()};
            const auto parsed{ParseSelfishMinerId(value.value(), miner_count)};
            if (!parsed.has_value() && !IsNoneValue(value.value())) return std::nullopt;
            config.selfish_miner_id = parsed;
        } else if (arg.starts_with("-")) {
            return std::nullopt;
        } else {
            if (propagation_set) return std::nullopt;

            const auto parsed{ParseBlockPropagationList(JoinArgs(argc, argv, i))};
            if (!parsed.has_value()) return std::nullopt;
            config.block_propagations = parsed.value();
            break;
        }
    }

    if (custom_miners_set && config.miner0_hashrates.size() != 1) return std::nullopt;
    if (custom_miners_set && config.selfish_miner_id.has_value() && config.selfish_miner_id.value() >= config.miner_hashrates.size()) return std::nullopt;

    return config;
}

/** Get the best chain known by any miner. */
std::span<const Block> BestChain(const std::vector<Miner>& miners, std::chrono::milliseconds cur_time)
{
    std::span<const Block> best_chain;

    for (const auto& miner: miners) {
        const auto pub_chain{miner.PublishedChain(cur_time)};
        const bool more_work{pub_chain.size() > best_chain.size()};
        const bool first_seen{pub_chain.size() == best_chain.size() && !pub_chain.empty() && pub_chain.back().arrival < best_chain.back().arrival};
        if (more_work || first_seen) {
            best_chain = pub_chain;
        }
    }

    return best_chain;
}

/** Has any miner published a block that was not yet received by the entirety of the network? */
bool AnyBlockInFlight(const std::vector<Miner>& miners, std::chrono::milliseconds cur_time)
{
    for (const auto& miner: miners) {
        const auto unpublished_blocks{miner.UnpublishedBlocks(cur_time)};
        if (!miner.is_selfish && unpublished_blocks > 0) {
            return true;
        } else if (miner.is_selfish && unpublished_blocks > miner.SelfishBlocks()) {
            return true;
        }
    }
    return false;
}

/** The earliest next block to arrive, if any. */
std::optional<std::chrono::milliseconds> EarliestArrival(const std::vector<Miner>& miners, std::chrono::milliseconds cur_time)
{
    std::optional<std::chrono::milliseconds> earliest_arrival{};
    for (const auto& miner: miners) {
        if (const auto next_arrival = miner.NextArrival(cur_time)) {
            if (earliest_arrival.has_value()) {
                earliest_arrival = std::min(earliest_arrival.value(), next_arrival.value());
            } else {
                earliest_arrival = next_arrival;
            }
        }
    }
    return earliest_arrival;
}

/** Simulate the Bitcoin mining process for a given amount of time with the given miners, each having its
 * own share of network hashrate and block propagation time.
 *
 * The propagation time is a simplification: it is the time before which a miner's block has not reached
 * any other miner and after which it has reached all other miners.
 *
 * The mining process is accurately modeled: we draw the time between the last and next block from an
 * exponential distribution, then draw which miner found this block based on its hashrate and a uniform
 * distribution. Difficulty and network hashrate are assumed to be constant.
 *
 * This assumes today's Bitcoin Core behaviour: a miner will mine on top of its own block immediately and will
 * only switch to a propagated chain if it's longer (again, difficulty is assumed constant). Miners can optionally
 * be set to adopt the "selfish mining" strategy in SetupMiners().
 */
std::vector<MinerStats> RunSimulation(std::chrono::milliseconds duration_time, std::vector<Miner> miners)
{
    // Create a number of miners with a given set of parameters.
    std::random_device rd;
    // Random number generators used to respectively pick the time before the next block interval and
    // pick which miner found the last block.
    RNG block_interval{rd()}, miner_picker{rd()};

    // Absolute time of the next block arrival. Since we are starting from 0, for the first one this is
    // just the block interval itself.
    std::chrono::milliseconds next_block_time{NextBlockInterval(block_interval)};

    std::chrono::milliseconds mean_prop_time{0};
    for (const auto& miner: miners) {
        mean_prop_time += miner.propagation;
    }
    mean_prop_time /= miners.size();
    mean_prop_time = std::max(1ms, mean_prop_time);

    // Run the simulation. As we advance time, we check if a block was found, and if so which miner
    // found it. We also check if any miner needs to reorg once one miner's chain reached it.
    size_t best_chain_size{1};
    for (std::chrono::milliseconds cur_time{0}; cur_time < duration_time; ) {
        // Has a block been found by now? NOTE: `while` and not `if` in the unlikely case that
        // NextBlockInterval() returns 0.
        while (cur_time == next_block_time) {
            Miner& miner{PickFinder(miners, miner_picker)};
            miner.FoundBlock(next_block_time, best_chain_size);
            next_block_time += NextBlockInterval(block_interval);
        }
        assert(cur_time < next_block_time); // Must never miss any as we advance in steps of 1ms.

        // Record the best propagated chain among all miners, and let them all know about it. They
        // might switch to it if it's longer or act upon the information (for instance a selfish miner
        // may selectively reveal some of its private blocks). Among chains of the same size, pick
        // the one which arrived first (matching Bitcoin Core's first-seen rule).
        const auto best_chain{BestChain(miners, cur_time)};
        for (auto& miner: miners) {
            miner.NotifyBestChain(best_chain, cur_time);
        }

        // Record the best chain size as FoundBlock() may decide not to publish a block based on this
        // information.
        best_chain_size = best_chain.size();

        // There is only two events that may change the state of miners (including the selfish ones):
        // a block is found, or a block is received. Instead of iterating through every ms where nothing
        // will happen, cut-through to the next event.
        const auto earliest_arrival{EarliestArrival(miners, cur_time)};
        cur_time = next_block_time;
        if (earliest_arrival.has_value()) {
            if (earliest_arrival.value() < cur_time) {
                cur_time = earliest_arrival.value();
            }
        }
    }

    const auto best_chain{BestChain(miners, duration_time)};
    std::vector<MinerStats> stats;
    for (const auto& miner: miners) {
        stats.emplace_back(MinerStats(miner, best_chain));
    }

    return stats;
}

std::vector<MinerStats> RunSimulationsForScenario(std::chrono::milliseconds duration, unsigned int run_count, std::chrono::milliseconds block_propagation, const std::vector<uint64_t>& hashrates, std::optional<unsigned> selfish_miner_id, unsigned int thread_count, bool quiet)
{
    const auto miners{SetupMiners(block_propagation, hashrates, selfish_miner_id)};
    std::vector<MinerStats> stats_total(miners.size());

    if (!quiet) {
        std::cout << "Running " << run_count << " simulations in parallel using " << thread_count << " threads." << std::endl;
        std::cout << "Block propagation time: " << block_propagation.count() << " ms." << std::endl;
        if (selfish_miner_id.has_value()) {
            std::cout << "Selfish miner: " << selfish_miner_id.value() << "." << std::endl;
        } else {
            std::cout << "Strategy: all miners honest." << std::endl;
        }
    }

    // Run the simulation `SIM_RUNS` times by batches of `thread_count` parallel tasks. Record all stats
    // into `stats_total`.
    unsigned int remaining_tasks{run_count};
    while (remaining_tasks > 0) {
        std::vector<std::future<std::vector<MinerStats>>> sim_futures;
        const auto batch_size{std::min(thread_count, remaining_tasks)};
        for (unsigned int i{0}; i < batch_size; ++i) {
            sim_futures.emplace_back(std::async(std::launch::async, &RunSimulation, duration, miners));
        }
        for (auto& fut: sim_futures) {
            const auto stats{fut.get()};
            assert(stats.size() == stats_total.size());
            for (int j{0}; j < stats.size(); ++j) {
                stats_total[j] += stats[j];
            }
        }
        remaining_tasks -= batch_size;
        if (!quiet) std::cout << '\r' << (run_count - remaining_tasks) * 100 / run_count << "% progress..";
    }
    if (!quiet) std::cout << std::endl;

    return stats_total;
}

void PrintTextResult(std::chrono::milliseconds duration, unsigned int run_count, std::chrono::milliseconds block_propagation, const std::vector<uint64_t>& hashrates, std::optional<unsigned> selfish_miner_id, const std::vector<MinerStats>& stats_total)
{
    const auto miners{SetupMiners(block_propagation, hashrates, selfish_miner_id)};

    // Print the stats for each miner by averaging over all simulation runs.
    const auto days{std::chrono::duration_cast<std::chrono::days>(duration)};
    std::cout << "After running " << run_count << " simulations for " << days << " each, on average:" << std::endl;
    assert(miners.size() == stats_total.size());
    for (size_t i{0}; i < miners.size(); ++i) {
        const auto& miner{miners[i]};
        const auto& stats{stats_total[i]};
        std::cout << "  - Miner " << miner.id << " (" << miner.perc << "% of network hashrate) found " << stats.blocks_found / run_count << " blocks i.e. ";
        std::cout << stats.blocks_share * 100 / run_count << "% of blocks. Stale rate: " << stats.stale_rate * 100 / run_count << "%.";
        if (miner.is_selfish) std::cout << " ('selfish mining' strategy)";
        std::cout << std::endl;
    }
}

void PrintJsonResult(const RunConfig& config, const std::vector<std::vector<uint64_t>>& hashrate_sets, const std::vector<std::vector<MinerStats>>& all_stats)
{
    std::cout << "{\"runs\":" << config.runs
              << ",\"duration_days\":" << std::chrono::duration_cast<std::chrono::days>(config.duration).count()
              << ",\"scenarios\":[";

    size_t scenario_index{0};
    for (const auto& hashrates: hashrate_sets) {
        for (const auto block_propagation: config.block_propagations) {
            const auto& stats_total{all_stats[scenario_index]};
            if (scenario_index > 0) std::cout << ',';

            std::cout << "{\"propagation_ms\":" << block_propagation.count() << ",\"hashrates\":[";
            for (size_t i{0}; i < hashrates.size(); ++i) {
                if (i > 0) std::cout << ',';
                std::cout << hashrates[i];
            }
            std::cout << "],\"selfish_miner\":";
            if (config.selfish_miner_id.has_value()) {
                std::cout << config.selfish_miner_id.value();
            } else {
                std::cout << "null";
            }
            std::cout << ",\"miners\":[";

            for (size_t i{0}; i < hashrates.size(); ++i) {
                if (i > 0) std::cout << ',';
                const auto& stats{stats_total[i]};
                std::cout << "{\"id\":" << i
                          << ",\"hashrate\":" << hashrates[i]
                          << ",\"selfish\":" << (config.selfish_miner_id.has_value() && config.selfish_miner_id.value() == i ? "true" : "false")
                          << ",\"accepted_blocks\":" << static_cast<double>(stats.blocks_found) / config.runs
                          << ",\"stale_blocks\":" << static_cast<double>(stats.stale_blocks) / config.runs
                          << ",\"block_share_pct\":" << stats.blocks_share * 100 / config.runs
                          << ",\"stale_per_accepted_pct\":" << stats.stale_rate * 100 / config.runs
                          << ",\"stale_fraction_pct\":" << stats.stale_fraction * 100 / config.runs
                          << '}';
            }
            std::cout << "]}";
            ++scenario_index;
        }
    }
    std::cout << "]}" << std::endl;
}

std::vector<std::vector<uint64_t>> GetHashrateSets(const RunConfig& config)
{
    if (!config.miner_hashrates.empty()) return {config.miner_hashrates};

    std::vector<std::vector<uint64_t>> hashrate_sets;
    hashrate_sets.reserve(config.miner0_hashrates.size());
    for (const auto miner0_hashrate: config.miner0_hashrates) {
        hashrate_sets.emplace_back(DefaultMinerHashrates(miner0_hashrate));
    }
    return hashrate_sets;
}

/** Run the simulation SIM_RUNS times for SIM_DURATION with the network configuration defined in SetupMiners(). */
int main(int argc, char* argv[])
{
    if (argc == 2 && (std::string_view{argv[1]} == "-h" || std::string_view{argv[1]} == "--help")) {
        PrintUsage(argv[0]);
        return 0;
    }

    const auto config{ParseRunConfig(argc, argv)};
    if (!config.has_value()) {
        PrintUsage(argv[0]);
        return 1;
    }

    const auto thread_count{std::max(1u, std::thread::hardware_concurrency())};
    const auto hashrate_sets{GetHashrateSets(*config)};
    std::vector<std::vector<MinerStats>> all_stats;
    all_stats.reserve(hashrate_sets.size() * config->block_propagations.size());

    for (const auto& hashrates: hashrate_sets) {
        for (const auto block_propagation: config->block_propagations) {
            if (!config->json && !all_stats.empty()) std::cout << std::endl;

            auto stats{RunSimulationsForScenario(config->duration, config->runs, block_propagation, hashrates, config->selfish_miner_id, thread_count, config->json)};
            if (!config->json) {
                PrintTextResult(config->duration, config->runs, block_propagation, hashrates, config->selfish_miner_id, stats);
            }
            all_stats.emplace_back(std::move(stats));
        }
    }

    if (config->json) {
        PrintJsonResult(*config, hashrate_sets, all_stats);
    }

    return 0;
}
