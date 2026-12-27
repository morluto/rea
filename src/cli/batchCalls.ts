import {
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "../domain/immutableJson.js";
import { z } from "zod";
import { ownedJsonObjectSchema } from "../domain/jsonValue.js";

export const batchCallsSchema = z.array(
  z.strictObject({
    id: z.union([z.string().min(1), z.number().int()]),
    tool: z.string().min(1),
    arguments: ownedJsonObjectSchema,
  }),
);
export const parseBatchCalls = (value: unknown) => {
  if (Array.isArray(value) && isImmutableJsonSnapshot(value)) {
    for (let i = 0; i < value.length; i++)
      immutableJsonSnapshotMember(
        immutableJsonSnapshotMember(value, String(i)),
        "arguments",
      );
  }
  return batchCallsSchema.safeParse(value);
};

export type BatchCall = z.infer<typeof batchCallsSchema>[number];

export interface BatchRecord {
  readonly id: BatchCall["id"];
  readonly tool: string;
  readonly status: "ok" | "error";
  readonly duration_ms: number;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly content?: readonly unknown[];
  readonly _meta?: unknown;
}
