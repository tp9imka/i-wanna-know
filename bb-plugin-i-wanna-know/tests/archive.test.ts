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
