"""Compare speaker labels at caption boundaries against a matching RTTM reference."""
import argparse
from collections import Counter
import io
from itertools import permutations
import json
from pathlib import Path
import resource
import sys
import time
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
from listen import FRAME_MS, Speakers, SpeechDetector, phrases
from speaker_turns import frames, open_sortformer, turns


def score(reference, prediction):
    # One-to-one assignment per file. Silence and overlapping reference frames are excluded.
    pairs = Counter((next(iter(ref)), pred) for ref, pred in zip(reference, prediction, strict=True)
                    if len(ref) == 1)
    if not pairs:
        raise ValueError("Reference contains no single-speaker speech")
    people = {person for person, _ in pairs}
    labels = {label for _, label in pairs if label}
    if len(people) > 8 or len(labels) > 8:
        raise ValueError("At most eight speakers per recording")
    candidates = list(labels) + [None] * max(0, len(people) - len(labels))
    correct = max(sum(pairs[person, label] for person, label in zip(people, assignment) if label)
                  for assignment in permutations(candidates, len(people)))
    total = sum(pairs.values())
    missing = sum(pairs[person, None] for person in people)
    return dict(correctMs=10 * correct, wrongMs=10 * (total - correct - missing),
                unassignedMs=10 * missing, singleSpeakerMs=10 * total)


def reference_frames(path, name, size):
    reference = [set() for _ in range(size)]
    for line in path.read_text().splitlines():
        row = line.split()
        if not row or row[0] != "SPEAKER" or row[1] != name:
            continue
        start, duration = map(float, row[3:5])
        if start < 0 or duration <= 0:
            raise ValueError("Invalid RTTM interval")
        for i in range(round(start * 100), min(size, round((start + duration) * 100))):
            reference[i].add(row[7])
    return reference


def baseline(stream):
    speakers = Speakers()
    for start, end, audio, final in phrases(stream, SpeechDetector()):
        if final:
            yield start * FRAME_MS, end * FRAME_MS, speakers.label(audio)


def streaming(stream):
    with open_sortformer() as process:
        for start, end, _, final, speaker in turns(frames(stream, process, strict=True)):
            if final:
                yield start, end, speaker


def cpu_seconds():
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    return time.process_time() + children.ru_utime + children.ru_stime


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wav", type=Path)
    parser.add_argument("rttm", type=Path)
    parser.add_argument("--recording", help="RTTM recording ID if different from WAV stem")
    args = parser.parse_args()
    with wave.open(str(args.wav)) as source:
        if source.getparams()[:3] != (1, 2, 16000):
            parser.error("Expected mono 16 kHz PCM16 WAV")
        raw = source.readframes(source.getnframes())
    reference = reference_frames(args.rttm, args.recording or args.wav.stem, len(raw) // 320)
    report = {}
    for model in (baseline, streaming):
        prediction = [None] * len(reference)
        before = cpu_seconds()
        for start, end, label in model(io.BytesIO(raw)):
            for i in range(round(start / 10), min(len(prediction), round(end / 10))):
                prediction[i] = label
        cpu = cpu_seconds() - before
        report[model.__name__] = dict(score(reference, prediction), cpuSeconds=round(cpu, 3))
    print(json.dumps(report))


if __name__ == "__main__":
    main()
