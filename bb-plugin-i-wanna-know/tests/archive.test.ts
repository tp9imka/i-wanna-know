import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saveTranscript } from "../src/archive.ts";
import { defaults, type Snapshot } from "../src/protocol.ts";

const first = { id: "1", startMs: 0, endMs: 1234, speaker: "Speaker 1",
  language: "hi", english: "Hello", original: "नमस्ते", final: true };
const session: Snapshot = {
  status: "stopped", ready: true, pending: null, updatedAt: null, generation: 1,
  omitted: true, speakerNames: { "Speaker 1": "Asha" }, options: defaults,
  segments: [first, { ...first, id: "2", language: "en", original: "Morning", english: "Morning" },
    { ...first, id: "3", english: "draft", final: false }],
};

test("saving writes all completed bilingual turns privately outside BB without overwriting", async t => {
  const home = await mkdtemp(join(tmpdir(), "iwk-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const now = new Date("2026-12-14T12:13:14Z");
  for (const invalid of [{ finishing: true }, { status: "listening" as const }, { generation: 2 }, { segments: [] }]) {
    assert.equal((await saveTranscript({ ...session, ...invalid }, 1, home, now)).ok, false);
  }
  assert.deepEqual(await readdir(home), []);
  const saved = await saveTranscript({ ...session, status: "idle" }, 1, home, now);
  assert.equal(saved.ok, true);
  const file = join(home, "I wanna know/Transcripts/2026-12-14T12-13-14.000Z.md");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const body = await readFile(file, "utf8");
  for (const text of ["Asha", "Hello", "नमस्ते", "Morning", "00:00", "Partial transcript", "Unfinished captions"]) {
    assert.ok(body.includes(text));
  }
  assert.ok(!body.includes("draft"));
  assert.equal((await saveTranscript({ ...session, omitted: false }, 1, home, now)).ok, false);
  assert.equal(await readFile(file, "utf8"), body);
});

test("history round trips text, bookmarks and immutable corrections without following links", async t => {
  const { listHistory, readHistory, reviseHistory } = await import("../src/archive.ts");
  const { symlink, writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "iwk-history-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const text = "Update *this* · now\n\n**00:00 · Hindi** \\n <script>";
  const input = { ...session, omitted: false, bookmarks: ["1"], segments: [{ ...first, english: text }] };
  assert.equal((await saveTranscript(input, 1, home, new Date(0))).ok, true);
  const result = await listHistory("ASHa", home);
  assert.equal(result.items.length, 1);
  const entry = result.items[0];
  assert.equal(entry.bookmarks, 1);
  assert.equal(entry.durationMs, 1234);
  assert.equal(entry.partial, false);
  const doc = await readHistory(entry.id, home);
  assert.equal(doc.rows[0].english, text);
  assert.equal(doc.rows[0].original, first.original);
  assert.equal(doc.rows[0].bookmarked, true);
  const edits = [{ id: doc.rows[0].id, speaker: "Ravi", english: "Corrected", bookmarked: false }];
  await assert.rejects(reviseHistory(entry.id, "stale", edits, home));
  const revised = await reviseHistory(entry.id, doc.revision, edits, home);
  assert.equal(revised.rows[0].speaker, "Ravi");
  assert.equal(revised.rows[0].bookmarked, false);
  assert.equal((await readHistory(entry.id, home)).rows[0].english, text);
  assert.equal((await listHistory("corrected", home)).items.length, 1);
  const dir = join(home, "I wanna know/Transcripts");
  const legacy = "2026-01-01T00-00-00.000Z.md";
  await writeFile(join(dir, legacy), "# I wanna know\n\nSaved 2026-01-01T00:00:00.000Z\n\n**01:01 · Hindi · Asha**\n\nHi\\!\n\nनमस्ते\n");
  const old = await readHistory(legacy, home);
  assert.equal(old.legacy, true);
  assert.equal(old.rows[0].english, "Hi!");
  assert.equal(old.rows[0].startMs, 61000);
  assert.equal(old.entry.durationMs, null);
  const link = "2026-01-02T00-00-00.000Z.md";
  await symlink(join(dir, legacy), join(dir, link));
  await assert.rejects(readHistory(link, home));
  await assert.rejects(readHistory("../" + legacy, home));
  assert.equal((await listHistory("", home)).items.length, 3);
});

test("a corrected copy keeps the conversation date and a blank source is readable", async t => {
  const { listHistory, readHistory, reviseHistory } = await import("../src/archive.ts");
  const home = await mkdtemp(join(tmpdir(), "iwk-edit-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await saveTranscript({ ...session, segments: [first] }, 1, home, new Date(0));
  const [entry] = (await listHistory("", home)).items;
  const doc = await readHistory(entry.id, home);
  const copy = await reviseHistory(entry.id, doc.revision, [{ id: "0", original: "   " }], home);
  assert.equal(copy.rows[0].original, "");
  assert.equal(copy.entry.savedAt, entry.savedAt);
  assert.equal(copy.entry.conversation, entry.id);
});

test("low-power archives identify missing text, preserving confidence only until corrected", async t => {
  const { listHistory, readHistory, reviseHistory } = await import("../src/archive.ts");
  const home = await mkdtemp(join(tmpdir(), "iwk-low-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await saveTranscript({ ...session, omitted: false, segments: [
    { ...first, original: "", originalSkipped: true, confidence: 0.43 }
  ] }, 1, home, new Date(0));
  const [entry] = (await listHistory("", home)).items;
  assert.ok(entry.partial);
  const doc = await readHistory(entry.id, home);
  assert.equal(doc.rows[0].confidence, 0.43);
  assert.equal(doc.rows[0].originalSkipped, true);
  const copy = await reviseHistory(entry.id, doc.revision, [{ id: "0", original: "नमस्ते", english: "Hi" }], home);
  assert.equal(copy.rows[0].confidence, undefined);
  assert.equal(copy.rows[0].originalSkipped, undefined);
});
