import type { Segment } from "./protocol.ts";

export const captionViews = { bilingual: "Bilingual", english: "English", original: "Original" };
export type CaptionView = keyof typeof captionViews;

export function visibleSegments(segments: readonly Segment[], hideEnglish: boolean) {
  return hideEnglish ? segments.filter((row) => row.language !== "en") : segments;
}

export function matchesCaption(row: Segment, search: string) {
  return [row.english, row.original, row.speaker].some((value) => value?.toLocaleLowerCase().includes(search));
}

export function captionLines(row: Segment, view: CaptionView) {
  const english = row.english || (row.language === "en" ? row.original : "");
  const original = row.original;
  if (view === "english") return [{ text: english, language: "en" }];
  if (view === "original") {
    return original ? [{ text: original, language: row.language }]
      : [{ text: english, language: "en" }];
  }
  return [
    { text: english, language: "en" },
    { text: original === english ? "" : original, language: row.language },
  ].filter(({ text }) => text);
}
