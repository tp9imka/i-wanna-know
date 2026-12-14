import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { speakerLabel, matchesCaption } from "./captions.ts";
import { markdown, timecode } from "./export.ts";
import { cleanSpeakerName, languageName, languages, type Reply, type Snapshot } from "./protocol.ts";
import { fileId, rowSchema, type Doc, type Edit, type Row } from "./library.ts";

const folder = "I wanna know/Transcripts";
const maxBytes = 64 * 1024 * 1024;
const invalid = () => new Error("Transcript unavailable or invalid.");
const encode = (s: string) => markdown(s).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
const decode = (s: string) => s.replace(/\\(.)/g, (_, c) => c === "n" ? "\n" : c === "r" ? "\r" : c);

// Store timing and field presence alongside the readable Markdown, without duplicating the text.
function render(row: Row) {
  const { startMs, endMs, language, speaker, english, original, bookmarked } = row;
  const label = [timecode(startMs), languageName(language), speaker].filter(Boolean).join(" · ");
  const shape = row.originalSkipped ? "skipped" : english === original ? "same" : !original ? "en" : !english ? "src" : "both";
  const lines = shape === "both" ? [english, original] : [english || original];
  const metadata = `<!-- iwk ${startMs} ${endMs} ${encodeURIComponent(language)} ${shape} ${row.confidence ?? "na"} -->`;
  return [`**${encode(label)}**${bookmarked ? " ★" : ""} ${metadata}`, ...lines.map(encode)].join("\n\n");
}

async function location(home: string, create = false) {
  const directory = join(home, folder);
  for (const path of [join(home, "I wanna know"), directory]) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw invalid();
  }
  return directory;
}

async function write(rows: Row[], note: string, home: string, now: Date) {
  const stamp = now.toISOString();
  const id = stamp.replace(/:/g, "-") + ".md";
  const body = `# I wanna know\n\nSaved ${stamp}${note}\n\n${rows.map(render).join("\n\n")}\n`;
  if (!rows.length || Buffer.byteLength(body) > maxBytes) throw invalid();
  const file = join(await location(home, true), id);
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
  } catch (error) {
    await unlink(file);
    throw error;
  } finally {
    await handle.close();
  }
  return id;
}

export async function saveTranscript(session: Snapshot, generation: number, home = homedir(), now = new Date()): Promise<Reply> {
  if (session.generation !== generation || session.pending || session.finishing ||
      !["idle", "stopped", "error"].includes(session.status)) {
    return { ok: false, message: "Wait for the current session to stop before saving." };
  }
  const marks = new Set(session.bookmarks);
  const rows = session.segments.filter(row => row.final && (row.english.trim() || row.original.trim()))
    .map(row => ({ ...row, speaker: speakerLabel(row, session.speakerNames), bookmarked: marks.has(row.id) }))
    .sort((a, b) => a.startMs - b.startMs);
  if (!rows.length) return { ok: false, message: "No finished captions to save." };
  const notes = [];
  if (session.omitted) notes.push("Earlier captions exceeded the memory limit.");
  if (session.segments.some(row => !row.final)) notes.push("Unfinished captions were excluded.");
  if (rows.some(row => row.originalSkipped)) notes.push("Low power skipped some originals.");
  if (session.status === "error") notes.push("Capture ended with an error.");
  const note = notes.length ? "\n\n> Partial transcript. " + notes.join(" ") : "";
  try {
    const id = await write(rows, note, home, now);
    return { ok: true, message: `Saved ${notes.length ? "partial transcript " : ""}~/${folder}/${id}` };
  } catch {
    return { ok: false, message: `Could not save to ~/${folder}. Check folder access or use Export.` };
  }
}

function parse(body: string, id: string): Doc {
  const blocks = body.replace(/\n$/, "").split("\n\n");
  if (blocks[0] !== "# I wanna know" || !blocks[1]?.startsWith("Saved ")) throw invalid();
  let savedAt = blocks[1].slice(6);
  if (new Date(savedAt).toISOString().replace(/:/g, "-") + ".md" !== id) throw invalid();
  const partial = blocks[2]?.startsWith("> Partial transcript.");
  let index = partial ? 3 : 2;
  let conversation: string | undefined;
  if (blocks[index]?.startsWith("Copy of ")) {
    conversation = fileId.parse(blocks[index++].slice(8));
    savedAt = conversation.slice(0, 11) + conversation.slice(11, 19).replace(/-/g, ":") + conversation.slice(19, -3);
    if (new Date(savedAt).toISOString() !== savedAt) throw invalid();
  }
  const legacy = !blocks[index]?.includes("<!-- iwk ");
  const rows: Row[] = [];
  let durationMs = 0;
  while (index < blocks.length) {
    const m = /^\*\*(.+)\*\*( ★)?(?: <!-- iwk ([\d.]+) ([\d.]+) (\S+) (both|same|src|en|skipped) ([\d.]+|na) -->)?$/.exec(blocks[index++]);
    if (!m || legacy !== !m[3]) throw invalid();
    const [stamp, name, ...speaker] = decode(m[1]).split(" · ");
    const startMs = legacy ? stamp.split(":").reduce((n, v) => n * 60 + Number(v), 0) * 1000 : Number(m[3]);
    const endMs = legacy ? startMs : Number(m[4]);
    const language = legacy ? Object.entries(languages).find(([, v]) => v === name)?.[0] ?? "und" : decodeURIComponent(m[5]);
    const first = decode(blocks[index++]);
    const shape = m[6] ?? (blocks[index] && !blocks[index].startsWith("**") ? "both" : language === "en" ? "same" : "en");
    const original = shape === "both" ? decode(blocks[index++]) : shape === "en" || shape === "skipped" ? "" : first;
    rows.push(rowSchema.parse({ id: String(rows.length), startMs, endMs, language, ...(speaker.length && { speaker: speaker.join(" · ") }),
      ...(shape === "skipped" && { originalSkipped: true }),
      ...(m[7] && m[7] !== "na" && { confidence: Number(m[7]) }),
      english: shape === "src" ? "" : first, original, final: true, bookmarked: Boolean(m[2]) }));
    durationMs = Math.max(durationMs, endMs);
  }
  if (!rows.length) throw invalid();
  const entry = { id, ...(conversation && { conversation }), savedAt, partial, count: rows.length, durationMs: legacy ? null : durationMs,
    languages: [...new Set(rows.map(row => row.language))],
    speakers: [...new Set(rows.flatMap(row => row.speaker ? [row.speaker] : []))],
    bookmarks: rows.filter(r => r.bookmarked).length, preview: (rows[0].english || rows[0].original).slice(0, 160) };
  return { entry, rows, legacy, revision: createHash("sha256").update(body).digest("hex") };
}

export async function readHistory(id: string, home = homedir()): Promise<Doc> {
  if (!fileId.safeParse(id).success) throw invalid();
  try {
    const file = await open(join(await location(home), id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1) throw invalid();
      return parse(await file.readFile("utf8"), id);
    } finally {
      await file.close();
    }
  } catch {
    throw invalid();
  }
}

export async function listHistory(query: string, home = homedir()) {
  const items: Doc["entry"][] = [];
  let failed = 0;
  const search = query.trim().toLocaleLowerCase();
  let ids: string[];
  try {
    ids = await readdir(await location(home));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { items, failed };
    throw invalid();
  }
  for (const id of ids.sort().reverse()) {
    if (!fileId.safeParse(id).success) continue;
    try {
      const { rows, entry } = await readHistory(id, home);
      const match = rows.find(row => matchesCaption(row, search));
      if (!search || match) {
        if (match && search) entry.preview = (match.english || match.original).slice(0, 160);
        items.push(entry);
      }
    } catch {
      failed++;
    }
  }
  return { items, failed };
}

export async function reviseHistory(id: string, revision: string, edits: Edit[], home = homedir()) {
  const doc = await readHistory(id, home);
  if (doc.legacy || doc.revision !== revision || !edits.length) throw invalid();
  for (const edit of edits) {
    const row = doc.rows[Number(edit.id)];
    if (!row || row.id !== edit.id) throw invalid();
    if (edit.speaker !== undefined) {
      const name = cleanSpeakerName(edit.speaker);
      if (name === null) throw invalid();
      row.speaker = name || undefined;
    }
    if (edit.english !== undefined && edit.english !== row.english) delete row.confidence;
    row.english = edit.english?.trim() ?? row.english;
    row.original = edit.original?.trim() ?? row.original;
    if (row.original.trim()) delete row.originalSkipped;
    row.bookmarked = edit.bookmarked ?? row.bookmarked;
    if (!row.english.trim() && !row.original.trim()) throw invalid();
  }
  try {
    const note = doc.entry.partial ? "\n\n> Partial transcript. Edited copy." : "";
    const copy = await write(doc.rows, note + "\n\nCopy of " + (doc.entry.conversation ?? id), home, new Date());
    return await readHistory(copy, home);
  } catch {
    throw invalid();
  }
}
