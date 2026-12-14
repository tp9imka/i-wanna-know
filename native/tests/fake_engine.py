#!/usr/bin/env python3
"""Stand-in for <root>/engine/run used by the headless test.

--language te => reports an error and exits.
--language ml => says ready, then never reads stdin (stalled engine).
otherwise    => partial then final update of segment "s1", a "last" segment on stdin EOF,
                and a "stale" segment if killed with SIGTERM.
--low-power => finals carry originalSkipped with an empty original.
Records args, the vocabulary env var and every received PCM byte under $FAKE_ENGINE_LOG.
"""
import json, os, signal, sys, time

log_dir = os.environ["FAKE_ENGINE_LOG"]
pid = os.getpid()
args = sys.argv[1:]
language = args[args.index("--language") + 1]
with open(os.path.join(log_dir, f"{pid}.args.json"), "w") as f:
    json.dump(args, f)
with open(os.path.join(log_dir, f"{pid}.env.json"), "w") as f:
    json.dump({"vocabulary": os.environ.get("IWK_VOCABULARY")}, f)
low_power = "--low-power" in args

def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

def segment(id, english, final, start=0):
    skipped = low_power and final
    send({"type": "segment", "id": id, "startMs": start, "endMs": start + 900, "language": "hi",
          "original": "" if skipped else "नमस्ते", "english": english, "final": final, "speaker": "S1",
          **({"originalSkipped": True} if skipped else {})})

if language == "te":
    send({"type": "error", "message": "model missing"})
    sys.exit(1)

def on_term(*_):
    segment("stale", "late output from an old session", True)
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)

send({"type": "ready"})
if language == "ml":
    while True:
        time.sleep(1)

received = 0
sent = 0
with open(os.path.join(log_dir, f"{pid}.pcm"), "wb") as pcm:
    while True:
        chunk = sys.stdin.buffer.read1(65536)
        if not chunk:
            break
        pcm.write(chunk)
        pcm.flush()
        received += len(chunk)
        if sent == 0 and received >= 16000:
            segment("s1", "Hello from", False); sent = 1
        elif sent == 1 and received >= 32000:
            segment("s1", "Hello from the fake engine", True); sent = 2
segment("last", "Final words flushed on stop", True, start=1000)
with open(os.path.join(log_dir, f"{pid}.eof.json"), "w") as f:
    json.dump({"bytes": received}, f)
