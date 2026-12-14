"""Local inference. All sessions share the same 16 kHz mono input format."""
from pathlib import Path

from pywhispercpp.model import Model
import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parent / "models"
LANGUAGES = ("hi", "ta", "te", "kn", "ml", "en")
RATE = 16000
FRAME = 512


def onnx(name):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    return ort.InferenceSession(str(ROOT / name), options, providers=["CPUExecutionProvider"])


class SpeechDetector:
    def __init__(self):
        self.model = onnx("vad.onnx")
        self.rate = np.array(RATE, dtype=np.int64)
        self.reset()

    def reset(self):
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context = np.zeros(64, dtype=np.float32)

    def __call__(self, frame):
        samples = np.concatenate((self.context, frame))
        self.context = frame[-64:]
        probability, self.state = self.model.run(
            None, {"input": samples[None, :], "state": self.state, "sr": self.rate}
        )
        return probability.item() >= 0.5


INDIAN = frozenset(LANGUAGES) - {"en"}
# Clips this short carry little acoustic evidence, so the recent language may break a tie.
SHORT_CLIP = RATE * 3
MAX_VOCABULARY = 256


def select_language(scores, context=None, short=False):
    """Returns (language to decode with, label). The label is "und" unless the evidence is clear."""
    first, second = sorted(LANGUAGES, key=scores.get, reverse=True)[:2]
    # Keep an uncertain guess out of the English-only filter.
    if scores[first] >= 0.25 and scores[first] - scores[second] >= 0.1:
        return first, first
    pair = (first, second)
    if short and context in pair and context in INDIAN:
        # Two weak signals agree. Never promote to English: that label hides the caption.
        return context, context if context == first else "und"
    # Mixed Indian and English speech: translating keeps the Indian-language words.
    return next((code for code in pair if code in INDIAN), first), "und"


def vocabulary_prompt(text):
    """Optional names and terms to bias decoding. Never logged."""
    if not text or not text.strip():
        return None
    if len(text) > MAX_VOCABULARY:
        raise ValueError("Vocabulary is too long")
    return text.strip()


class Interpreter:
    def __init__(self, language, low_power=False, vocabulary=None):
        self.language = language
        self.context = None
        path = ROOT / "large-q5.bin"
        if not path.is_file():
            raise FileNotFoundError(path)
        # The binding rejects initial_prompt=None.
        prompt = {"initial_prompt": vocabulary} if vocabulary else {}
        self.model = Model(str(path), n_threads=1 if low_power else 2, redirect_whispercpp_logs_to=None,
                           no_context=True, single_segment=True, print_progress=False,
                           print_realtime=False, print_timestamps=False, temperature_inc=0.0,
                           greedy={"best_of": 1}, context_params={"use_gpu": True, "flash_attn": True}, **prompt)

    def decode(self, samples, language, translate, english_output=False):
        result = self.model.transcribe(samples, language=language, translate=translate, extract_probability=english_output)
        if english_output:
            # Whisper's token score is a review cue, not a calibrated translation accuracy.
            score = getattr(result[0], "probability", None) if len(result) == 1 else None
            self.confidence = score if score is not None and 0 <= score <= 1 else None
        return " ".join(segment.text.strip() for segment in result).strip()

    def recognize(self, samples, final, late=lambda: False):
        """Yields (label, original, english, final). original is None when it was skipped to catch up."""
        language = label = self.language
        if language == "auto":
            _, scores = self.model.auto_detect_language(samples)
            language, label = select_language(scores, self.context, len(samples) < SHORT_CLIP)
            if final and label != "und":
                self.context = label
        english = self.decode(samples, language, language != "en", english_output=True)
        if language == "en":
            yield label, english, english, final
        else:
            yield label, "", english, False
            if final:
                yield label, None if late() else self.decode(samples, language, False), english, True


class Speakers:
    """Approximate single-speaker turns using session-local WeSpeaker embeddings."""
    MIN_SECONDS = 1.5
    MIN_SIMILARITY = 0.48
    MAX_SPEAKERS = 8

    def __init__(self):
        import kaldi_native_fbank as kaldi
        self.kaldi = kaldi
        self.model = onnx("speaker.onnx")
        self.options = kaldi.FbankOptions()
        self.options.frame_opts.dither = 0
        self.options.mel_opts.num_bins = 80
        self.centers = []

    def label(self, samples):
        if len(samples) < RATE * self.MIN_SECONDS:
            return None
        features = self.kaldi.OnlineFbank(self.options)
        features.accept_waveform(RATE, (samples * 32768).tolist())
        frames = np.stack([features.get_frame(i) for i in range(features.num_frames_ready)])
        frames -= frames.mean(axis=0)
        vector = self.model.run(None, {"input_features": frames[None]})[0][0]
        vector /= max(np.linalg.norm(vector), 1e-8)
        scores = [float(center @ vector) for center in self.centers]
        if scores and max(scores) >= self.MIN_SIMILARITY:
            index = int(np.argmax(scores))
            center = self.centers[index] + vector
            self.centers[index] = center / np.linalg.norm(center)
        elif len(self.centers) < self.MAX_SPEAKERS:
            index = len(self.centers)
            self.centers.append(vector)
        else:
            return None
        return f"Speaker {index + 1}"
