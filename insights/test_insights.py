import json
import unittest

from insights import (NO_EVIDENCE, BadRequest, analyse, coverage, lines_of, parse, select, timecode,
                      TRANSCRIPT_BUDGET_CHARS)


def request(mode="summary", question="", sessions=None):
    sessions = sessions if sessions is not None else [
        {"id": "a", "rows": [{"startMs": 5000, "english": "We ship on Friday.", "speaker": "Ana"},
                             {"startMs": 1000, "english": "Hello all."}]}]
    return json.dumps({"mode": mode, "question": question, "sessions": sessions}).encode()


def long_session(sid, count, word="filler", needle=None):
    rows = [{"startMs": i * 10_000, "english": f"{word} remark number {i} about nothing in particular " * 3}
            for i in range(count)]
    if needle is not None:
        rows[needle]["english"] = "The database migration is blocked by the vendor contract."
    return {"id": sid, "rows": rows}


class ParseTests(unittest.TestCase):
    def test_rejects_bad_requests(self):
        for raw in [b"not json", b"[]", request(mode="poem"), request(mode="ask"),
                    json.dumps({"mode": "summary", "sessions": [{"id": 1, "rows": []}]}).encode(),
                    json.dumps({"mode": "summary", "sessions": [{"id": "a", "rows": [{"startMs": -1,
                                                                                      "english": "x"}]}]}).encode(),
                    json.dumps({"mode": "summary", "sessions": [{"id": "a", "rows": [{"startMs": True,
                                                                                      "english": "x"}]}]}).encode()]:
            with self.assertRaises(BadRequest):
                parse(raw)

    def test_sorts_rows_and_drops_blank_lines(self):
        sessions = [{"id": "a", "rows": [{"startMs": 9, "english": "b"}, {"startMs": 1, "english": "  "},
                                         {"startMs": 2, "english": "a  \n x"}]}]
        _, _, parsed = parse(request(sessions=sessions))
        self.assertEqual(parsed[0]["rows"], [(2, "", "a x"), (9, "", "b")])

    def test_timecode_matches_plugin_format(self):
        self.assertEqual([timecode(0), timecode(61_500), timecode(3_725_000)], ["00:00", "01:01", "01:02:05"])


class SelectTests(unittest.TestCase):
    def test_keeps_everything_when_it_fits(self):
        lines = lines_of(parse(request())[2])
        self.assertEqual(select("summary", "", lines), (lines, "all"))

    def test_ask_retrieves_matching_line_from_long_transcript(self):
        lines = lines_of(parse(request(sessions=[long_session("a", 2000, needle=1500)]))[2])
        chosen, how = select("ask", "What blocks the database migration?", lines)
        self.assertIn("migration", " ".join(line[3] for line in chosen))
        self.assertEqual(how, "lines matching the question")

    def test_ask_without_matches_falls_back_to_sample_and_says_so(self):
        lines = lines_of(parse(request(sessions=[long_session("a", 2000)]))[2])
        chosen, how = select("ask", "budget for marketing?", lines)
        self.assertIn("no lines matched", how)
        self.assertLessEqual(sum(len(line[3]) + 1 for line in chosen), TRANSCRIPT_BUDGET_CHARS)

    def test_summary_samples_whole_span_within_budget(self):
        lines = lines_of(parse(request(sessions=[long_session("a", 2000)]))[2])
        chosen, _ = select("summary", "", lines)
        self.assertLessEqual(sum(len(line[3]) + 1 for line in chosen), TRANSCRIPT_BUDGET_CHARS)
        self.assertEqual(chosen[0], lines[0])
        self.assertGreater(chosen[-1][1], 1900)

    def test_catchup_takes_latest_lines(self):
        lines = lines_of(parse(request(sessions=[long_session("a", 500), long_session("b", 500)]))[2])
        chosen, how = select("catchup", "", lines)
        self.assertEqual((chosen[-1], how), (lines[-1], "most recent"))

    def test_digest_never_empty_even_with_many_long_sessions(self):
        sessions = [{"id": str(i), "rows": [{"startMs": 0, "english": "y" * 400}] * 3} for i in range(300)]
        lines = lines_of(parse(request(mode="digest", sessions=sessions))[2])
        chosen, _ = select("digest", "", lines)
        self.assertEqual(len({line[0] for line in chosen}), TRANSCRIPT_BUDGET_CHARS // 120)
        self.assertEqual(chosen[-1][0], 299)
        self.assertLessEqual(sum(len(line[3]) + 1 for line in chosen), TRANSCRIPT_BUDGET_CHARS)

    def test_digest_covers_every_session(self):
        lines = lines_of(parse(request(sessions=[long_session(s, 800) for s in "abc"]))[2])
        chosen, _ = select("digest", "", lines)
        self.assertEqual({line[0] for line in chosen}, {0, 1, 2})


class AnalyseTests(unittest.TestCase):
    def test_reports_coverage_and_drops_invented_citations(self):
        seen = []

        def fake(messages):
            seen.append(messages)
            return "- Ship Friday [S1 00:05]\n- Made up [S1 09:59]"

        text = analyse(request(), fake)
        self.assertIn("[S1 00:05]", text)
        self.assertNotIn("09:59", text)
        self.assertIn("Coverage: read 2 of 2 lines. Sessions: S1 = a.", text)
        self.assertIn("[S1 00:05] Ana: We ship on Friday.", seen[0][1]["content"])

    def test_appends_exact_cited_lines_and_keeps_known_refs_in_lists(self):
        text = analyse(request(), lambda _: "- Ship Friday [S1 00:05, S1 07:00]\n- Hi [S1 00:01]")
        self.assertIn("- Ship Friday [S1 00:05]", text)
        self.assertIn("Sources:\n[S1 00:01] Speaker: Hello all.\n[S1 00:05] Ana: We ship on Friday.", text)

    def test_preserves_cited_rows_with_the_same_timestamp(self):
        sessions = [{"id": "test", "rows": [{"startMs": 1, "english": "One"}, {"startMs": 501, "english": "Two"}]}]
        text = analyse(request(sessions=sessions), lambda _: "- Spoken [S1 00:00]")
        self.assertIn("Speaker: One", text)
        self.assertIn("Speaker: Two", text)

    def test_sources_are_bounded(self):
        sessions = [{"id": "a", "rows": [{"startMs": i * 1000, "english": "x" * 400} for i in range(10)]}]
        answer = " ".join(f"[S1 00:0{i}]" for i in range(10))
        text = analyse(request(sessions=sessions), lambda _: answer)
        self.assertIn("(+4 more cited lines)", text)
        self.assertNotIn("x" * 200, text.split("Sources:")[1])

    def test_ask_answer_without_valid_citation_is_no_evidence(self):
        text = analyse(request(mode="ask", question="When?"), lambda _: "- Launch moved to May [S1 09:59]")
        self.assertTrue(text.startswith(NO_EVIDENCE + "\n\nCoverage"))

    def test_summary_drops_an_invented_point_with_a_real_but_unrelated_timestamp(self):
        text = analyse(request(), lambda _: "- Ship Friday [S1 00:05]\n- Moved the launch date to April [S1 00:01]")
        self.assertNotIn("April", text)

    def test_summary_keeps_distinct_text_amid_repetition(self):
        lines = lines_of(parse(request(sessions=[long_session("a", 2000, needle=758)]))[2])
        chosen, _ = select("summary", "", lines)
        self.assertIn("migration", " ".join(line[3] for line in chosen))

    def test_empty_transcript_does_not_call_model(self):
        self.assertEqual(analyse(request(sessions=[]), None), "No transcript lines to analyse.")

    def test_empty_model_answer_is_no_evidence(self):
        self.assertTrue(analyse(request(), lambda _: "  ").startswith(NO_EVIDENCE))

    def test_partial_coverage_names_method_and_span(self):
        sessions = parse(request(sessions=[long_session("a", 2000)]))[2]
        lines = lines_of(sessions)
        chosen, how = select("summary", "", lines)
        self.assertRegex(coverage(sessions, lines, chosen, how),
                         r"read \d+ of 2000 lines \(\d+%, evenly spaced sample; S1 00:00-\d\d:\d\d:\d\d\)")


if __name__ == "__main__":
    unittest.main()
