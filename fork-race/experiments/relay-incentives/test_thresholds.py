import unittest

from thresholds import hash_threshold, reward_threshold


class ThresholdTests(unittest.TestCase):
    def test_interpolate_matched_curves(self):
        grid = [30, 31, 32]
        headers = [[x - 31 + i / 100 for x in grid] for i in range(-5, 6)]
        downloads = [[y + 0.001 + i / 100000 for y in row] for i, row in enumerate(headers)]
        result = hash_threshold(grid, headers, downloads)
        self.assertEqual(result, hash_threshold(grid, headers, downloads))
        self.assertEqual(result["status"], "ok")
        self.assertAlmostEqual(result["headers"], 31)
        self.assertAlmostEqual(result["shift"], 0.00105)
        self.assertGreater(result["headers_high"] - result["headers_low"], 0.01)
        self.assertGreater(result["shift_low"], 0.00099)
        self.assertLess(result["shift_high"], 0.00111)

    def test_reward_uses_ratio_of_means(self):
        result = reward_threshold([-1, -2] * 6, [-1, -1] * 6, [1, 3] * 6, [1, 2] * 6)
        self.assertAlmostEqual(result["headers"], 1.75)
        self.assertAlmostEqual(result["downloads"], 1 + 2 / 3)
        self.assertAlmostEqual(result["shift"], 1 / 12)
        self.assertEqual(result["valid_draws"], result["draws"])

    def test_absent_or_ambiguous_crossing(self):
        for curve in ([-3, -2, -1], [0, 0, 0], [-1, 1, -1], [1, 0, -1]):
            result = hash_threshold([20, 30, 40], [curve] * 5, [[-1, 0, 1]] * 5, draws=100)
            self.assertEqual(result["status"], "unbracketed")
            self.assertIsNone(result["shift"])
            self.assertEqual(result["downloads"], 30)
        result = reward_threshold([-1] * 5, [-1] * 5, [0] * 5, [1] * 5)
        self.assertIsNone(result["headers"])

    def test_sparse_or_unstable_estimates(self):
        for h in ([0.0] * 10, [1.0] + [0.0] * 9, [0.1] * 10):
            result = reward_threshold(h, [0] * 10, [1] * 10, [1] * 10)
            self.assertEqual(result["status"], "uncertain")
            self.assertIsNone(result["shift_low"])
        result = hash_threshold([30, 31], [[-1, 1]] * 5 + [[0.9, 2]] * 5, [[-1, 1]] * 10)
        self.assertLess(result["valid_draws"], 0.975 * result["draws"])
        self.assertEqual(result["status"], "uncertain")
        self.assertIsNone(result["headers_high"])

    def test_reject_misaligned_seeds_or_grid(self):
        with self.assertRaises(ValueError):
            hash_threshold([10, 11], [[1, 2]], [[3]])
        with self.assertRaises(ValueError):
            hash_threshold([11, 11], [[1, 2]], [[1, 2]])
        with self.assertRaises(ValueError):
            reward_threshold([1, 1], [1], [1, 1], [1])
