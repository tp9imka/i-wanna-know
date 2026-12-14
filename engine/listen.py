"""Read mono PCM16 from stdin and emit revision-friendly JSON Lines on stdout."""
import argparse
from collections import deque
from contextlib import ExitStack
import fcntl
import json
import os
import struct
import termios
import sys

import numpy as np

import speaker_turns
from models import FRAME, RATE, LANGUAGES, Interpreter, Speakers, SpeechDetector, vocabulary_prompt

FRAME_MS = FRAME * 1000 // RATE
PRE_ROLL = 8
MIN_VOICE = 7
END_SILENCE = 14
MAX_FRAMES = 375
FIRST_PREVIEW = 48
NEXT_PREVIEW = 64
MAX_PREVIEW_BACKLOG = RATE * 2 // 2  # half a second of PCM16
# Low power: preview only when caught up; past this, finals skip the original-script pass.
LOW_POWER_PREVIEW_BACKLOG = RATE * 2 // 4
LOW_POWER_ORIGINAL_BACKLOG = MAX_PREVIEW_BACKLOG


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


def should_decode(stream, final, limit=MAX_PREVIEW_BACKLOG):
    if final:
        return True
    try:
        queued, = struct.unpack("i", fcntl.ioctl(stream.fileno(), termios.FIONREAD, bytes(4)))
    except OSError:
        return True
    return queued < limit


def transcribe(interpreter, events, speakers=None, low_power=False, stream=None):
    stream = stream or sys.stdin.buffer
    preview_limit = LOW_POWER_PREVIEW_BACKLOG if low_power else MAX_PREVIEW_BACKLOG
    late = (lambda: not should_decode(stream, False, LOW_POWER_ORIGINAL_BACKLOG)) if low_power else (lambda: False)
    for start, end, audio, final, label in events:
        if not should_decode(stream, final, preview_limit):
            continue
        for language, original, english, complete in interpreter.recognize(audio, final, late):
            segment = dict(type="segment", id=str(start), startMs=start, endMs=end,
                           language=language, original=original or "", english=english, final=complete)
            if interpreter.confidence is not None:
                segment["confidence"] = interpreter.confidence
            if original is None:
                segment["originalSkipped"] = True
            if speakers and complete:
                label = speakers.label(audio)
            if label:
                segment["speaker"] = label
            emit(segment)


def listen(args):
    # Text never travels in argv; drop it so child processes don't inherit it.
    vocabulary = os.environ.pop("IWK_VOCABULARY", None)
    try:
        vocabulary = vocabulary_prompt(vocabulary)
    except ValueError:
        print("Ignored custom vocabulary: longer than 256 characters.", file=sys.stderr)
        vocabulary = None
    streaming = args.speakers and speaker_turns.available()
    with ExitStack() as stack:
        process = None
        if streaming:
            try:
                process = stack.enter_context(speaker_turns.open_sortformer())
            except (OSError, ValueError, RuntimeError):
                print("Using WeSpeaker. Check engine/setup-speakers.", file=sys.stderr)
        interpreter = Interpreter(args.language, args.low_power, vocabulary)
        if process:
            events = speaker_turns.turns(speaker_turns.frames(sys.stdin.buffer, process))
            speakers = None
        else:
            detector = SpeechDetector()
            speakers = Speakers() if args.speakers else None
            events = ((start * FRAME_MS, end * FRAME_MS, audio, final, None)
                      for start, end, audio, final in phrases(sys.stdin.buffer, detector))
        emit({"type": "ready"})
        transcribe(interpreter, events, speakers, args.low_power)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--language", choices=("auto", *LANGUAGES), default="auto")
    parser.add_argument("--speakers", action="store_true")
    parser.add_argument("--low-power", action="store_true")
    try:
        listen(parser.parse_args())
    except BrokenPipeError:
        sys.exit(1)
    except Exception as error:
        emit({"type": "error", "message": f"Speech engine failed ({type(error).__name__}). Check engine/setup and restart."})
        raise SystemExit(1)
