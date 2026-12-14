import type { Doc, Edit, Row } from "./library.ts";
export type { Doc, Edit, Row };
export type Entry = Doc["entry"];
export type Edits = Record<string, Edit>;

export const MAX_INSIGHT_SESSIONS = 20;

/** Local calendar day as YYYY-MM-DD, the same form <input type="date"> uses. */
export function dayKey(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function dayLabel(key: string, now = new Date()) {
  if (!key) return "Unknown date";
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((today.getTime() - date.getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "short", month: "long", day: "numeric", ...(year === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

const byNewest = (a: Entry, b: Entry) => Date.parse(b.savedAt) - Date.parse(a.savedAt) || b.id.localeCompare(a.id);

export function sortEntries(items: readonly Entry[]) {
  return [...items].sort(byNewest);
}

export function groupByDay(items: readonly Entry[]) {
  const groups = new Map<string, Entry[]>();
  for (const entry of sortEntries(items)) {
    const key = dayKey(entry.savedAt);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups].map(([day, entries]) => ({ day, entries }));
}

/** Insights read at most MAX_INSIGHT_SESSIONS conversations: the newest ones in scope. */
export function insightScope(items: readonly Entry[]) {
  const latest = new Map<string, string>();
  for (const entry of sortEntries(items)) {
    const key = entry.conversation ?? entry.id;
    if (!latest.has(key)) latest.set(key, entry.id);
  }
  return { ids: [...latest.values()].slice(0, MAX_INSIGHT_SESSIONS), total: latest.size };
}

export function durationLabel(ms: number | null) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "<1 min";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const current = (row: Row, key: Exclude<keyof Edit, "id">) => key === "speaker" ? row.speaker ?? "" : row[key];

/** Adds a change for one row. A field set back to its saved value is dropped, and so is an empty edit. */
export function setEdit(edits: Edits, row: Row, patch: Omit<Edit, "id">): Edits {
  const next: Edit = { ...edits[row.id], ...patch, id: row.id };
  for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
    if (next[key] === current(row, key)) delete next[key];
  }
  const { [row.id]: _, ...rest } = edits;
  return Object.keys(next).length > 1 ? { ...rest, [row.id]: next } : rest;
}

export function applyEdits(rows: readonly Row[], edits: Edits): Row[] {
  return rows.map((row) => {
    const edit = edits[row.id];
    if (!edit) return row;
    const { id: _, speaker, ...fields } = edit;
    const next = { ...row, ...fields };
    if (speaker === undefined) return next;
    if (speaker) return { ...next, speaker };
    const { speaker: __, ...cleared } = next;
    return cleared;
  });
}

/** Renames every row shown as `from`; renaming to a name already in use merges the two speakers. */
export function renameSpeaker(rows: readonly Row[], edits: Edits, from: string, to: string): Edits {
  const shown = applyEdits(rows, edits);
  return rows.reduce((next, row, index) => (shown[index].speaker ?? "") === from
    ? setEdit(next, row, { speaker: to }) : next, edits);
}

export function speakerCounts(rows: readonly Row[]) {
  const counts = new Map<string, number>();
  for (const row of rows) if (row.speaker) counts.set(row.speaker, (counts.get(row.speaker) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Keeps edits whose row still exists, so a reload after a conflict does not drop the user's work. */
export function keepEdits(rows: readonly Row[], edits: Edits): Edits {
  return rows.reduce((next, row) => {
    const { id: _, ...patch } = edits[row.id] ?? { id: row.id };
    return setEdit(next, row, patch);
  }, {} as Edits);
}

export function speakerColor(speaker: string) {
  let color = 0;
  for (const char of speaker) color = (color * 31 + char.codePointAt(0)!) % 6;
  return color;
}
