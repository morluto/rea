import { z } from "zod";
import { nativeUiSnapshotSchema } from "../domain/native/nativeUiObservation.js";
import { PackagedDarwinHelperError } from "../process/packagedDarwinHelper.js";

/** Carry the installed executable alongside its unvalidated reply. */
export class PackagedNativeUiReply {
  constructor(
    readonly path: string,
    readonly value: unknown,
  ) {}
}

const responseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: nativeUiSnapshotSchema }),
  z.strictObject({
    ok: z.literal(false),
    code: z.string(),
    message: z.string(),
    partial: nativeUiSnapshotSchema.optional(),
  }),
]);

export const parseNativeUiHelperReply = (reply: unknown) => {
  const packaged = reply instanceof PackagedNativeUiReply ? reply : undefined;
  const parsed = responseSchema.safeParse(
    packaged === undefined ? reply : packaged.value,
  );
  if (parsed.success) return parsed.data;
  if (packaged !== undefined)
    throw new PackagedDarwinHelperError(packaged.path, parsed.error);
  throw parsed.error;
};
