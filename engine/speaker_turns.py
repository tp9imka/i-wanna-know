"""Match buffered audio to confirmed 80 ms Sortformer predictions."""
from collections import deque
from contextlib import contextmanager
import json
from select import select
import sys
import subprocess

import numpy as np

from models import FRAME, RATE, ROOT, SpeechDetector

BINARY = ROOT.parent / ".bin/Turns"
WEIGHTS = ROOT / "Sortformer_v2.1.mlmodelc"
FRAME_MS = 80
FRAME_BYTES = RATE * FRAME_MS // 1000 * 2
PACKET_BYTES = 3200
END_SILENCE = 6
MIN_SPEECH = 4
MAX_FRAMES = 150
CHANGE_FRAMES = 4
FIRST_PREVIEW = 12
NEXT_PREVIEW = 25


def available():
    return BINARY.is_file() and WEIGHTS.is_dir()


def response(process):
    if not select([process.stdout], [], [], 5)[0]:
        raise TimeoutError("Speaker model stalled")
    scores = json.loads(process.stdout.readline(65536))
    if not isinstance(scores, list) or len(scores) % 4:
        raise ValueError("Invalid speaker scores")
    return scores


def predictions(stream, process, strict):
    # The model looks ahead. Keep unconfirmed audio available even if the model fails.
    pending = bytearray()
    while True:
        packet = stream.read(PACKET_BYTES)
        if len(packet) % 2:
            raise ValueError("Incomplete PCM16 sample")
        pending.extend(packet)
        done = len(packet) < PACKET_BYTES
        try:
            if packet:
                process.stdin.write(packet)
                process.stdin.flush()
            if done:
                process.stdin.close()
            # One reply for each packet, plus one at EOF for the model's tail.
            for _ in range(bool(packet) + done):
                scores = response(process)
                for i in range(0, len(scores), 4):
                    if not pending:
                        break
                    active = [j for j, p in enumerate(scores[i:i + 4]) if p >= 0.5]
                    block = bytes(pending[:FRAME_BYTES])
                    del pending[:FRAME_BYTES]
                    speaker = active[0] + 1 if len(active) == 1 else (0 if active else None)
                    yield block, speaker
            if done:
                if len(pending) >= FRAME_BYTES or process.wait(timeout=5):
                    raise RuntimeError("Incomplete speaker results")
                if pending:
                    yield bytes(pending), None
                return
            if len(pending) > RATE * 2 * 4:
                raise RuntimeError("Speaker model stalled")
        except (OSError, RuntimeError, TypeError, ValueError, subprocess.TimeoutExpired):
            if strict:
                raise
            print("Speaker labels unavailable. Check engine/setup-speakers.", file=sys.stderr)
            process.kill()
            break
    while pending or not done:
        if len(pending) < FRAME_BYTES and not done:
            chunk = stream.read(FRAME_BYTES)
            pending.extend(chunk)
            done = not chunk
        if pending:
            yield bytes(pending[:FRAME_BYTES]), None
            del pending[:FRAME_BYTES]


def with_voice(source, detector):
    # Silero still decides whether unassigned audio is speech. Zero means unknown.
    tail = b""
    quiet = 0
    for block, speaker in source:
        tail += block.ljust(FRAME_BYTES, b"\0")
        voiced = False
        while len(tail) >= FRAME * 2:
            frame = np.frombuffer(tail[:FRAME * 2], dtype="<i2").astype(np.float32) / 32768
            tail = tail[FRAME * 2:]
            voiced |= detector(frame)
        if speaker is None and voiced:
            speaker = 0
        quiet = quiet + 1 if speaker is None else 0
        if quiet == END_SILENCE:
            detector.reset()
        yield block, speaker


def frames(stream, process, detector=None, strict=False):
    return with_voice(predictions(stream, process, strict), detector or SpeechDetector())


def turns(source):
    history = deque(maxlen=2)
    audio = []
    current = candidate = None
    start = spoken = silence = change = 0
    next_preview = FIRST_PREVIEW

    def row(end, final):
        samples = np.frombuffer(b"".join(audio), dtype="<i2").astype(np.float32) / 32768
        label = f"Speaker {current}" if current and spoken > 0 else None
        return start * FRAME_MS, end * FRAME_MS, samples, final, label

    for pos, (block, speaker) in enumerate(source):
        if not audio:
            if speaker is None:
                history.append(block)
                continue
            start = pos - len(history)
            audio.extend(history)
            history.clear()
            current = speaker
        audio.append(block)
        if speaker is None:
            silence += 1
            change = 0
        else:
            silence = 0
            spoken += 1
            if speaker and not current:
                current = speaker
            if speaker and speaker != current:
                change = change + 1 if speaker == candidate else 1
                candidate = speaker
            else:
                change = 0
            if change == CHANGE_FRAMES:
                cut = pos + 1 - change
                if spoken - change >= MIN_SPEECH:
                    tail = audio[-change:]
                    del audio[-change:]
                    yield row(cut, True)
                    start, audio, spoken = cut, tail, change
                current, change, next_preview = speaker, 0, FIRST_PREVIEW

        final = silence >= END_SILENCE or len(audio) >= MAX_FRAMES
        if spoken >= MIN_SPEECH and (final or (not silence and not change and len(audio) >= next_preview)):
            yield row(pos + 1 - silence, final)
            next_preview += NEXT_PREVIEW
        if final:
            audio.clear()
            silence = spoken = change = 0
            next_preview = FIRST_PREVIEW
    if spoken >= MIN_SPEECH:
        yield row(start + len(audio) - silence, True)


@contextmanager
def open_sortformer():
    with subprocess.Popen([BINARY, WEIGHTS], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as process:
        try:
            if not select([process.stdout], [], [], 180)[0] or json.loads(process.stdout.readline(512)) != "ready":
                raise RuntimeError("Speaker model failed to load")
            yield process
        finally:
            if process.poll() is None:
                process.kill()
