"""End-to-end check of ./run with the real local model on a synthetic meeting. Fails if setup was not run."""
import json
import subprocess
import time
import unittest
from pathlib import Path

RUN = Path(__file__).resolve().parent / "run"
TIME_LIMIT_S = 20

PLANNING = [
    ("Ana", "Good morning. Today we need to settle the launch date for the mobile app."),
    ("Ben", "QA found two crash bugs in the payment screen last night."),
    ("Ana", "Then the fourteenth of March is too early. Let's move the launch to the third of April."),
    ("Ben", "Agreed, the third of April works for engineering."),
    ("Ana", "Priya will own the crash fixes and report back by Friday."),
    ("Ben", "The marketing budget stays at forty thousand dollars."),
]
INCIDENT = [
    ("Chen", "The login outage on Tuesday lasted forty minutes."),
    ("Dara", "Root cause was an expired certificate on the auth server."),
    ("Chen", "We will add certificate expiry alerts to monitoring."),
]


def session(sid, script, step_ms=20_000):
    return {"id": sid, "rows": [{"startMs": i * step_ms, "speaker": who, "english": text}
                                for i, (who, text) in enumerate(script)]}


def ask(mode, sessions, question=""):
    started = time.monotonic()
    done = subprocess.run([str(RUN)], input=json.dumps({"mode": mode, "question": question, "sessions": sessions}),
                          capture_output=True, text=True, timeout=120)
    elapsed = time.monotonic() - started
    print(f"\n{mode}: {elapsed:.1f}s\n{done.stdout}")
    return json.loads(done.stdout), elapsed


class SmokeTests(unittest.TestCase):
    def test_ask_finds_the_launch_date(self):
        result, elapsed = ask("ask", [session("planning", PLANNING)], "When is the launch now?")
        self.assertIn("April", result["text"])
        self.assertIn("[S1 ", result["text"])
        self.assertLess(elapsed, TIME_LIMIT_S)

    def test_ask_single_caption_keeps_exact_date(self):
        result, _ = ask("ask", [session("one", [("", "We decided to launch on May 10.")])], "When is the launch?")
        self.assertIn("10", result["text"].split("Sources:")[0])
        self.assertIn("Sources:\n[S1 00:00] Speaker: We decided to launch on May 10.", result["text"])

    def test_ask_about_missing_topic_says_no_evidence(self):
        result, _ = ask("ask", [session("planning", PLANNING)], "What was decided about the office party?")
        self.assertIn("does not say", result["text"])

    def test_decisions_name_owner(self):
        result, _ = ask("decisions", [session("planning", PLANNING)])
        self.assertIn("Priya", result["text"])

    def test_digest_across_two_sessions(self):
        result, _ = ask("digest", [session("planning", PLANNING), session("incident", INCIDENT)])
        self.assertIn("certificate", result["text"].lower())
        self.assertIn("S2 = incident", result["text"])

    def test_two_hour_meeting_stays_interactive(self):
        filler = [("Ben", f"Status item {i}: the team reviewed ticket {1000 + i} and it is still in progress.")
                  for i in range(700)]
        script = filler[:350] + PLANNING + filler[350:]
        result, elapsed = ask("ask", [session("long", script, step_ms=10_000)], "Who owns the crash fixes?")
        self.assertIn("Priya", result["text"])
        self.assertIn("lines matching the question", result["text"])
        self.assertLess(elapsed, TIME_LIMIT_S)
        result, elapsed = ask("summary", [session("long", script, step_ms=10_000)])
        self.assertIn("evenly spaced sample", result["text"])
        self.assertLess(elapsed, TIME_LIMIT_S)

    def test_long_digest_samples_every_session(self):
        filler = [("Ben", f"Status item {i}: ticket {1000 + i} is still in progress.") for i in range(900)]
        sessions = [session("long", filler[:450] + PLANNING + filler[450:], 10_000), session("incident", INCIDENT),
                    session("long2", filler, 10_000)]
        result, elapsed = ask("digest", sessions)
        coverage = result["text"].split("Coverage:")[1]
        self.assertRegex(coverage, r"S1 00:00-.*S2 00:00-.*S3 00:00-")
        self.assertIn("S2", result["text"].split("Coverage:")[0])
        self.assertLess(elapsed, TIME_LIMIT_S)

    def test_bad_request_returns_error_json(self):
        done = subprocess.run([str(RUN)], input="{", capture_output=True, text=True, timeout=60)
        self.assertEqual(json.loads(done.stdout), {"error": "Request is not valid JSON."})


if __name__ == "__main__":
    unittest.main()
