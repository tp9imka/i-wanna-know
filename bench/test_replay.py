#!/usr/bin/env python3
"""Smoke tests for bench/replay.py against a temp fake offline translator.

Run from repo root:  python3 -m unittest bench.test_replay -v
(or: python3 bench/test_replay.py)

Stdlib only.  The fake engine emits sentinel transcript text so tests can
assert replay.py never leaks it into its report.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import textwrap
import unittest
import wave
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
REPLAY = REPO_ROOT / "bench" / "replay.py"
SECRET = "SECRET_TRANSCRIPT_SENTINEL"

FAKE_ENGINE = textwrap.dedent(
    f"""\
    #!{sys.executable}
    import json, os, sys
    print(json.dumps({{"type": "ready"}}), flush=True)
    end_ms = 0
    while True:
        buf = b""
        while len(buf) < 3200:
            part = os.read(0, 3200 - len(buf))
            if not part:
                break
            buf += part
        if not buf:
            break
        end_ms += 100
        seg = {{"type": "segment", "id": f"s{{end_ms}}", "startMs": end_ms - 100,
               "endMs": end_ms, "original": "{SECRET}",
               "english": "hello", "language": "auto", "final": True}}
        print(json.dumps(seg), flush=True)
    """
)

FAKE_ERROR_ENGINE = textwrap.dedent(
    f"""\
    #!{sys.executable}
    import json, sys
    print(json.dumps({{"type": "ready"}}), flush=True)
    sys.stdin.buffer.read(3200)
    print(json.dumps({{"type": "error", "message": "fake engine boom"}}), flush=True)
    sys.exit(3)
    """
)

FAKE_EMPTY_ENGINE = textwrap.dedent(
    f"""\
    #!{sys.executable}
    import json, sys
    print(json.dumps({{"type": "ready"}}), flush=True)
    while sys.stdin.buffer.read(3200):
        pass
    """
)

FAKE_LOW_POWER_ENGINE = textwrap.dedent(
    f"""\
    #!{sys.executable}
    import json, sys
    print(json.dumps({{"type": "ready", "args": sys.argv[1:]}}), flush=True)
    sys.stdin.buffer.read()
    low = "--low-power" in sys.argv
    base = {{"type": "segment", "startMs": 0, "endMs": 100, "language": "hi", "english": "hi", "final": True}}
    print(json.dumps(dict(base, id="a", original="" if low else "{SECRET}", **({{"originalSkipped": True}} if low else {{}}))), flush=True)
    print(json.dumps(dict(base, id="b", original="{SECRET}")), flush=True)
    """
)


def write_wav(path: Path, *, rate: int = 16000, seconds: float = 0.5) -> None:
    frames = bytes([0, 0]) * int(rate * seconds)  # one silent PCM16 frame each
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(frames)


def write_engine(path: Path, source: str) -> Path:
    path.write_text(source)
    path.chmod(0o755)
    return path


class ReplaySmokeTest(unittest.TestCase):
    def run_replay(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(REPLAY), *args],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_fast_success_no_transcript_leak(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            engine = write_engine(tmp / "fake-engine", FAKE_ENGINE)
            wav = tmp / "silence.wav"
            write_wav(wav, seconds=0.5)
            proc = self.run_replay(str(wav), "--language", "auto", "--fast", "--engine", str(engine))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertNotIn(SECRET, proc.stdout)
            self.assertNotIn(SECRET, proc.stderr)
            report = json.loads(proc.stdout)
            self.assertTrue(report["ok"])
            self.assertEqual(report["counts"], {"segments": 5, "final": 5, "interim": 0, "errors": 0, "originalSkipped": 0})
            self.assertAlmostEqual(report["audioSeconds"], 0.5, places=3)
            self.assertIsNotNone(report["warmupMs"])
            self.assertGreater(report["wallTimeS"], 0)
            self.assertGreaterEqual(report["cpuTimeS"], 0)
            self.assertGreater(report["throughputX"], 0)
            # Lag is realtime-only.
            self.assertIsNone(report["finalLagMs"])

    def test_realtime_reports_final_lag(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            engine = write_engine(tmp / "fake-engine", FAKE_ENGINE)
            wav = tmp / "silence.wav"
            write_wav(wav, seconds=0.3)
            proc = self.run_replay(str(wav), "--language", "auto", "--engine", str(engine))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            report = json.loads(proc.stdout)
            self.assertEqual(report["mode"], "realtime")
            self.assertEqual(report["counts"]["final"], 3)
            self.assertIsNotNone(report["finalLagMs"])
            self.assertIsNotNone(report["firstEnglishFromStartMs"])
            self.assertEqual(report["finalLagMs"]["count"], 3)
            # Realtime pacing: wall time should cover the 0.3 s of audio.
            self.assertGreaterEqual(report["wallTimeS"], 0.25)

    def test_engine_error_fails_clearly(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            engine = write_engine(tmp / "fake-error", FAKE_ERROR_ENGINE)
            wav = tmp / "silence.wav"
            write_wav(wav, seconds=0.2)
            proc = self.run_replay(str(wav), "--fast", "--engine", str(engine))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("fake engine boom", proc.stderr)

    def test_empty_output_fails(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            engine = write_engine(tmp / "fake-empty", FAKE_EMPTY_ENGINE)
            wav = tmp / "silence.wav"
            write_wav(wav, seconds=0.2)
            proc = self.run_replay(str(wav), "--fast", "--engine", str(engine))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("empty output", proc.stderr)

    def test_broken_engine_does_not_echo_audio_content(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            wav = tmp / "silence.wav"
            write_wav(wav)
            code = f"#!{sys.executable}\nimport sys\nprint('{SECRET}',file=sys.stderr)\nprint('{SECRET}')\n"
            engine = write_engine(tmp / "broken", code)
            proc = self.run_replay(str(wav), "--engine", str(engine), "--timeout", "2")
            self.assertNotEqual(proc.returncode, 0)
            self.assertNotIn(SECRET, proc.stderr + proc.stdout)
            self.assertIn("malformed JSON", proc.stderr)

    def test_low_power_flag_and_skipped_originals_counted(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            engine = write_engine(tmp / "fake-low", FAKE_LOW_POWER_ENGINE)
            wav = tmp / "silence.wav"
            write_wav(wav, seconds=0.2)
            for flags, skipped in (([], 0), (["--low-power"], 1)):
                proc = self.run_replay(str(wav), "--fast", "--engine", str(engine), *flags)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertNotIn(SECRET, proc.stdout + proc.stderr)
                report = json.loads(proc.stdout)
                self.assertEqual(report["lowPower"], bool(flags))
                self.assertEqual(report["counts"]["originalSkipped"], skipped)
                self.assertEqual(report["counts"]["final"], 2)

    def test_wrong_sample_rate_rejected_before_launch(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            engine = write_engine(tmp / "fake-engine", FAKE_ENGINE)
            wav = tmp / "wrong.wav"
            write_wav(wav, rate=22050, seconds=0.2)
            proc = self.run_replay(str(wav), "--fast", "--engine", str(engine))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("16000", proc.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
