import unittest
from speaker_turns import FRAME_BYTES, FRAME_MS, MAX_FRAMES, turns


def simulate(labels):
    return list(turns((bytes(FRAME_BYTES), label) for label in labels))


class TestTurns(unittest.TestCase):
    def test_handoff_without_pause_preserves_audio_and_draft_id(self):
        rows = simulate([1] * 18 + [2] * 8)
        final = [(start, end, name) for start, end, _, done, name in rows if done]
        self.assertEqual(final, [(0, 18 * FRAME_MS, "Speaker 1"), (18 * FRAME_MS, 26 * FRAME_MS, "Speaker 2")])
        self.assertFalse(rows[0][3])
        self.assertEqual(rows[0][0], final[0][0])
        self.assertEqual(sum(len(audio) for _, _, audio, done, _ in rows if done), 26 * FRAME_BYTES // 2)

    def test_brief_interruption_and_flicker_do_not_split_turn(self):
        final = [r for r in simulate([1] * 8 + [2, 3, 2, 3] + [1] * 9) if r[3]]
        self.assertEqual([r[-1] for r in final], ["Speaker 1"])

    def test_overlap_and_silence_do_not_invent_a_speaker(self):
        self.assertFalse(simulate([None] * 40))
        self.assertIsNone(simulate([0] * 10)[-1][-1])

    def test_silence_closes_turn_and_eof_flushes_short_reply(self):
        rows = simulate([1] * 7 + [None] * 12 + [2] * 5)
        self.assertEqual([(row[1], row[-1]) for row in rows], [(560, "Speaker 1"), (1920, "Speaker 2")])

    def test_long_turn_is_bounded(self):
        rows = simulate([3] * (MAX_FRAMES + 8))
        self.assertEqual([r[1] for r in rows if r[3]], [MAX_FRAMES * FRAME_MS, (MAX_FRAMES + 8) * FRAME_MS])

    def test_short_unstable_head_keeps_its_audio(self):
        rows = simulate([1, 1] + [2] * 10)
        self.assertEqual(rows[-1][0], 0)
        self.assertEqual(rows[-1][-1], "Speaker 2")

    def test_quiet_speech_is_kept_without_claiming_a_speaker(self):
        from speaker_turns import with_voice
        raw = [(bytes(FRAME_BYTES), None)] * 6
        rows = list(turns(with_voice(raw, lambda samples: True)))
        self.assertEqual(len(rows), 1)
        self.assertIsNone(rows[0][-1])

    def test_speaker_failure_preserves_queued_and_future_audio(self):
        import io
        from unittest.mock import Mock, patch
        from speaker_turns import frames
        audio = bytes(range(256)) * 41 + bytes(12)
        process = Mock()
        process.stdin.write.side_effect = [3200, BrokenPipeError()]
        process.stdout.readline.return_value = b"[]\n"
        with patch("speaker_turns.select", return_value=([process.stdout], [], [])):
            rows = list(frames(io.BytesIO(audio), process, detector=lambda samples: True))
        self.assertEqual(b"".join(row[0] for row in rows), audio)
        self.assertEqual({label for _, label in rows}, {0})
