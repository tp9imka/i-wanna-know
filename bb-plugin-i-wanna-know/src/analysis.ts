import { readHistory } from "./archive.ts";
import { speakerLabel } from "./captions.ts";
import type { SpawnHelper } from "./helper.ts";
import type { Snapshot } from "./protocol.ts";

const MAX_REQUEST = 16 * 1024 * 1024;
const MAX_RESPONSE = 128 * 1024;
const TIMEOUT_MS = 60_000;
const RECENT_MS = 3 * 60_000;
const failed = "Local analysis failed. Check insights/setup.";
type Request = { ids: string[]; mode: string; question: string; generation?: number };

export class Analysis {
  private active = false;
  private child?: ReturnType<SpawnHelper>;
  private closed = false;

  constructor(private path: string, private spawn: SpawnHelper) {}

  async run(request: Request, live: () => Snapshot, signal?: AbortSignal) {
    if (this.closed || this.active) return "Local analysis is busy. Try again shortly.";
    const abort = () => this.child?.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    this.active = true;
    try {
      const { mode, ids, question } = request;
      const sessions: { id: string; rows: { startMs: number; english: string; speaker?: string }[]; savedAt?: string }[] = [];
      if (mode === "catchup") {
        const { generation, segments, speakerNames } = live();
        if (generation !== request.generation) return "The conversation changed.";
        const cutoff = (segments.at(-1)?.endMs ?? 0) - RECENT_MS;
        const rows = segments.filter(row => row.final && row.endMs >= cutoff)
          .map(row => ({ startMs: row.startMs, english: row.english, speaker: speakerLabel(row, speakerNames) }));
        sessions.push({ id: "Recent captions", rows });
      } else {
        if (!ids.length || (mode === "ask" && !question.trim())) return "Select a conversation and enter a question.";
        let size = 0;
        for (const id of [...new Set(ids)].sort()) {
          const doc = await readHistory(id);
          const rows = doc.rows.map(({ startMs, english, speaker }) => ({ startMs, english, speaker }));
          size += Buffer.byteLength(JSON.stringify(rows));
          if (size >= MAX_REQUEST) return "Choose fewer conversations.";
          sessions.push({ id, rows, savedAt: doc.entry.savedAt });
        }
      }
      if (this.closed || signal?.aborted) return failed;
      sessions.sort((a, b) => (a.savedAt ?? "").localeCompare(b.savedAt ?? ""));
      const input = JSON.stringify({ mode, question, sessions });
      if (Buffer.byteLength(input) > MAX_REQUEST) return "Choose fewer conversations.";
      return await this.invoke(input);
    } catch {
      return failed;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.active = false;
      this.child = undefined;
    }
  }

  close() {
    this.closed = true;
    this.child?.kill("SIGKILL");
  }

  private invoke(input: string): Promise<string> {
    return new Promise(resolve => {
      const child = this.child = this.spawn(this.path);
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve("Analysis timed out. Try a shorter selection.");
      }, TIMEOUT_MS);
      let output = "";
      child.stderr.on("error", () => {}).resume();
      child.stdin.on("error", () => child.kill("SIGKILL"));
      child.stdout.on("error", () => child.kill("SIGKILL"));
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (output.length + chunk.length > MAX_RESPONSE) child.kill("SIGKILL");
        else output += chunk;
      });
      child.on("error", () => { clearTimeout(timer); resolve(failed); });
      child.once("close", code => {
        clearTimeout(timer);
        try {
          const result = JSON.parse(output);
          resolve(code === 0 && typeof result?.text === "string" && result.text.trim() ? result.text : failed);
        } catch {
          resolve(failed);
        }
      });
      child.stdin.end(input);
    });
  }
}
