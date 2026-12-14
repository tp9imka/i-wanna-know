import io
import os
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from listen import END_SILENCE, FIRST_PREVIEW, FRAME, MAX_FRAMES, MIN_VOICE, phrases
from models import Interpreter, LANGUAGES, SpeechDetector, select_language


def events(voices):
    detector = Mock(side_effect=voices)
    pcm = io.BytesIO(bytes(len(voices) * FRAME * 2))
    return list(phrases(pcm, detector)), detector


class EngineTests(unittest.TestCase):
    def test_real_detector_does_not_decode_silence(self):
        self.assertEqual(list(phrases(io.BytesIO(bytes(64000)), SpeechDetector())), [])

    def test_preview_and_final_have_stable_id(self):
        rows, _ = events([True] * FIRST_PREVIEW)
        self.assertEqual([(i, end, final) for i, end, _, final in rows],
                         [(0, FIRST_PREVIEW, False), (0, FIRST_PREVIEW, True)])

    def test_no_extra_preview_during_trailing_silence(self):
        rows, _ = events([True] * (FIRST_PREVIEW - 1) + [False] * END_SILENCE)
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0][-1])

    def test_loud_to_quiet_resets_detector_and_preserves_time(self):
        rows, detector = events([True] * MIN_VOICE + [False] * END_SILENCE + [True] * MIN_VOICE)
        detector.reset.assert_called_once()
        self.assertEqual([row[0] for row in rows], [0, MIN_VOICE + END_SILENCE])

    def test_overloaded_pipe_keeps_finals_and_sheds_previews(self):
        from listen import should_decode
        read, write = os.pipe()
        with os.fdopen(read, "rb") as stream, os.fdopen(write, "wb", buffering=0) as sink:
            self.assertTrue(should_decode(stream, False))
            sink.write(bytes(16384))
            self.assertFalse(should_decode(stream, False))
            self.assertTrue(should_decode(stream, True))

    def test_bound_continuous_speech_and_ignore_clicks(self):
        rows, _ = events([True] * (MAX_FRAMES + MIN_VOICE - 1))
        self.assertEqual([row[1] for row in rows if row[-1]], [MAX_FRAMES])

    def test_ambiguous_and_unsupported_speech_dont_get_hidden(self):
        scores = dict.fromkeys(LANGUAGES, 0.0)
        scores.update(en=0.39, hi=0.36)
        self.assertEqual(select_language(scores), ("en", "und"))
        scores.update(en=0.1, hi=0.02, fr=0.88)
        self.assertEqual(select_language(scores)[1], "und")
        scores.update(kn=0.81, fr=0.0)
        self.assertEqual(select_language(scores), ("kn", "kn"))

    def test_translation_precedes_source_and_language_lock_avoids_detection(self):
        interpreter = Interpreter.__new__(Interpreter)
        interpreter.language = "hi"
        interpreter.model = Mock()
        interpreter.model.transcribe.side_effect = [
            [SimpleNamespace(text="Hello")], [SimpleNamespace(text="नमस्ते")]]
        revisions = interpreter.recognize(None, True)
        self.assertEqual(next(revisions), ("hi", "", "Hello", False))
        self.assertEqual(interpreter.model.transcribe.call_count, 1)
        self.assertEqual(next(revisions), ("hi", "नमस्ते", "Hello", True))
        interpreter.model.auto_detect_language.assert_not_called()
