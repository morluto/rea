import { asRecord } from "../../kernel/isRecord.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { jsonPointerSyntaxProblem, jsonPointerTokens } from "../jsonPointer.js";
import { parseRecordedTransportUrl } from "../recordedTransportUrl.js";
import { ok, type Result } from "../result.js";
import type { ApiContractParameterReferenceReason } from "./apiContract.js";

export interface ReferenceTarget {
  readonly item: Record<string, unknown>;
  readonly pointer: string;
}

export interface ContractFactBudget {
  reserve(bytes: number): Result<void, AnalysisError>;
}

/** Exclude only transport userinfo, keeping the original reference spelling. */
export const recordedReference = (value: unknown) => {
  if (typeof value !== "string")
    return { reference: null, credential_redacted: false };
  const { credentials } = parseRecordedTransportUrl(value);
  return {
    reference:
      credentials === null
        ? value
        : credentials === "ambiguous"
          ? null
          : value.slice(0, credentials.start) + value.slice(credentials.end),
    credential_redacted: credentials !== null,
  };
};

// RFC 3986 fragment = *(pchar / "/" / "?"). Validate the URI spelling before
// decoding; percent-encoded spaces, delimiters and controls may belong to JSON keys.
const invalidFragmentCharacter = /[^A-Za-z0-9._~!$&'()*+,;=:@/?%-]/u;

const localPointer = (reference: string): string | undefined => {
  const fragment = reference.slice(1);
  if (invalidFragmentCharacter.test(fragment)) return undefined;
  try {
    const pointer = decodeURIComponent(fragment);
    if (pointer.startsWith("/") && jsonPointerSyntaxProblem(pointer) === null)
      return pointer;
  } catch {
    // Invalid percent encoding cannot address a declaration.
  }
  return undefined;
};

const ARRAY_INDEX_TOKEN = /^(?:0|[1-9][0-9]*)$/u;

const pointerTarget = (
  root: Record<string, unknown>,
  pointer: string,
): unknown => {
  let value: unknown = root;
  for (const token of jsonPointerTokens(pointer)) {
    const container =
      asRecord(value) ?? (Array.isArray(value) ? value : undefined);
    if (container === undefined || !Object.hasOwn(container, token))
      return undefined;
    if (Array.isArray(container) && !ARRAY_INDEX_TOKEN.test(token))
      return undefined;
    value = (container as Record<string, unknown>)[token];
  }
  return value;
};

/** Follow one local Reference Object hop, admitting its decoded pointer before traversal. */
export const referenceTarget = (
  reference: unknown,
  root: Record<string, unknown>,
  seen: Set<Record<string, unknown>>,
  budget: ContractFactBudget,
): Result<
  ReferenceTarget | { reason: ApiContractParameterReferenceReason },
  AnalysisError
> => {
  if (typeof reference !== "string") return ok({ reason: "invalid-target" });
  if (!reference.startsWith("#"))
    return ok({ reason: "non-fragment-reference" });
  const admitted = budget.reserve(256 + reference.length * 24);
  if (!admitted.ok) return admitted;
  const pointer = localPointer(reference);
  if (pointer === undefined) return ok({ reason: "invalid-fragment" });
  const target = pointerTarget(root, pointer);
  if (target === undefined) return ok({ reason: "missing-target" });
  const item = asRecord(target);
  if (item === undefined) return ok({ reason: "invalid-target" });
  if (seen.has(item)) return ok({ reason: "cyclic-reference" });
  seen.add(item);
  return ok({ item, pointer });
};
