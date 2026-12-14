import type { Segment, SpeakerNames } from "./protocol.ts";

export const captionViews = { bilingual: "Bilingual", english: "English", original: "Original" };
export type CaptionView = keyof typeof captionViews;

export function visibleSegments(segments: readonly Segment[], hideEnglish: boolean) {
  return hideEnglish ? segments.filter((row) => row.language !== "en") : segments;
}

/** The session-local name for the row's speaker, or its original label. */
export function speakerLabel(row: Segment, names: SpeakerNames = {}) {
  return row.speaker && Object.hasOwn(names, row.speaker) ? names[row.speaker] : row.speaker;
}

export function matchesCaption(row: Segment, search: string, names: SpeakerNames = {}) {
  return [row.english, row.original, speakerLabel(row, names)].some((value) => value?.toLocaleLowerCase().includes(search));
}

export function captionLines(row: Segment, view: CaptionView) {
  const english = row.english || (row.language === "en" ? row.original : "");
  const original = row.original;
  if (view === "english") return [{ text: english, language: "en" }];
  if (view === "original") {
    if (row.originalSkipped) return [{ text: "[Original skipped]", language: "en" }];
    return original ? [{ text: original, language: row.language }]
      : [{ text: english, language: "en" }];
  }
  return [
    { text: english, language: "en" },
    { text: original === english ? "" : original, language: row.language },
  ].filter(({ text }) => text);
}


// An uncalibrated review cue. Never present this as a percentage of correct words.
const REVIEW_SCORE = 0.5;
export function reviewLabel(row: Segment) {
  return row.final && row.confidence !== undefined && row.confidence < REVIEW_SCORE ? "Check wording" : "";
}
