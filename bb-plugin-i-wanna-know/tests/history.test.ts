import assert from "node:assert/strict";
import test from "node:test";
import {
  applyEdits, dayKey, dayLabel, durationLabel, groupByDay, insightScope, keepEdits, renameSpeaker,
  setEdit, speakerCounts, type Entry, type Row,
} from "../src/historyModel.ts";

// Synthetic rows only; no real transcripts.
const row = (id: string, speaker?: string): Row => ({
  id, startMs: 0, endMs: 1, language: "hi", original: `o${id}`, english: `e${id}`, final: true, bookmarked: false,
  ...(speaker ? { speaker } : {}),
});
const entry = (id: string, savedAt: string): Entry => ({
  id, savedAt, durationMs: null, languages: [], speakers: [], count: 1, bookmarks: 0, partial: false, preview: "",
});

test("days are local calendar days", () => {
  const late = new Date(2026, 11, 14, 23, 59);
  assert.equal(dayKey(late.toISOString()), "2026-12-14");
  assert.equal(dayKey("not a date"), "");
  const now = new Date(2026, 11, 14, 9);
  assert.equal(dayLabel("2026-12-14", now), "Today");
  assert.equal(dayLabel("2026-12-13", now), "Yesterday");
  assert.match(dayLabel("2025-03-02", now), /2025/);
});

test("groups newest first and caps insights at 20 newest sessions", () => {
  const items = Array.from({ length: 25 }, (_, i) => entry(`s${i}`, new Date(2026, 11, 1 + (i % 3), i).toISOString()));
  const groups = groupByDay(items);
  assert.deepEqual(groups.map((group) => group.day), ["2026-12-03", "2026-12-02", "2026-12-01"]);
  assert.equal(groups.flatMap((group) => group.entries).length, 25);
  const scope = insightScope(items);
  assert.equal(scope.ids.length, 20);
  assert.equal(scope.total, 25);
  assert.equal(scope.ids[0], "s23");
});

test("edits drop fields reset to the saved value", () => {
  const first = row("1", "Asha");
  let edits = setEdit({}, first, { english: "fixed" });
  assert.deepEqual(edits, { 1: { id: "1", english: "fixed" } });
  edits = setEdit(edits, first, { bookmarked: true });
  edits = setEdit(edits, first, { english: "e1" });
  assert.deepEqual(edits, { 1: { id: "1", bookmarked: true } });
  assert.deepEqual(setEdit(edits, first, { bookmarked: false }), {});
});

test("an empty speaker clears it and renaming all rows merges speakers", () => {
  const rows = [row("1", "Speaker 1"), row("2", "Speaker 2"), row("3", "Speaker 1"), row("4")];
  const cleared = applyEdits(rows, setEdit({}, rows[0], { speaker: "" }));
  assert.equal("speaker" in cleared[0], false);
  const merged = renameSpeaker(rows, {}, "Speaker 2", "Speaker 1");
  assert.deepEqual(Object.values(merged), [{ id: "2", speaker: "Speaker 1" }]);
  assert.deepEqual(speakerCounts(applyEdits(rows, merged)), [["Speaker 1", 3]]);
  // A row renamed by hand is then renamed with the rest of its new group.
  const renamed = renameSpeaker(rows, merged, "Speaker 1", "Asha");
  assert.deepEqual(applyEdits(rows, renamed).map((r) => r.speaker), ["Asha", "Asha", "Asha", undefined]);
});

test("edits survive a reload only for rows that still exist and still differ", () => {
  const rows = [row("1"), row("2")];
  const edits = { 1: { id: "1", english: "x" }, 9: { id: "9", english: "gone" }, 2: { id: "2", english: "y" } };
  assert.deepEqual(keepEdits([rows[0], { ...rows[1], english: "y" }], edits), { 1: { id: "1", english: "x" } });
});

test("durations", () => {
  assert.equal(durationLabel(null), "");
  assert.equal(durationLabel(20_000), "<1 min");
  assert.equal(durationLabel(125 * 60_000), "2 h 5 min");
});

test("daily digest uses the most recent matching revision only", () => {
  const time = new Date(0).toISOString();
  const current = { ...entry("3", time), conversation: "1" };
  assert.deepEqual(insightScope([entry("1", time), current, { ...current, id: "2" }]), { ids: ["3"], total: 1 });
});
