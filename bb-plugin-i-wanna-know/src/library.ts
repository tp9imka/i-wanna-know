import { z } from "zod";
import { segmentSchema, MAX_SPEAKER_NAME } from "./protocol.ts";

export const fileId = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.md$/);
export const entrySchema = z.object({
  id: fileId, conversation: fileId.optional(), savedAt: z.string(), durationMs: z.number().nullable(),
  languages: z.array(z.string()), speakers: z.array(z.string()),
  count: z.number(), bookmarks: z.number(), partial: z.boolean(), preview: z.string(),
});
export const rowSchema = segmentSchema.and(z.object({ bookmarked: z.boolean() }));
export const docSchema = z.object({
  entry: entrySchema, revision: z.string(), rows: z.array(rowSchema), legacy: z.boolean(),
});
export const editSchema = z.object({
  id: z.string().min(1).max(192), english: z.string().max(8192).optional(),
  original: z.string().max(8192).optional(), speaker: z.string().max(MAX_SPEAKER_NAME).optional(),
  bookmarked: z.boolean().optional(),
}).strict();
export type Doc = z.infer<typeof docSchema>;
export type Row = z.infer<typeof rowSchema>;
export type Edit = z.infer<typeof editSchema>;
