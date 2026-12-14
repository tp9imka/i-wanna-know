import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { cmdSchema, replySchema, snapshotSchema } from "./protocol.ts";

export const STATE = "interpreter";
export const rpcContract = defineRpcContract({
  snapshot: { input: z.null(), output: snapshotSchema, tags: () => [STATE] },
  command: { input: cmdSchema, output: replySchema },
  reconnect: { input: z.null(), output: replySchema },
});
