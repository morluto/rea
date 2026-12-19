import { z } from "zod";
import { browserResponseStatusSchema } from "../browserObservation.js";
import type { WebNetworkCaptureRecord } from "../webNetworkCapture.js";
import { strictUtf8Decoder } from "../strictUtf8.js";

export interface RecordedResponseBody {
  readonly bodyText: string | null;
  readonly bodyEncoding?: "base64";
  readonly bodyCut?: true;
}

export interface RecordedResponseBodyRead extends RecordedResponseBody {
  readonly sourceUnavailable?: true;
}

const responseDeclarationSchema = z.object({
  response: z.object({
    status: browserResponseStatusSchema.nullable().optional().catch(null),
    content: z.unknown().optional(),
  }),
});
const responseContentDeclarationSchema = z.object({
  text: z.unknown().optional(),
  encoding: z.unknown().optional(),
  size: z.unknown().optional(),
  mimeType: z.unknown().optional(),
});

export const readRecordedResponseDeclaration = (reported: unknown) => {
  const parsed = responseDeclarationSchema.safeParse(reported);
  if (!parsed.success) return undefined;
  const { status, content } = parsed.data.response;
  const parsedContent = responseContentDeclarationSchema.safeParse(content);
  return {
    status: status ?? null,
    content: parsedContent.success
      ? parsedContent.data
      : content === null
        ? null
        : undefined,
  };
};

export type RecordedResponseDeclaration = ReturnType<
  typeof readRecordedResponseDeclaration
>;

export const base64PrefixChars = (limitBytes: number): number =>
  Math.ceil((limitBytes + 4) / 3) * 4;

export const decodeRetainedBase64 = (
  encoded: string,
  limitBytes: number,
): RecordedResponseBody => {
  const prefixChars = base64PrefixChars(limitBytes);
  const cut = encoded.length > prefixChars;
  const prefix = cut ? encoded.slice(0, prefixChars) : encoded;
  const flags = cut ? { bodyCut: true as const } : {};
  try {
    const bytes = Buffer.from(prefix, "base64");
    const text = strictUtf8Decoder("preserve").decode(bytes, { stream: cut });
    return { bodyText: text, ...flags };
  } catch {
    return { bodyText: prefix, bodyEncoding: "base64", ...flags };
  }
};

const sameHarBase64 = (reported: string, retained: string): boolean => {
  if (reported === retained) return true;
  let at = 0;
  for (let index = 0; index < reported.length; index++) {
    const code = reported.charCodeAt(index);
    if (code === 9 || code === 10 || code === 13 || code === 32) continue;
    if (code !== retained.charCodeAt(at++)) return false;
  }
  return at === retained.length;
};

export const readRecordedResponseBody = (
  record: WebNetworkCaptureRecord,
  limitBytes: number,
  declaration: RecordedResponseDeclaration = readRecordedResponseDeclaration(
    record.reported,
  ),
): RecordedResponseBodyRead => {
  const content = declaration?.content;
  if (content == null) return { bodyText: null };
  const bodyCoordinates = [
    "/response/content/text",
    "/response/content/encoding",
  ];
  const within = (pointer: string, ancestor: string): boolean =>
    pointer.startsWith(ancestor) &&
    (pointer.length === ancestor.length || pointer[ancestor.length] === "/");
  if (
    record.redactions.some(
      (redaction) =>
        !("scope" in redaction) &&
        bodyCoordinates.some((pointer) => within(pointer, redaction.pointer)),
    ) ||
    record.binary_fields.some(
      (field) =>
        field.state === "redacted" &&
        bodyCoordinates.some((pointer) => within(pointer, field.pointer)),
    )
  )
    return { bodyText: null };
  const { text, encoding } = content;
  if (typeof text !== "string") return { bodyText: null };
  if (encoding === undefined) {
    const hiddenNames = record.redactions.some(
      (redaction) =>
        "scope" in redaction && redaction.pointer === "/response/content",
    );
    return { bodyText: hiddenNames ? null : text };
  }
  if (encoding !== "base64") return { bodyText: null };
  const binary = record.binary_fields.find(
    (field) =>
      field.pointer === "/response/content/text" && field.state === "retained",
  );
  if (
    binary === undefined ||
    binary.representation !== "har-base64-content" ||
    binary.content_base64 === null ||
    !sameHarBase64(text, binary.content_base64)
  )
    return { bodyText: null, sourceUnavailable: true };
  return decodeRetainedBase64(binary.content_base64, limitBytes);
};

export const recordedResponseBodyIsEmpty = (
  record: WebNetworkCaptureRecord,
  declaration: RecordedResponseDeclaration = readRecordedResponseDeclaration(
    record.reported,
  ),
): boolean => {
  const body = readRecordedResponseBody(record, 0, declaration);
  return (
    body.bodyText === "" &&
    body.bodyEncoding === undefined &&
    body.bodyCut !== true
  );
};
