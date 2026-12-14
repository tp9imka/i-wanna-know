"""Read mono PCM16 from stdin and emit revision-friendly JSON Lines on stdout."""
import argparse
from collections import deque
import fcntl
import json
import struct
import termios
import sys

import numpy as np

from models import FRAME, RATE, LANGUAGES, Interpreter, Speakers, SpeechDetector

FRAME_MS = FRAME * 1000 // RATE
PRE_ROLL = 8
MIN_VOICE = 7
END_SILENCE = 14
MAX_FRAMES = 375
FIRST_PREVIEW = 48
NEXT_PREVIEW = 64
MAX_PREVIEW_BACKLOG = RATE * 2 // 2  # half a second of PCM16


def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def phrases(stream, is_speech):
    history = deque(maxlen=PRE_ROLL)
    frames = []
    spoken = quiet = position = 0
    next_preview = FIRST_PREVIEW
    while data := stream.read(FRAME * 2):
        if len(data) % 2:
            raise ValueError("Incomplete PCM16 sample")
        frame = np.frombuffer(data.ljust(FRAME * 2, b"\0"), dtype="<i2").astype(np.float32) / 32768
        voice = is_speech(frame)
        position += 1
        if not frames:
            if not voice:
                history.append(frame)
                continue
            frames.extend(history)
            history.clear()
        frames.append(frame)
        spoken += int(voice)
        quiet = 0 if voice else quiet + 1
        final = quiet >= END_SILENCE or len(frames) >= MAX_FRAMES
        if spoken >= MIN_VOICE and (final or (voice and len(frames) >= next_preview)):
            yield position - len(frames), position - quiet, np.concatenate(frames), final
            next_preview += NEXT_PREVIEW
        if final:
            # A loud speaker can mask the next quiet one in Silero’s recurrent state.
            if quiet >= END_SILENCE:
                is_speech.reset()
            frames.clear()
            spoken = quiet = 0
            next_preview = FIRST_PREVIEW
    if spoken >= MIN_VOICE:
        yield position - len(frames), position - quiet, np.concatenate(frames), True


def should_decode(stream, final):
    if final:
        return True
    try:
        queued, = struct.unpack("i", fcntl.ioctl(stream.fileno(), termios.FIONREAD, bytes(4)))
    except OSError:
        return True
    return queued < MAX_PREVIEW_BACKLOG


def listen(args):
    detector = SpeechDetector()
    interpreter = Interpreter(args.language)
    speakers = Speakers() if args.speakers else None
    emit({"type": "ready"})
    for start, end, audio, final in phrases(sys.stdin.buffer, detector):
        if not should_decode(sys.stdin.buffer, final):
            continue
        for language, original, english, complete in interpreter.recognize(audio, final):
            segment = dict(type="segment", id=str(start), startMs=start * FRAME_MS,
                           endMs=end * FRAME_MS, language=language, original=original,
                           english=english, final=complete)
            if speakers and complete:
                speaker = speakers.label(audio)
                if speaker:
                    segment["speaker"] = speaker
            emit(segment)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--language", choices=("auto", *LANGUAGES), default="auto")
    parser.add_argument("--speakers", action="store_true")
    try:
        listen(parser.parse_args())
    except BrokenPipeError:
        sys.exit(1)
    except Exception as error:
        emit({"type": "error", "message": f"Speech engine failed ({type(error).__name__}). Check engine/setup and restart."})
        raise SystemExit(1)
