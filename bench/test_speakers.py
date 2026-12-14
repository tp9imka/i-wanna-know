import unittest
from bench.speakers import score


class ScoreTests(unittest.TestCase):
    def test_maps_labels_once_and_excludes_silence_and_overlap(self):
        refs = [{"A"}, {"A"}, {"B"}, {"B"}, {"A", "B"}, set()]
        metrics = score(refs, ["2", None, "1", "2", "1", "1"])
        self.assertEqual(metrics, {"correctMs": 20, "wrongMs": 10, "unassignedMs": 10,
                                   "singleSpeakerMs": 40})

    def test_empty_reference_does_not_score(self):
        with self.assertRaises(ValueError):
            score([set()], [None])

    def test_one_label_cannot_take_credit_for_two_speakers(self):
        metrics = score([{"A"}, {"B"}], ["1", "1"])
        self.assertEqual(metrics["correctMs"], 10)
        self.assertEqual(metrics["wrongMs"], 10)
