import { captionLines, speakerLabel, visibleSegments, type CaptionView } from "./captions.ts";
import { languageName, type Segment, type SpeakerNames } from "./protocol.ts";

export const formats = { md: "Markdown", txt: "Plain text", json: "JSON", srt: "SRT", vtt: "WebVTT" };
export type Format = keyof typeof formats;

export function timecode(ms: number, precision: "s" | "ms" = "s") {
  const seconds = Math.floor(ms / 1000);
  const hours = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const rest = String(seconds % 60).padStart(2, "0");
  const timestamp = precision === "ms" || seconds >= 3600 ? `${hours}:${minutes}:${rest}` : `${minutes}:${rest}`;
  return precision === "ms" ? `${timestamp}.${String(Math.floor(ms) % 1000).padStart(3, "0")}` : timestamp;
}

export const markdown = (text: string) => text.replace(/[\\`*_{}\[\]<>()#+.!|~>-]/g, "\\$&");
const caption = (text: string) => text.replace(/[\r\n]+/g, "\n").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] ?? c).trim();

export function exportTranscript(format: Format, segments: readonly Segment[], hideEnglish: boolean, view: CaptionView = "bilingual", names: SpeakerNames = {}): string {
  const rows = visibleSegments(segments, hideEnglish).map((row) => {
    const speaker = speakerLabel(row, names);
    return speaker === row.speaker ? row : { ...row, speaker, speakerId: row.speaker };
  }).filter((row) => row.final && captionLines(row, view).some(({ text }) => text.trim())).sort((a, b) => a.startMs - b.startMs);
  if (format === "json") {
    return JSON.stringify(rows.map(({ english, original, ...row }) => ({
      ...row, ...(view !== "original" ? { english } : {}), ...(view !== "english" ? { original } : {}),
    })), null, 2) + "\n";
  }
  if (format === "srt" || format === "vtt") {
    const stamp = (ms: number) => format === "srt" ? timecode(ms, "ms").replace(".", ",") : timecode(ms, "ms");
    const cues = rows.map((row, index) => {
      const start = Math.floor(row.startMs);
      const end = Math.max(start + 1, Math.floor(row.endMs));
      const text = captionLines(row, view).map(({ text }) => caption(text)).filter(Boolean).join("\n");
      const prefix = row.speaker ? `${caption(row.speaker).replace(/\n/g, " ")}: ` : "";
      return `${index + 1}\n${stamp(start)} --> ${stamp(end)}\n${prefix}${text}`;
    }).join("\n\n");
    return (format === "vtt" ? "WEBVTT\n\n" : "") + cues + "\n";
  }
  const blocks = rows.map((row) => {
    const label = [timecode(row.startMs), languageName(row.language), row.speaker].filter(Boolean).join(" · ");
    const lines = captionLines(row, view).map(({ text }) => text).filter(Boolean);
    return format === "md"
      ? `**${markdown(label)}**\n\n${lines.map(markdown).join("\n\n")}`
      : [label, ...lines].join("\n");
  }).join("\n\n");
  return (format === "md" ? "# I wanna know\n\n" : "") + blocks + "\n";
}
