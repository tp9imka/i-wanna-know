import { mkdir, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { exportTranscript } from "./export.ts";
import type { Reply, Snapshot } from "./protocol.ts";

const folder = "I wanna know/Transcripts";

export async function saveTranscript(session: Snapshot, generation: number, home = homedir(), now = new Date()): Promise<Reply> {
  if (session.generation !== generation || session.pending || session.finishing ||
      !["idle", "stopped", "error"].includes(session.status)) {
    return { ok: false, message: "Wait for the current session to stop before saving." };
  }
  if (!session.segments.some(row => row.final && (row.english.trim() || row.original.trim()))) {
    return { ok: false, message: "No finished captions to save." };
  }
  const markdown = exportTranscript("md", session.segments, false, "bilingual", session.speakerNames);
  const notes = [];
  if (session.omitted) notes.push("Earlier captions exceeded the memory limit.");
  if (session.segments.some(row => !row.final)) notes.push("Unfinished captions were excluded.");
  const note = notes.length ? "\n\n> Partial transcript. " + notes.join(" ") : "";
  const header = `# I wanna know\n\nSaved ${now.toISOString()}${note}`;
  const filename = now.toISOString().replace(/:/g, "-") + ".md";
  const directory = join(home, folder);
  const file = join(directory, filename);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const handle = await open(file, "wx", 0o600);
    try {
      await handle.writeFile(markdown.replace(/^# I wanna know/, header));
      await handle.sync();
    } catch (error) {
      await unlink(file);
      throw error;
    } finally {
      await handle.close();
    }
    return { ok: true, message: `Saved ${notes.length ? "partial transcript " : ""}~/${folder}/${filename}` };
  } catch {
    return { ok: false, message: `Could not save to ~/${folder}. Check folder access or use Export.` };
  }
}
