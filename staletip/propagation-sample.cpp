#include <array>
#include <cmath>
#include <iomanip>
#include <iostream>
#include <thread>
#include <vector>

#include "../simulation.h"

namespace {
constexpr std::array SHARES{40, 19, 12, 11, 8, 5, 3, 1, 1};
constexpr auto DURATION = std::chrono::days{365};
constexpr unsigned RUNS = 1000;

struct Estimate {
    double sum{0};
    double squares{0};

    void Add(double value)
    {
        sum += value;
        squares += value * value;
    }

    void Print() const
    {
        const double mean = sum / RUNS;
        const double variance = (squares - sum * mean) / (RUNS - 1);
        std::cout << "[" << mean << ", " << 1.96 * std::sqrt(variance / RUNS) << "]";
    }
};

void Sample(std::chrono::milliseconds delay)
{
    std::vector<Miner> miners;
    for (unsigned i = 0; i < SHARES.size(); ++i) miners.emplace_back(i, SHARES[i], delay);

    // Reduce in seed order so floating-point results do not depend on scheduling.
    std::array<std::vector<MinerStats>, RUNS> years;
    const unsigned count = std::clamp(std::thread::hardware_concurrency(), 1u, 4u);
    std::vector<std::thread> threads;
    for (unsigned worker = 0; worker < count; ++worker) {
        threads.emplace_back([&, worker] {
            for (unsigned run = worker; run < RUNS; run += count) {
                const uint64_t seed = delay.count() * RUNS + run;
                years[run] = RunSimulation(DURATION, miners, seed);
            }
        });
    }
    for (auto& thread : threads) thread.join();

    Estimate network;
    std::array<Estimate, SHARES.size()> stale, revenue;
    for (const auto& year : years) {
        // Weight by known hashrate to isolate propagation losses from discovery luck.
        double rate = 0;
        for (unsigned i = 0; i < SHARES.size(); ++i) rate += year[i].stale_rate * SHARES[i] / 100;
        network.Add(rate);
        for (unsigned i = 0; i < SHARES.size(); ++i) {
            stale[i].Add(year[i].stale_rate);
            revenue[i].Add((rate - year[i].stale_rate) / (1 - rate));
        }
    }

    std::cout << "    {\n      \"ms\": " << delay.count() << ",\n      \"network\": ";
    network.Print();
    const auto print_series = [](const auto& values) {
        std::cout << "[";
        for (unsigned i = 0; i < values.size(); ++i) {
            if (i) std::cout << ", ";
            values[i].Print();
        }
        std::cout << "]";
    };
    std::cout << ",\n      \"stale\": ";
    print_series(stale);
    std::cout << ",\n      \"revenue\": ";
    print_series(revenue);
    std::cout << "\n    }";
}
} // namespace

int main()
{
    std::cout << std::fixed << std::setprecision(9) << "{\n  \"shares\": [";
    for (unsigned i = 0; i < SHARES.size(); ++i) {
        if (i) std::cout << ", ";
        std::cout << SHARES[i];
    }
    std::cout << "],\n  \"runs\": " << RUNS << ",\n  \"days\": " << DURATION.count() << ",\n  \"samples\": [\n";
    constexpr std::array delays{100ms, 500ms, 1000ms, 5000ms, 10000ms, 20000ms};
    for (auto delay : delays) {
        if (delay != delays.front()) std::cout << ",\n";
        Sample(delay);
    }
    std::cout << "\n  ]\n}\n";
}
