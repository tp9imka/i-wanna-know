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
});

export type Options = z.infer<typeof optionsSchema>;
export const defaults: Options = { language: "auto", hideEnglish: true, speakers: false };
export const cmdSchema = z.union([
  optionsSchema.partial().extend({ cmd: z.enum(["start", "configure"]) }).strict(),
  z.object({ cmd: z.enum(["stop", "pause", "resume", "clear", "toggleOverlay"]) }).strict(),
]);
export type Command = z.infer<typeof cmdSchema>;
export type WireCommand = Command | { cmd: "quit" };

const statusSchema = z.enum(["idle", "starting", "listening", "paused", "stopped", "error"]);
const stateSchema = z.object({ status: statusSchema, finishing: z.boolean().optional(), message: z.string().max(1024).optional() });
export type Status = z.infer<typeof statusSchema>;

const segmentSchema = z.object({
  id: z.string().min(1).max(192),
  startMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
  endMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
  language: z.string().min(1).max(48),
  original: z.string().max(8192),
  english: z.string().max(8192),
  final: z.boolean(),
  speaker: z.string().max(96).optional(),
}).refine(({ startMs, endMs }) => startMs <= endMs);

export type Segment = z.infer<typeof segmentSchema>;
export const eventSchema = z.union([
  stateSchema.extend({ type: z.literal("state") }),
  z.object({ type: z.literal("segment") }).and(segmentSchema),
  z.object({ type: z.literal("clear") }),
]);

const pendingSchema = z.enum(["start", "stop", "pause", "resume", "clear"]);
export type Pending = z.infer<typeof pendingSchema>;
export const snapshotSchema = stateSchema.extend({
  ready: z.boolean(),
  updatedAt: z.number().nullable(),
  pending: pendingSchema.nullable(),
  segments: z.array(segmentSchema),
  options: optionsSchema,
  generation: z.number(),
  omitted: z.boolean(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const replySchema = z.object({ ok: z.boolean(), message: z.string().optional() });
export type Reply = z.infer<typeof replySchema>;

export function languageName(code: string) {
  if (code === "und") return "Uncertain";
  return Object.hasOwn(languages, code) ? languages[code as Options["language"]] : code;
}
