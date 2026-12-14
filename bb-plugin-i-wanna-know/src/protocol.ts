import { z } from "zod";

export const languages = {
  auto: "Auto-detect",
  hi: "Hindi",
  ta: "Tamil",
  te: "Telugu",
  ml: "Malayalam",
  kn: "Kannada",
  en: "English",
};

const optionsSchema = z.object({
  language: z.enum(["auto", "hi", "ta", "te", "ml", "kn", "en"]),
  hideEnglish: z.boolean(),
  speakers: z.boolean(),
  lowPower: z.boolean().optional(),
  vocabulary: z.string().max(256).regex(/^[^\x00-\x1f]*$/).optional(),
  deviceId: z.string().max(256).optional(),
  overlayFont: z.number().int().min(14).max(32).optional(),
  overlayOpacity: z.number().min(.5).max(1).optional(),
  overlayLines: z.number().int().min(1).max(6).optional(),
});

export type Options = z.infer<typeof optionsSchema>;
export const defaults: Options = { language: "auto", hideEnglish: true, speakers: false };
export const MAX_SPEAKER_ID = 96;
export const MAX_SPEAKER_NAME = 48;
export const MAX_NAMED_SPEAKERS = 32;
export type SpeakerNames = Record<string, string>;

export const cmdSchema = z.union([
  z.object({ cmd: z.literal("bookmark"), id: z.string().min(1).max(192), generation: z.number().int().nonnegative(), marked: z.boolean() }).strict(),
  optionsSchema.partial().extend({ cmd: z.enum(["start", "configure"]) }).strict(),
  z.object({ cmd: z.enum(["stop", "pause", "resume", "clear", "toggleOverlay", "devices"]) }).strict(),
  // An empty name restores the original label. The generation rejects edits made against an older transcript.
  z.object({
    cmd: z.literal("renameSpeaker"),
    speaker: z.string().min(1).max(MAX_SPEAKER_ID),
    name: z.string().max(4 * MAX_SPEAKER_NAME),
    generation: z.number().int().nonnegative(),
  }).strict(),
]);
export type Command = z.infer<typeof cmdSchema>;
// epoch counts the helper's clear events since launch, so names never cross into a newer session.
export type WireCommand = Exclude<Command, { cmd: "renameSpeaker" | "bookmark" }> | { cmd: "quit" } |
  { cmd: "speakerNames"; epoch: number; names: SpeakerNames };

/** Returns the cleaned name, "" to restore the original, or null when it is too long. */
export function cleanSpeakerName(raw: string): string | null {
  // Control and bidi override characters would break exports or spoof the text around the name.
  const name = raw.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim();
  return name.length > MAX_SPEAKER_NAME ? null : name;
}

const statusSchema = z.enum(["idle", "starting", "listening", "paused", "stopped", "error"]);
const stateSchema = z.object({ status: statusSchema, finishing: z.boolean().optional(), message: z.string().max(1024).optional() });
export type Status = z.infer<typeof statusSchema>;

export const segmentSchema = z.object({
  id: z.string().min(1).max(192),
  startMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
  endMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
  language: z.string().min(1).max(48),
  original: z.string().max(8192),
  english: z.string().max(8192),
  final: z.boolean(),
  originalSkipped: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
  speaker: z.string().max(MAX_SPEAKER_ID).optional(),
}).refine(({ startMs, endMs }) => startMs <= endMs);

export type Segment = z.infer<typeof segmentSchema>;
const devices = z.array(z.object({ id: z.string().max(256), name: z.string().max(512) }));
export const eventSchema = z.union([
  z.object({ type: z.literal("devices"), devices }),
  stateSchema.extend({ type: z.literal("state") }),
  z.object({ type: z.literal("segment") }).and(segmentSchema),
  z.object({ type: z.literal("clear") }),
]);

const pendingSchema = z.enum(["start", "stop", "pause", "resume", "clear"]);
export type Pending = z.infer<typeof pendingSchema>;
export const snapshotSchema = stateSchema.extend({
  ready: z.boolean(),
  devices: devices.optional(),
  updatedAt: z.number().nullable(),
  pending: pendingSchema.nullable(),
  segments: z.array(segmentSchema),
  options: optionsSchema,
  generation: z.number(),
  omitted: z.boolean(),
  bookmarks: z.array(z.string()).optional(),
  autoSave: z.boolean().optional(),
  analysisReady: z.boolean().optional(),
  partial: z.boolean().optional(),
  archiveMessage: z.string().optional(),
  speakerNames: z.record(z.string().max(MAX_SPEAKER_ID), z.string().max(MAX_SPEAKER_NAME)),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const replySchema = z.object({ ok: z.boolean(), message: z.string().optional() });
export type Reply = z.infer<typeof replySchema>;

export function languageName(code: string) {
  if (code === "und") return "Uncertain";
  return Object.hasOwn(languages, code) ? languages[code as Options["language"]] : code;
}
