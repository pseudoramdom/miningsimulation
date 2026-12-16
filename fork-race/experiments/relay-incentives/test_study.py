import csv
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from study import HERE, ROOT, case, command, estimate


class SamplerTests(unittest.TestCase):
    def test_natural_draws_match_production_comparisons(self):
        with tempfile.TemporaryDirectory() as tmp:
            cli = Path(tmp) / "fork-race"
            sample = Path(tmp) / "sample"
            for source, binary in [(ROOT / "fork_race.cpp", cli), (HERE / "sample.cpp", sample)]:
                subprocess.run(["c++", "-std=c++20", str(source), "-o", str(binary)], check=True)
            opts = case("test", method="direct", fetch=60000, draws=2000,
                        first_seen="a", tie_policy="own-block-first", submit_delay_ms=90, block_reward=1.5)
            cmd = command(sample, opts, 71092)
            output = subprocess.check_output(cmd, text=True)
            records = csv.DictReader(output.splitlines())
            expected = json.loads(subprocess.check_output([cli, "--json", *cmd[2:]]))
            mapping = {"delta": "added_persistence_incentive_blocks_vs_headers",
                       "switch": "blocks_minus_headers_honest", "stay": "blocks_minus_headers_persist",
                       "off": "persist_minus_honest_off", "headers": "persist_minus_honest_headers",
                       "downloads": "persist_minus_honest_blocks"}
            comparisons = {r["name"]: r for r in expected["comparisons"]}
            checked = 0
            for r in records:
                if r["metric"] not in ("D", "M"):
                    continue
                name = mapping[r["comparison"]]
                metric = "target_value_difference" if r["metric"] == "D" else "marginal_share_incentive"
                ref = comparisons[name][metric]
                self.assertAlmostEqual(float(r["mean"]), ref["mean"])
                self.assertEqual(int(r["positive"]), ref["positive_trials"])
                self.assertEqual(int(r["negative"]), ref["negative_trials"])
                checked += 1
            self.assertEqual(checked, 12)

    def test_concentration_and_binomial_limits(self):
        row = dict(mean=0, positive=0, negative=0, up=0, down=0, mass=0, squared=0, largest=0)
        direct = estimate(case("a", method="direct"), [row] * 20)
        self.assertIsNone(direct["low"])
        self.assertGreater(direct["freq_high"], 0)
        rows = [dict(row, positive=100, mean=1e-6, up=1e-6, squared=1e-5, largest=0.003)] * 19
        rows.append(dict(row, positive=1, up=0.0004, mean=0.0004, squared=4, largest=2))
        weighted = estimate(case("b"), rows)
        self.assertIsNone(weighted["freq_high"])
        self.assertIsNone(weighted["high"])
        self.assertLess(weighted["effective"], 2)


if __name__ == "__main__":
    unittest.main()
