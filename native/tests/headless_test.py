"""Headless end-to-end test of IWannaKnow.app with a fake engine and synthetic audio (no mic).

Usage: python3 -I headless_test.py <path to IWannaKnow.app>
"""
import glob, json, os, queue, shutil, subprocess, sys, tempfile, threading, time

APP = os.path.abspath(sys.argv[1])
HERE = os.path.dirname(os.path.abspath(__file__))
failures = []


class Native:
    def __init__(self, with_engine=True, audio="silence", snapshot=None):
        self.root = tempfile.mkdtemp(prefix="iwk-test-")
        shutil.copytree(APP, os.path.join(self.root, "native/build/IWannaKnow.app"), symlinks=True)
        self.logs = os.path.join(self.root, "logs")
        os.makedirs(self.logs)
        if with_engine:
            os.makedirs(os.path.join(self.root, "engine"))
            run = os.path.join(self.root, "engine/run")
            with open(os.path.join(HERE, "fake_engine.py")) as script, open(run, "w") as output:
                next(script)
                output.write(f"#!{sys.executable} -IS\n")
                shutil.copyfileobj(script, output)
            os.chmod(run, 0o755)
        env = dict(os.environ, IWK_TEST_AUDIO=audio, FAKE_ENGINE_LOG=self.logs)
        if snapshot:
            env["IWK_SNAPSHOT"] = snapshot
        exe = os.path.join(self.root, "native/build/IWannaKnow.app/Contents/MacOS/IWannaKnow")
        self.proc = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, env=env)
        self.lines = queue.Queue()
        self.stderr = []
        self.stdout_raw = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=lambda: self.stderr.extend(self.proc.stderr), daemon=True).start()

    def _read(self):
        for raw in self.proc.stdout:
            self.stdout_raw.append(raw)
            try:
                self.lines.put(json.loads(raw))
            except ValueError:
                failures.append(f"non-JSON stdout line: {raw!r}")

    def send(self, obj):
        data = obj if isinstance(obj, bytes) else (json.dumps(obj) + "\n").encode()
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def expect(self, pred, what, timeout=5):
        """Returns the first message matching pred; messages before it are returned too."""
        seen = []
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = self.lines.get(timeout=max(0.01, deadline - time.time()))
            except queue.Empty:
                break
            seen.append(msg)
            if pred(msg):
                return msg, seen
        failures.append(f"timeout waiting for {what}; saw {seen}")
        return None, seen

    def drain(self, seconds):
        out = []
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                out.append(self.lines.get(timeout=0.05))
            except queue.Empty:
                pass
        return out

    def finish(self):
        try:
            self.proc.stdin.close()
        except BrokenPipeError:
            pass
        try:
            return self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            failures.append("process did not exit on stdin EOF")
            return None
        finally:
            shutil.rmtree(self.root, ignore_errors=True)

    def engine_files(self, suffix):
        return sorted(glob.glob(os.path.join(self.logs, "*" + suffix)), key=os.path.getmtime)


def state(status):
    return lambda m: m.get("type") == "state" and m.get("status") == status


def segment(id, final=None):
    return lambda m: m.get("type") == "segment" and m["id"] == id and (final is None or m["final"] == final)


def check(cond, what):
    if not cond:
        failures.append(what)


def test_main_flow(snapshot):
    n = Native(snapshot=snapshot)
    n.expect(state("idle"), "idle on launch")
    n.send(b"not json\n")
    n.send({"cmd": "bogus"})
    n.send({"cmd": "start", "language": "hi", "hideEnglish": True, "speakers": True})
    _, seen = n.expect(state("listening"), "listening after ready")
    check([m.get("type") for m in seen[:2]] == ["clear", "state"] and seen[1]["status"] == "starting",
          f"start should emit clear then starting, got {seen[:2]}")
    partial, _ = n.expect(segment("s1", final=False), "partial s1")
    final, _ = n.expect(segment("s1", final=True), "final s1 (same id update)")
    if final:
        check("originalSkipped" not in final, f"originalSkipped without low power: {final}")
        check(final["english"] == "Hello from the fake engine" and final["original"] == "नमस्ते"
              and final["speaker"] == "S1" and final["language"] == "hi", f"segment relayed wrong: {final}")
    args = json.load(open(n.engine_files(".args.json")[0]))
    check(args == ["--language", "hi", "--speakers"], f"engine args {args}")
    check(json.load(open(n.engine_files(".env.json")[0])) == {"vocabulary": None}, "vocabulary env set by default")

    pcm = n.engine_files(".pcm")[0]
    before_pause = os.path.getsize(pcm)
    n.send({"cmd": "pause"})
    n.expect(state("paused"), "paused")
    silence = 32000 * 2
    deadline = time.monotonic() + 2
    while os.path.getsize(pcm) < before_pause + silence and time.monotonic() < deadline:
        time.sleep(0.01)
    check(os.path.getsize(pcm) >= before_pause + silence, "pause did not flush a phrase boundary")
    size_paused = os.path.getsize(pcm)
    time.sleep(0.5)
    check(os.path.getsize(pcm) - size_paused <= 3200, "audio kept flowing while paused")
    n.send({"cmd": "resume"})
    n.expect(state("listening"), "listening after resume (same engine)")
    check(len(n.engine_files(".args.json")) == 1, "resume must reuse the engine process")
    time.sleep(0.3)

    n.send({"cmd": "stop"})
    stopped, _ = n.expect(state("stopped"), "stopped")
    check(stopped and stopped.get("finishing"), "stop should signal pending captions")
    n.expect(segment("last", final=True), "flushed segment after stdin close")
    stopped, _ = n.expect(state("stopped"), "drain complete")
    check(stopped and not stopped.get("finishing"), "stop completion missing")
    eof = json.load(open(n.engine_files(".eof.json")[0]))
    check(eof["bytes"] > 0 and eof["bytes"] % 2 == 0, f"engine got {eof['bytes']} PCM bytes")

    n.send({"cmd": "clear"})
    n.expect(lambda m: m.get("type") == "clear", "clear command")
    # New start clears; a second start kills the first engine and its late output is dropped.
    n.send({"cmd": "start", "language": "auto"})
    n.expect(lambda m: m.get("type") == "clear", "clear on new start")
    n.expect(state("listening"), "listening in session 2")
    n.send({"cmd": "start"})
    n.expect(state("listening"), "listening in session 3")
    late = n.drain(1.5)
    check(not any(m.get("id") == "stale" for m in late), "stale segment from killed engine leaked")
    check(not any(m.get("status") == "error" for m in late), f"old engine exit leaked: {late}")
    check(any(m.get("speaker") == "S1" for m in late), "session 3 has no S1 caption for the overlay snapshot")

    # Four clears so far (start, clear, start, start). Names for an older epoch or out of bounds are ignored;
    # the overlay snapshot written on quit should still label S1 as "Asha".
    n.send({"cmd": "speakerNames", "epoch": 4, "names": {"S1": "Asha"}})
    n.send({"cmd": "speakerNames", "epoch": 3, "names": {"S1": "Stale Name"}})
    n.send({"cmd": "speakerNames", "epoch": 4, "names": {"S1": "x" * 49}})
    check(not any(m.get("type") == "state" for m in n.drain(0.3)), "speaker names changed the session state")

    n.send({"cmd": "quit"})
    check(n.proc.wait(timeout=5) == 0, "quit exit code")
    check(not any(b"Hello" in l or "नमस्ते".encode() in l for l in n.stderr), "transcript text in stderr")
    check(not any(b"Asha" in l or b"Stale Name" in l for l in n.stderr), "speaker name in stderr")
    n.finish()


def test_engine_error():
    n = Native()
    n.send({"cmd": "start", "language": "te"})
    msg, _ = n.expect(state("error"), "engine error state")
    check(msg and "model missing" in msg.get("message", ""), f"engine error mapped: {msg}")
    check(not any(m.get("status") == "error" for m in n.drain(0.5)), "duplicate error after engine exit")
    check(n.finish() == 0, "exit on stdin EOF")


def test_missing_engine():
    n = Native(with_engine=False)
    n.send({"cmd": "start"})
    msg, _ = n.expect(state("error"), "missing engine error")
    check(msg and "Engine not found" in msg.get("message", ""), f"missing engine message: {msg}")
    check(n.finish() == 0, "exit on stdin EOF")


def test_mic_failure():
    n = Native(audio="fail")
    n.send({"cmd": "start"})
    msg, _ = n.expect(state("error"), "mic failure error")
    check(msg and "microphone" in msg.get("message", "").lower(), f"mic failure message: {msg}")
    n.finish()


def test_replay_file():
    raw = os.path.join(tempfile.mkdtemp(prefix="iwk-audio-"), "speech.raw")
    pattern = bytes((i * 7) % 256 for i in range(48000))  # 1.5 s of s16le mono 16 kHz
    open(raw, "wb").write(pattern)
    n = Native(audio=raw)
    n.send({"cmd": "start"})
    n.expect(state("listening"), "listening with replay")
    n.expect(segment("s1", final=True), "segment from replayed audio")
    time.sleep(1.0)  # let the whole 1.5 s file play out
    n.send({"cmd": "stop"})
    n.expect(segment("last"), "flush after replay")
    time.sleep(0.2)
    got = open(n.engine_files(".pcm")[0], "rb").read()
    check(got[:len(pattern)] == pattern, "engine did not receive the replayed file bytes in order")
    n.finish()
    shutil.rmtree(os.path.dirname(raw))


def test_stalled_engine():
    n = Native()
    n.send({"cmd": "start", "language": "ml"})
    n.expect(state("listening"), "listening before stall")
    msg, _ = n.expect(state("error"), "backlog error from stalled engine", timeout=25)
    check(msg and "not keeping up" in msg.get("message", ""), f"backlog message: {msg}")
    check(n.finish() == 0, "exit on stdin EOF")


def test_v04_options():
    vocab = "VOCAB_SENTINEL Ramesh"
    n = Native()
    _, seen = n.expect(state("idle"), "idle on launch")
    n.send({"cmd": "devices"})
    msg, seen2 = n.expect(lambda m: m.get("type") == "devices", "devices reply")
    check(not any(m.get("type") == "devices" for m in seen + seen2[:-1]), "devices event without a devices command")
    check(msg is not None and isinstance(msg["devices"], list) and all(
        set(d) == {"id", "name"} and isinstance(d["id"], str) and isinstance(d["name"], str) and d["id"]
        for d in msg["devices"]), f"devices shape: {msg}")

    n.send({"cmd": "configure", "vocabulary": "x" * 257, "deviceId": 5, "overlayFont": 33,
            "overlayOpacity": True, "overlayLines": 2.5})
    n.send({"cmd": "configure", "overlayFont": 13.9, "overlayOpacity": 0.49, "overlayLines": 7})
    n.send({"cmd": "configure", "lowPower": True, "vocabulary": vocab, "deviceId": "missing-device",
            "overlayFont": 32, "overlayOpacity": 0.5, "overlayLines": 1})
    check(not any(m.get("type") == "state" for m in n.drain(0.3)), "configure changed the session state")
    n.send({"cmd": "start", "language": "hi"})
    n.expect(state("listening"), "listening in low power (synthetic capture ignores deviceId)")
    final, _ = n.expect(segment("s1", final=True), "low-power final")
    check(final and final.get("originalSkipped") is True and final["original"] == "", f"skipped original relayed: {final}")
    check(json.load(open(n.engine_files(".args.json")[0])) == ["--language", "hi", "--low-power"], "low-power args")
    check(json.load(open(n.engine_files(".env.json")[0])) == {"vocabulary": vocab}, "vocabulary via environment")

    n.send({"cmd": "start", "lowPower": False, "vocabulary": "", "overlayFont": 14, "overlayOpacity": 1, "overlayLines": 6})
    n.expect(state("listening"), "listening after options off")
    time.sleep(0.2)
    check(json.load(open(n.engine_files(".args.json")[-1])) == ["--language", "hi"], "low power off restores args")
    check(json.load(open(n.engine_files(".env.json")[-1])) == {"vocabulary": None}, "empty vocabulary clears env")
    n.send({"cmd": "quit"})
    check(n.proc.wait(timeout=5) == 0, "quit exit code")
    err = b"".join(n.stderr).decode(errors="replace")
    for key in ("vocabulary", "deviceId", "overlayFont", "overlayOpacity", "overlayLines"):
        check(f"ignored invalid {key}" in err, f"no rejection logged for {key}")
    for key, count in (("overlayFont", 2), ("overlayOpacity", 2), ("overlayLines", 2), ("vocabulary", 1)):
        check(err.count(f"ignored invalid {key}") == count, f"{key} rejections: {err.count(f'ignored invalid {key}')}")
    check("VOCAB_SENTINEL" not in err and "xxxxxxxx" not in err, "vocabulary text in stderr")
    check(not any(b"VOCAB_SENTINEL" in l for l in n.stdout_raw), "vocabulary text in stdout")
    n.finish()


snapshot = os.path.join(os.path.dirname(APP), "overlay-snapshot.png")
tests = [lambda: test_main_flow(snapshot), test_engine_error, test_missing_engine,
         test_mic_failure, test_replay_file, test_stalled_engine, test_v04_options]
for scenario in tests:
    scenario()
check(os.path.exists(snapshot), "overlay snapshot not written")

if failures:
    print("FAIL")
    for f in failures:
        print(" -", f)
    sys.exit(1)
print(f"PASS ({len(tests)} scenarios); overlay snapshot: {snapshot}")
