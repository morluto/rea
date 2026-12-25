import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import type { LiteralFeatureMatch } from "../../domain/native/literalFeatureMatch.js";
import { nativeAddressCoordinateInputSchema } from "../../domain/native/nativeAddress.js";
import { procedureReferencesFact } from "../../domain/native/nativeOperationFacts.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { AnalysisOperationPort } from "../../ports/AnalysisProvider.js";
import { executeFact } from "../AnalysisOperationFacts.js";

interface StringInteriorReference {
  readonly source: string;
  readonly byteOffset: number;
}

export type StringInteriorRead =
  | {
      readonly status: "read";
      readonly references: readonly StringInteriorReference[];
    }
  | { readonly status: "unsupported"; readonly reason: string };

type StringMatch = Extract<LiteralFeatureMatch, { type: "string" }>;

interface EncodedText {
  readonly bytes: number;
  readonly from: (byteOffset: number) => string | null;
}

const encodedText = ({ string, value }: StringMatch): EncodedText | null => {
  if (string === undefined) return null;
  const encoding = string.encoding.toLowerCase();
  if (encoding.includes("16"))
    return {
      bytes: Math.min(string.byte_length, value.length * 2),
      from: (byteOffset) => value.slice(Math.ceil(byteOffset / 2)),
    };
  if (encoding.includes("32")) {
    const characters = [...value];
    return {
      bytes: Math.min(string.byte_length, characters.length * 4),
      from: (byteOffset) =>
        characters.slice(Math.ceil(byteOffset / 4)).join(""),
    };
  }
  const encoded = Buffer.from(value, "utf8");
  const known = encoding === "utf-8" || encoded.length === value.length;
  return {
    bytes: Math.min(string.byte_length, encoded.length),
    from: (byteOffset) =>
      known ? encoded.subarray(byteOffset).toString("utf8") : null,
  };
};

export const readStringInteriorReferences = async (
  analysis: AnalysisOperationPort,
  match: LiteralFeatureMatch,
  containsQuery: (text: string) => boolean,
  signal?: AbortSignal,
): Promise<Result<StringInteriorRead, AnalysisError>> => {
  const text = match.type === "string" ? encodedText(match) : null;
  if (text === null || text.bytes < 2)
    return ok({ status: "read", references: [] });
  const observed = await executeFact(
    analysis,
    procedureReferencesFact,
    { procedure: match.address, direction: "incoming", size: text.bytes },
    signal === undefined ? {} : { signal },
  );
  if (!observed.ok)
    return observed.error instanceof AnalysisCapabilityUnavailableError &&
      !observed.error.cleanupIncomplete &&
      !observed.error.retryable
      ? ok({ status: "unsupported", reason: observed.error.reason })
      : observed;
  const start = nativeAddressCoordinateInputSchema.safeParse(match.address);
  const references: StringInteriorReference[] = [];
  for (const edge of observed.value.fact.references) {
    const target = nativeAddressCoordinateInputSchema.safeParse(
      edge.target_address,
    );
    if (!start.success || !target.success)
      return err(
        new AnalysisOutputError(
          "procedure_references",
          "provider returned a reference target outside the selected range",
        ),
      );
    const byteOffset = Number(target.data.offset - start.data.offset);
    if (byteOffset === 0) continue;
    const used = text.from(byteOffset);
    if (used === null || containsQuery(used))
      references.push({ source: edge.source_address, byteOffset });
  }
  return ok({ status: "read", references });
};
