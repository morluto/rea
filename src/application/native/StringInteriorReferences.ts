import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import type { LiteralFeatureMatch } from "../../domain/native/literalFeatureMatch.js";
import { nativeAddressCoordinateInputSchema } from "../../domain/native/nativeAddress.js";
import { MAX_READ_BYTES_LENGTH } from "../../domain/native/nativeByteRead.js";
import {
  procedureReferencesFact,
  readBytesFact,
} from "../../domain/native/nativeOperationFacts.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { AnalysisOperationPort } from "../../ports/AnalysisProvider.js";
import { executeFact } from "../AnalysisOperationFacts.js";

interface StringInteriorReference {
  readonly source: string;
  readonly byteOffset: number;
}

type UnreadInterior = {
  readonly status: "unread";
  readonly reason: string;
};

export type StringInteriorRead =
  | {
      readonly status: "read";
      readonly references: readonly StringInteriorReference[];
    }
  | UnreadInterior
  | { readonly status: "unsupported"; readonly reason: string };

interface EncodedText {
  readonly bytes: number;
  readonly from: (byteOffset: number) => string | null;
}

const unicodeText = (
  value: string,
  encoding: string,
  byteLength: number,
): EncodedText | undefined => {
  if (/^utf-?16(?:le|be)?$/u.test(encoding))
    return {
      bytes: Math.min(byteLength, value.length * 2),
      from: (byteOffset) => {
        const index = byteOffset / 2;
        const firstUnit = value.charCodeAt(index);
        return byteOffset % 2 === 0 &&
          (firstUnit < 0xdc00 || firstUnit > 0xdfff)
          ? value.slice(index)
          : null;
      },
    };
  if (/^utf-?32(?:le|be)?$/u.test(encoding)) {
    const characters = [...value];
    return {
      bytes: Math.min(byteLength, characters.length * 4),
      from: (byteOffset) =>
        byteOffset % 4 === 0 ? characters.slice(byteOffset / 4).join("") : null,
    };
  }
  if (!["utf-8", "utf8", "us-ascii", "ascii"].includes(encoding))
    return undefined;
  const encoded = Buffer.from(value, "utf8");
  return {
    bytes: Math.min(byteLength, encoded.length),
    from: (byteOffset) =>
      ((encoded[byteOffset] ?? 0) & 0xc0) === 0x80
        ? null
        : encoded.subarray(byteOffset).toString("utf8"),
  };
};

const unreadInterior = (reason: string): UnreadInterior => ({
  status: "unread",
  reason,
});

const isUnsupported = (
  error: AnalysisError,
): error is AnalysisCapabilityUnavailableError =>
  error instanceof AnalysisCapabilityUnavailableError &&
  !error.cleanupIncomplete &&
  !error.retryable;

const readEncodedText = async (
  analysis: AnalysisOperationPort,
  {
    address,
    value,
    encoding,
    byteLength,
  }: {
    readonly address: string;
    readonly value: string;
    readonly encoding: string;
    readonly byteLength: number;
  },
  signal: AbortSignal | undefined,
): Promise<Result<EncodedText | UnreadInterior, AnalysisError>> => {
  const unicode = unicodeText(value, encoding, byteLength);
  if (unicode !== undefined) return ok(unicode);
  if (byteLength > MAX_READ_BYTES_LENGTH)
    return ok(unreadInterior("matched string exceeds the byte read limit"));
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encoding, { fatal: true });
  } catch {
    return ok(unreadInterior(`cannot decode the ${encoding} encoding`));
  }
  const observed = await executeFact(
    analysis,
    readBytesFact,
    { address, length: byteLength },
    signal === undefined ? {} : { signal },
  );
  if (!observed.ok)
    return isUnsupported(observed.error)
      ? ok(unreadInterior(observed.error.reason))
      : observed;
  if (!observed.value.fact.complete)
    return ok(unreadInterior("matched string bytes are not fully readable"));
  const bytes = Buffer.from(observed.value.fact.bytes_hex, "hex");
  const terminator = bytes.indexOf(0);
  const content = terminator < 0 ? bytes : bytes.subarray(0, terminator);
  const decode = (input: Uint8Array): string | null => {
    try {
      return decoder.decode(input);
    } catch {
      return null;
    }
  };
  if (decode(content) !== value)
    return ok(
      unreadInterior("matched string bytes disagree with the decoded text"),
    );
  return ok({
    bytes: content.length,
    from: (byteOffset) => {
      const prefix = decode(content.subarray(0, byteOffset));
      if (prefix === null || !value.startsWith(prefix)) return null;
      const suffix = decode(content.subarray(byteOffset));
      return suffix !== null && value.slice(prefix.length) === suffix
        ? suffix
        : null;
    },
  });
};

export const readStringInteriorReferences = async (
  analysis: AnalysisOperationPort,
  match: LiteralFeatureMatch,
  containsQuery: (text: string) => boolean,
  signal?: AbortSignal,
): Promise<Result<StringInteriorRead, AnalysisError>> => {
  if (
    match.type !== "string" ||
    match.string === undefined ||
    match.string.byte_length < 2
  )
    return ok({ status: "read", references: [] });
  const encoded = await readEncodedText(
    analysis,
    {
      address: match.address,
      value: match.value,
      encoding: match.string.encoding.toLowerCase(),
      byteLength: match.string.byte_length,
    },
    signal,
  );
  if (!encoded.ok) return encoded;
  const text = encoded.value;
  if ("status" in text) return ok(text);
  if (text.bytes < 2) return ok({ status: "read", references: [] });
  const observed = await executeFact(
    analysis,
    procedureReferencesFact,
    { procedure: match.address, direction: "incoming", size: text.bytes },
    signal === undefined ? {} : { signal },
  );
  if (!observed.ok)
    return isUnsupported(observed.error)
      ? ok({ status: "unsupported", reason: observed.error.reason })
      : observed;
  const start = nativeAddressCoordinateInputSchema.safeParse(match.address);
  const references: StringInteriorReference[] = [];
  for (const edge of observed.value.fact.references) {
    const target = nativeAddressCoordinateInputSchema.safeParse(
      edge.target_address,
    );
    const offset =
      start.success && target.success && start.data.space === target.data.space
        ? target.data.offset - start.data.offset
        : -1n;
    if (offset < 0n || offset >= BigInt(text.bytes))
      return err(
        new AnalysisOutputError(
          "procedure_references",
          "provider returned a reference target outside the selected range",
        ),
      );
    const byteOffset = Number(offset);
    if (byteOffset === 0) continue;
    const used = text.from(byteOffset);
    if (used !== null && containsQuery(used))
      references.push({ source: edge.source_address, byteOffset });
  }
  return ok({ status: "read", references });
};
