from contextlib import redirect_stdout
import io
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from listen import END_SILENCE, FIRST_PREVIEW, FRAME, MAX_FRAMES, MIN_VOICE, phrases
import models
from models import Interpreter, LANGUAGES, SHORT_CLIP, SpeechDetector, select_language, vocabulary_prompt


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
        # Mixed speech stays visible and is translated from the Indian language, not transcribed as English.
        self.assertEqual(select_language(scores), ("hi", "und"))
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


def scores(**values):
    result = dict.fromkeys(LANGUAGES, 0.0)
    result.update(values)
    return result


def interpreter(language="auto"):
    engine = Interpreter.__new__(Interpreter)
    engine.language, engine.context, engine.model = language, None, Mock()
    engine.model.transcribe.side_effect = lambda samples, language, translate, extract_probability: [SimpleNamespace(text=f"{language}:{translate}")]
    return engine


SHORT, LONG = [0.0] * (SHORT_CLIP - 1), [0.0] * SHORT_CLIP
MIXED = scores(en=0.40, hi=0.35)


class LanguageContextTests(unittest.TestCase):
    def test_short_ambiguous_clip_follows_recent_indian_language_cautiously(self):
        self.assertEqual(select_language(scores(hi=0.40, en=0.35), "hi", short=True), ("hi", "hi"))
        # Context breaks the tie for decoding but cannot overrule the clip's own top guess in the label.
        self.assertEqual(select_language(scores(ta=0.40, hi=0.35), "hi", short=True), ("hi", "und"))
        self.assertEqual(select_language(MIXED, "hi", short=True), ("hi", "und"))
        # Context outside the clip's top two, or a long clip, is ignored.
        self.assertEqual(select_language(scores(ta=0.40, te=0.35), "hi", short=True), ("ta", "und"))
        self.assertEqual(select_language(scores(ta=0.40, hi=0.35), "hi", short=False), ("ta", "und"))

    def test_english_context_never_hides_uncertain_mixed_speech(self):
        self.assertEqual(select_language(MIXED, "en", short=True), ("hi", "und"))
        self.assertEqual(select_language(scores(en=0.40, kn=0.38), "en", short=True), ("kn", "und"))
        self.assertEqual(select_language(scores(en=0.80, hi=0.10), "hi", short=True), ("en", "en"))

    def test_context_follows_confident_finals_and_switches(self):
        engine = interpreter()
        engine.model.auto_detect_language.side_effect = [
            (None, scores(hi=0.9)),  # confident Hindi preview: no context yet
            (None, scores(hi=0.9)),  # confident Hindi final
            (None, MIXED),           # short mixed clip leans on Hindi
            (None, scores(en=0.9)),  # speaker switches to English
            (None, MIXED),           # short mixed clip after English: still visible
        ]
        list(engine.recognize(SHORT, False))
        self.assertIsNone(engine.context)
        list(engine.recognize(SHORT, True))
        self.assertEqual(engine.context, "hi")
        rows = list(engine.recognize(SHORT, True))
        self.assertEqual([row[0] for row in rows], ["und", "und"])
        self.assertEqual(rows[0][2], "hi:True")
        self.assertEqual(engine.context, "hi")
        self.assertEqual(list(engine.recognize(LONG, True)), [("en", "en:False", "en:False", True)])
        self.assertEqual(engine.context, "en")
        rows = list(engine.recognize(SHORT, True))
        self.assertEqual((rows[-1][0], rows[-1][2]), ("und", "hi:True"))

    def test_late_final_skips_original_pass_honestly(self):
        engine = interpreter("hi")
        rows = list(engine.recognize(LONG, True, late=lambda: True))
        self.assertEqual(rows[-1], ("hi", None, "hi:True", True))
        self.assertEqual(engine.model.transcribe.call_count, 1)


def segments(engine, events, **kwargs):
    out = io.StringIO()
    with redirect_stdout(out):
        from listen import transcribe
        transcribe(engine, events, **kwargs)
    return [json.loads(line) for line in out.getvalue().splitlines()]


class ConfidenceTests(unittest.TestCase):
    def test_confidence_comes_from_english_only(self):
        engine = interpreter("hi")
        engine.model.transcribe.side_effect = [
            [SimpleNamespace(text="Hello", probability=.42)],
            [SimpleNamespace(text="नमस्ते", probability=.99)]]
        rows = segments(engine, [(0, 900, LONG, True, None)], stream=io.BytesIO())
        self.assertEqual([row["confidence"] for row in rows], [.42, .42])


class LowPowerTests(unittest.TestCase):
    def backlog(self, size):
        read, write = os.pipe()
        os.write(write, bytes(size))
        stream = os.fdopen(read, "rb")
        self.addCleanup(stream.close)
        self.addCleanup(os.close, write)
        return stream

    def test_low_power_sheds_previews_early(self):
        stream = self.backlog(12000)  # between the low-power and normal preview limits
        events = [(0, 900, LONG, False, None), (0, 1500, LONG, True, None)]
        normal = segments(interpreter("ta"), events, stream=stream)
        self.assertEqual([(s["final"], s["original"]) for s in normal],
                         [(False, ""), (False, ""), (True, "ta:False")])
        low = segments(interpreter("ta"), events, low_power=True, stream=stream)
        self.assertEqual([(s["final"], s["original"]) for s in low], [(False, ""), (True, "ta:False")])
        self.assertFalse(any("originalSkipped" in s for s in normal + low))

    def test_overloaded_low_power_marks_missing_original(self):
        events = [(0, 1500, LONG, True, None)]
        normal = segments(interpreter("ta"), events, stream=self.backlog(20000))
        self.assertEqual(normal[-1]["original"], "ta:False")
        low = segments(interpreter("ta"), events, low_power=True, stream=self.backlog(20000))
        self.assertEqual([(s["final"], s["original"], s["english"]) for s in low],
                         [(False, "", "ta:True"), (True, "", "ta:True")])
        self.assertNotIn("originalSkipped", low[0])
        self.assertIs(low[1]["originalSkipped"], True)

    def test_low_power_keeps_original_when_caught_up(self):
        stream = self.backlog(0)
        low = segments(interpreter("ta"), [(0, 1500, LONG, True, None)], low_power=True, stream=stream)
        self.assertEqual(low[-1]["original"], "ta:False")
        self.assertNotIn("originalSkipped", low[-1])

    def test_english_needs_one_pass_in_low_power(self):
        engine = interpreter("en")
        low = segments(engine, [(0, 1500, LONG, True, None)], low_power=True, stream=self.backlog(20000))
        self.assertEqual(low, [dict(type="segment", id="0", startMs=0, endMs=1500, language="en",
                                    original="en:False", english="en:False", final=True)])


class VocabularyTests(unittest.TestCase):
    def test_bounds(self):
        self.assertIsNone(vocabulary_prompt(None))
        self.assertIsNone(vocabulary_prompt("  "))
        self.assertEqual(vocabulary_prompt(" Ramesh, Kubernetes "), "Ramesh, Kubernetes")
        self.assertEqual(len(vocabulary_prompt("a" * 256)), 256)
        with self.assertRaises(ValueError):
            vocabulary_prompt("a" * 257)

    def test_prompt_and_low_power_reach_whisper(self):
        from pywhispercpp.model import Model as Real
        import _pywhispercpp as pw
        with tempfile.TemporaryDirectory() as root, patch.object(models, "ROOT", models.Path(root)), \
                patch.object(models, "Model") as model:
            (models.Path(root) / "large-q5.bin").touch()
            for args, prompt, threads in ((("auto", True, "Ramesh"), "Ramesh", 1), (("auto", True), None, 1),
                                          (("auto",), None, 2)):
                Interpreter(*args)
                kwargs = dict(model.call_args.kwargs)
                self.assertEqual(kwargs.get("initial_prompt"), prompt)
                self.assertEqual(kwargs["n_threads"], threads)
                # The real binding must accept every param we pass (it rejects initial_prompt=None).
                real = Real.__new__(Real)
                real._ctx = None
                real._params = pw.whisper_full_default_params(pw.whisper_sampling_strategy.WHISPER_SAMPLING_GREEDY)
                kwargs.pop("redirect_whispercpp_logs_to"), kwargs.pop("context_params")
                real._set_params(kwargs)

    def test_engine_takes_vocabulary_from_environment_only_and_drops_it(self):
        import listen
        secret = "VOCAB_SENTINEL"
        err = io.StringIO()
        with patch.dict(os.environ, {"IWK_VOCABULARY": secret}), patch.object(listen, "Interpreter") as engine, \
                patch.object(listen, "SpeechDetector"), patch.object(listen, "transcribe"), \
                patch("sys.stderr", err), redirect_stdout(io.StringIO()):
            listen.listen(SimpleNamespace(language="auto", speakers=False, low_power=True))
            self.assertNotIn("IWK_VOCABULARY", os.environ)
        engine.assert_called_once_with("auto", True, secret)
        with patch.dict(os.environ, {"IWK_VOCABULARY": "x" * 257}), patch.object(listen, "Interpreter") as engine, \
                patch.object(listen, "SpeechDetector"), patch.object(listen, "transcribe"), \
                patch("sys.stderr", err), redirect_stdout(io.StringIO()):
            listen.listen(SimpleNamespace(language="auto", speakers=False, low_power=False))
        engine.assert_called_once_with("auto", False, None)
        self.assertNotIn("x" * 20, err.getvalue())
