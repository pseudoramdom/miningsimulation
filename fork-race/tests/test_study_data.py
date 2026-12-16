import csv
import hashlib
import json
from pathlib import Path
from statistics import mean
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from study_data import RESULTS, study_data


class PublishedStudyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = json.loads(json.dumps(study_data(), allow_nan=False))

    def test_model_sources_match_archived_study(self):
        for line in (RESULTS / "sources.sha256").read_text().splitlines():
            digest, path = line.split("  ")
            self.assertEqual(hashlib.sha256((ROOT.parent / path).read_bytes()).hexdigest(), digest, path)

    def test_paired_values_and_units(self):
        with (RESULTS / "main-seeds.csv").open(newline="") as source:
            seeds = list(csv.DictReader(source))
        for rule in ("strict", "tie", "open"):
            batches = [r for r in seeds if r["name"] == f"horizon-{rule}-6"]
            self.assertEqual(len(batches), 20)
            for m in ("D", "M"):
                gap = self.data["reference"][rule][m]
                for mode in ("off", "headers", "downloads"):
                    self.assertAlmostEqual(gap[mode], mean(float(r[f"{mode}_{m}"]) for r in batches))
                self.assertAlmostEqual(gap["delta"]["mean"], gap["downloads"] - gap["headers"], places=13)
                grid = self.data["grid"][rule][m]
                self.assertEqual([point["pct"] for point in grid], list(range(26, 53)))
        roots = self.data["thresholds"]
        self.assertIsNone(roots["strict"]["D"]["hash"])
        self.assertLess(roots["strict"]["M"]["hash"]["shift"]["high"], 0)
        self.assertAlmostEqual(roots["open"]["D"]["hash"]["shift"]["mean"], 0.00677, places=5)
        self.assertAlmostEqual(roots["open"]["M"]["reward"]["downloads"]["mean"], 1.11825, places=5)

    def test_distinguish_direct_counts_from_conditional_estimates(self):
        strict, slow = self.data["delays"]["strict"]
        self.assertEqual((strict["ms"], slow["ms"]), (1000, 5000))
        self.assertEqual(strict["counts"], {"D": 0, "M": 1})
        self.assertGreater(strict["D"]["low"], 0)
        self.assertEqual(self.data["delays"]["open"][1]["counts"]["D"], 117)

    def test_preserve_missing_intervals_and_observed_zeroes(self):
        network = {r["name"]: r["D"] for r in self.data["network"]}
        self.assertTrue(network["complete"]["zero"])
        self.assertIsNone(network["complete"]["high"])
        self.assertFalse(network["tree"]["zero"])
        self.assertIsNone(network["tree"]["low"])
        self.assertGreater(network["line"]["low"], 0)
        timings = {(r["submit"], r["job"]): r["D"] for r in self.data["equal"]}
        self.assertAlmostEqual(timings[0, 0]["mean"] * 1e6, 133.8, places=1)
        self.assertIsNone(timings[500, 500]["low"])


if __name__ == "__main__":
    unittest.main()
