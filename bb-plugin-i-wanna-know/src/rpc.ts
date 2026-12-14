import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { cmdSchema, replySchema, snapshotSchema } from "./protocol.ts";

import { docSchema, editSchema, entrySchema, fileId } from "./library.ts";

export const STATE = "interpreter";
export const rpcContract = defineRpcContract({
  snapshot: { input: z.null(), output: snapshotSchema, tags: () => [STATE] },
  command: { input: cmdSchema, output: replySchema },
  saveTranscript: { input: z.object({ generation: z.number().int().nonnegative() }).strict(), output: replySchema },
  history: { input: z.object({ query: z.string().max(512) }).strict(),
    output: z.object({ items: z.array(entrySchema), failed: z.number() }) },
  readHistory: { input: z.object({ id: fileId }).strict(), output: docSchema },
  reviseHistory: { input: z.object({
    id: fileId, revision: z.string().length(64), edits: z.array(editSchema).min(1).max(100000),
  }).strict(), output: docSchema },
  fullExport: { input: z.object({
    generation: z.number().int().nonnegative(), format: z.enum(["md", "txt", "json", "srt", "vtt"]),
    view: z.enum(["english", "original", "bilingual"]), hideEnglish: z.boolean(),
  }).strict(), output: z.string() },
  analyze: { input: z.object({
    ids: z.array(fileId).max(20), mode: z.enum(["summary", "decisions", "topics", "ask", "digest", "catchup"]),
    question: z.string().max(500), generation: z.number().int().nonnegative().optional(),
  }).strict(), output: z.string() },
  reconnect: { input: z.null(), output: replySchema },
});
