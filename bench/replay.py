#!/usr/bin/env python3
"""Offline realtime benchmark for ./engine/run.

Usage (from repo root):
    python3 bench/replay.py path/to/test.wav --language auto [--fast]

Launches ``<repo-root>/engine/run --language <code>`` as a subprocess.
Waits for a ``{"type":"ready"}`` JSON line, then streams the WAV as mono
16 kHz PCM16 LE on stdin -- in 100 ms chunks at realtime speed unless
``--fast`` -- while concurrently reading newline-JSON segment/error lines
from stdout.  Closes stdin so the engine can drain, then reports warmup,
counts, wall time, audio seconds, child CPU time, throughput and (realtime
only) final-segment lag relative to ``endMs``.

Segment text (``original`` / ``english``) is never printed.
Stdlib only, no network.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import resource
import statistics
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path

CHUNK_FRAMES = 1600  # 100 ms at 16 kHz


class BenchError(Exception):
    """User-facing failure with a clear message."""


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _percentile(sorted_values: list[float], pct: float) -> float:
    if not sorted_values:
        raise ValueError("empty")
    rank = max(1, math.ceil(pct / 100.0 * len(sorted_values)))
    return sorted_values[min(rank, len(sorted_values)) - 1]


def _lag_stats(lags_ms: list[float]) -> dict[str, float | int] | None:
    if not lags_ms:
        return None
    ordered = sorted(lags_ms)
    return {
        "count": len(ordered),
        "meanMs": round(statistics.fmean(ordered), 3),
        "medianMs": round(statistics.median(ordered), 3),
        "p95Ms": round(_percentile(ordered, 95), 3),
        "minMs": round(ordered[0], 3),
        "maxMs": round(ordered[-1], 3),
    }


def _child_cpu_seconds() -> float:
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


class EngineState:
    """Shared state filled by the stdout/stderr reader threads."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.ready_at: float | None = None
        self.ready_event = threading.Event()
        # (end_ms, is_final, arrival_monotonic) -- deliberately no text.
        self.segments: list[tuple[int, bool, float]] = []
        self.original_skipped = 0
        self.first_english: dict[int, float] = {}
        self.errors: list[str] = []
        self.protocol_errors: list[str] = []

    def record_line(self, raw: bytes) -> None:
        arrival = time.monotonic()
        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            return
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            with self.lock:
                self.protocol_errors.append("malformed JSON line")
            return
        if not isinstance(msg, dict) or not isinstance(msg.get("type"), str):
            with self.lock:
                self.protocol_errors.append("not a typed JSON object")
            return

        mtype = msg["type"]
        if mtype == "ready":
            with self.lock:
                if self.ready_at is None:
                    self.ready_at = arrival
            self.ready_event.set()
        elif mtype == "segment":
            problem = self._segment_problem(msg)
            with self.lock:
                if problem is not None:
                    self.protocol_errors.append(problem)
                else:
                    if msg["english"].strip():
                        self.first_english.setdefault(msg["startMs"], arrival)
                    self.segments.append((msg["endMs"], msg["final"], arrival))
                    if msg["final"] and msg.get("originalSkipped") is True:
                        self.original_skipped += 1
        elif mtype == "error":
            message = msg.get("message")
            with self.lock:
                if isinstance(message, str) and message:
                    self.errors.append(message[:500])
                else:
                    self.protocol_errors.append("error event without string message")
        else:
            with self.lock:
                self.protocol_errors.append("unknown event type")

    @staticmethod
    def _segment_problem(msg: dict) -> str | None:
        if not isinstance(msg.get("id"), str):
            return "segment without string id"
        if not _is_int(msg.get("startMs")) or not _is_int(msg.get("endMs")):
            return "segment without int startMs/endMs"
        if not isinstance(msg.get("original"), str):
            return "segment without string original"
        if not isinstance(msg.get("english"), str):
            return "segment without string english"
        if not isinstance(msg.get("language"), str):
            return "segment without string language"
        if not isinstance(msg.get("final"), bool):
            return "segment without bool final"
        if "originalSkipped" in msg and msg["originalSkipped"] is not True:
            return "segment with non-true originalSkipped"
        return None


def _reader_loop(stream, state: EngineState) -> None:
    try:
        for raw in stream:
            state.record_line(raw)
    finally:
        state.ready_event.set()


def validate_wav(path: Path) -> int:
    """Return frame count, raising BenchError for anything but mono 16 kHz PCM16."""
    if not path.is_file():
        raise BenchError(f"WAV not found: {path}")
    try:
        with wave.open(str(path), "rb") as wav:
            params = wav.getparams()
    except (wave.Error, EOFError, OSError) as exc:
        raise BenchError(f"cannot read WAV {path}: {exc}") from exc
    if params.nchannels != 1:
        raise BenchError(f"WAV must be mono, got {params.nchannels} channel(s)")
    if params.sampwidth != 2:
        raise BenchError(f"WAV must be 16-bit PCM, got sampwidth={params.sampwidth}")
    if params.framerate != 16000:
        raise BenchError(f"WAV must be 16000 Hz, got {params.framerate} Hz")
    if params.comptype != "NONE":
        raise BenchError(f"WAV must be uncompressed PCM, got comptype={params.comptype!r}")
    if params.nframes <= 0:
        raise BenchError("WAV contains no audio frames")
    return params.nframes


def resolve_engine(explicit: str | None) -> Path:
    if explicit is not None:
        engine = Path(explicit).expanduser()
        if not engine.is_absolute():
            engine = Path.cwd() / engine
        return engine
    repo_root = Path(__file__).resolve().parent.parent
    return repo_root / "engine" / "run"


def run_bench(args: argparse.Namespace) -> dict:
    wav_path = Path(args.wav)
    n_frames = validate_wav(wav_path)
    audio_seconds = n_frames / 16000.0

    engine = resolve_engine(args.engine)
    if not engine.is_file():
        raise BenchError(f"engine not found: {engine}")
    if not os.access(engine, os.X_OK):
        raise BenchError(f"engine is not executable: {engine}")

    repo_root = Path(__file__).resolve().parent.parent
    state = EngineState()
    cpu_before = _child_cpu_seconds()
    t_launch = time.monotonic()
    feed_start: float | None = None
    proc: subprocess.Popen | None = None
    failure: str | None = None

    try:
        proc = subprocess.Popen(
            [str(engine), "--language", args.language]
            + (["--speakers"] if args.speakers else [])
            + (["--low-power"] if args.low_power else []),
            cwd=repo_root,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        assert proc.stdin is not None and proc.stdout is not None
        stdout_thread = threading.Thread(
            target=_reader_loop, args=(proc.stdout, state), daemon=True
        )
        stdout_thread.start()

        if not state.ready_event.wait(timeout=args.timeout):
            failure = (
                f"engine did not emit ready within {args.timeout:g}s "
                f"(exit={proc.poll()})"
            )
        elif state.ready_at is None:
            failure = next(iter(state.protocol_errors or state.errors), "engine exited before ready")
        else:
            feed_start = time.monotonic()
            failure = _feed(wav_path, proc, feed_start, fast=args.fast)
            # Close stdin for final drain, even after a feed failure.
            try:
                proc.stdin.close()
            except (BrokenPipeError, OSError):
                pass
            try:
                proc.wait(timeout=args.timeout)
            except subprocess.TimeoutExpired:
                failure = failure or f"engine did not exit within {args.timeout:g}s of stdin close"
                proc.kill()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
            stdout_thread.join(timeout=5)
    except OSError as exc:
        failure = f"failed to launch/read engine: {exc}"
    finally:
        if proc is not None and proc.poll() is None:
            proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
    t_end = time.monotonic()
    cpu_seconds = max(0.0, _child_cpu_seconds() - cpu_before)

    final_count = sum(1 for _, is_final, _ in state.segments if is_final)
    interim_count = len(state.segments) - final_count
    returncode = proc.returncode if proc is not None else None

    if failure is None:
        if state.protocol_errors:
            failure = f"protocol error: {state.protocol_errors[0]}"
        elif state.errors:
            failure = f"engine reported error: {state.errors[0]}"
        elif returncode != 0:
            failure = f"engine exited with status {returncode}"
        elif not state.segments:
            failure = "empty output: engine produced no segments"
        elif not final_count:
            failure = "engine produced no final segments"

    wall_seconds = (t_end - feed_start) if feed_start is not None else (t_end - t_launch)
    total_wall = t_end - t_launch

    final_lag_ms: dict[str, float | int] | None = None
    if not args.fast and feed_start is not None:
        lags = [
            (arrival - (feed_start + end_ms / 1000.0)) * 1000.0
            for end_ms, is_final, arrival in state.segments
            if is_final
        ]
        final_lag_ms = _lag_stats(lags)

    report: dict = {
        "ok": failure is None,
        "engine": str(engine),
        "language": args.language,
        "speakers": args.speakers,
        "lowPower": args.low_power,
        "mode": "fast" if args.fast else "realtime",
        "audioSeconds": round(audio_seconds, 3),
        "warmupMs": (
            round((state.ready_at - t_launch) * 1000.0, 3)
            if state.ready_at is not None
            else None
        ),
        "counts": {
            "segments": len(state.segments),
            "final": final_count,
            "interim": interim_count,
            "errors": len(state.errors) + len(state.protocol_errors),
            "originalSkipped": state.original_skipped,
        },
        "wallTimeS": round(wall_seconds, 3),
        "totalWallTimeS": round(total_wall, 3),
        "cpuTimeS": round(cpu_seconds, 3),
        "throughputX": round(audio_seconds / wall_seconds, 3) if wall_seconds > 0 else None,
        "throughputAudioSecondsPerWallSecond": (
            round(audio_seconds / wall_seconds, 3) if wall_seconds > 0 else None
        ),
        "firstEnglishFromStartMs": _lag_stats([
            1000 * (arrival - feed_start) - start_ms
            for start_ms, arrival in state.first_english.items()
        ]) if not args.fast and feed_start is not None else None,
        "finalLagMs": final_lag_ms,
        "exitCode": returncode,
    }
    if failure is not None:
        report["error"] = failure
    return report


def _feed(wav_path: Path, proc: subprocess.Popen, feed_start: float, fast: bool) -> str | None:
    assert proc.stdin is not None
    try:
        with wave.open(str(wav_path), "rb") as wav:
            sent = 0
            while frames := wav.readframes(CHUNK_FRAMES):
                sent += len(frames) // 2
                if not fast:
                    delay = feed_start + sent / 16000 - time.monotonic()
                    if delay > 0:
                        time.sleep(delay)
                proc.stdin.write(frames)
                proc.stdin.flush()
                if proc.poll() is not None:
                    return f"engine exited early (status {proc.returncode}) during feed"
            if sent != wav.getnframes():
                return "truncated WAV file"
    except BrokenPipeError:
        return f"engine closed stdin early (status {proc.poll()})"
    except OSError as exc:
        return f"failed feeding audio to engine: {exc}"
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Replay a WAV through ./engine/run and benchmark it.")
    parser.add_argument("wav", help="mono 16 kHz PCM16 WAV file")
    parser.add_argument("--speakers", action="store_true", help="Enable speaker detection")
    parser.add_argument("--low-power", action="store_true", help="Pass --low-power to the engine")
    parser.add_argument("--language", default="auto", help="language code passed to the engine (default: auto)")
    parser.add_argument("--fast", action="store_true", help="feed as fast as possible instead of realtime")
    parser.add_argument(
        "--engine",
        default=None,
        help="engine executable override (default: <repo-root>/engine/run)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=120.0,
        help="seconds to wait for ready, and separately for drain after stdin close (default: 120)",
    )
    args = parser.parse_args(argv)
    if args.timeout <= 0:
        parser.error("--timeout must be positive")

    try:
        report = run_bench(args)
    except BenchError as exc:
        print(f"bench/replay: error: {exc}", file=sys.stderr)
        return 2

    print(json.dumps(report))
    if not report["ok"]:
        print(f"bench/replay: error: {report['error']}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
