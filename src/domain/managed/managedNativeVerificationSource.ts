import { isMachOFormat } from "../binaryTargetTypes.js";
import { getEvidenceInputContract } from "../evidenceInputContract.js";
import { managedNativeVerificationRequestSchema } from "./managedNativeVerificationSchemas.js";

import {
  evidenceFileTarget,
  type Evidence,
  evidenceSubjectDisplay,
} from "../evidence.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { EvidenceIntegrityError } from "../evidenceErrors.js";
import { analysisInputErrorFromIssues } from "../inputIssueProjection.js";
import { readEvidence, readEvidencePayload } from "../evidenceValidation.js";
import { err, ok, type Result } from "../result.js";
import { functionDossierSchema } from "../native/functionDossier.js";
import { nativeExportsSchema } from "../native/nativeExports.js";
import { inspectMachoSchema } from "../native/nativeInspection.js";
import {
  managedNativeBoundaryInspectionSchema,
  type ManagedNativeBoundaryInspection,
} from "./managedArtifact.js";
import { readManagedInspectionEvidence } from "./managedInspectionEvidence.js";
import type { NativeSymbol } from "./managedNativeVerificationSchemas.js";

const OPERATION = "verify_managed_native_boundaries" as const;
const MANAGED_OPERATION = "inspect_managed_native_boundaries" as const;

const requestFrameSchema = getEvidenceInputContract(
  managedNativeVerificationRequestSchema,
).frameSchema;

export interface ManagedNativeVerificationSource {
  readonly managedEvidence: Evidence;
  readonly managed: ManagedNativeBoundaryInspection;
  readonly nativeObservations: readonly ManagedNativeObservationFacts[];
}

/** Module lookup semantics proved by the native subject's format. */
export type ManagedNativePlatform = "pe" | "elf" | "mach-o" | null;

export interface ManagedNativeObservationFacts {
  readonly evidence: Evidence;
  readonly symbols: readonly NativeSymbol[];
  readonly supported: boolean;
  readonly platform: ManagedNativePlatform;
  /** Coverage of an export inventory; function observations are targeted. */
  readonly exportCoverage?: {
    readonly exhaustive: boolean;
    readonly limitations: readonly string[];
  };
}

const inputFailure = (
  path: readonly (string | number)[],
  message: string,
): AnalysisInputError =>
  new AnalysisInputError(OPERATION, { userMessage: message }, [
    { path, reason: "invalid_value", message },
  ]);

const readNativeObservation = (
  raw: unknown,
): Result<
  ManagedNativeVerificationSource["nativeObservations"][number],
  AnalysisInputError | EvidenceIntegrityError
> => {
  const read = readEvidence(raw);
  if (!read.ok) return read;
  const evidence = read.value;
  const format = evidenceFileTarget(evidence)?.format;
  const platform: ManagedNativePlatform = isMachOFormat(format)
    ? "mach-o"
    : format === "pe" || format === "elf"
      ? format
      : null;
  if (evidence.operation === "inspect_macho") {
    const payload = readEvidencePayload(
      inspectMachoSchema,
      evidence.normalized_result,
      { within: ["normalized_result"] },
    );
    if (!payload.ok) return payload;
    return ok({
      evidence,
      platform,
      supported: true,
      exportCoverage: {
        exhaustive: payload.value.exports.exhaustive,
        limitations: payload.value.exports.limitations,
      },
      symbols: payload.value.exports.items.map((symbol) => ({
        evidence_id: evidence.evidence_id,
        operation: evidence.operation,
        name: symbol.name,
        address: symbol.address,
        module_name: evidenceSubjectDisplay(evidence)?.name ?? null,
        module_path: evidenceSubjectDisplay(evidence)?.local_path ?? null,
        source: "macho-export" as const,
      })),
    });
  }
  if (evidence.operation === "analyze_function") {
    const payload = readEvidencePayload(
      functionDossierSchema,
      evidence.normalized_result,
      { within: ["normalized_result"] },
    );
    if (!payload.ok) return payload;
    return ok({
      evidence,
      platform,
      supported: true,
      symbols: [
        {
          evidence_id: evidence.evidence_id,
          operation: evidence.operation,
          name: payload.value.procedure.name,
          address: payload.value.procedure.address,
          module_name: evidenceSubjectDisplay(evidence)?.name ?? null,
          module_path: evidenceSubjectDisplay(evidence)?.local_path ?? null,
          source: "function-dossier" as const,
        },
      ],
    });
  }
  if (evidence.operation === "inspect_native_exports") {
    // #15342: PE/ELF export inventories are the documented native Evidence for
    // non-Apple platforms; refusing them left P/Invoke verification unsupported.
    const payload = readEvidencePayload(
      nativeExportsSchema,
      evidence.normalized_result,
      { within: ["normalized_result"] },
    );
    if (!payload.ok) return payload;
    const report = payload.value;
    // The inventory belongs to one file; Evidence whose subject is a different
    // file must not lend its exports to that subject's verification.
    const target = evidenceFileTarget(evidence);
    if (target !== undefined && target.sha256 !== report.artifact.sha256)
      return err(
        inputFailure(
          ["subject", "identity", "sha256"],
          "inspect_native_exports Evidence describes a different file than its subject",
        ),
      );
    if (target !== undefined && target.format !== report.format)
      return err(
        inputFailure(
          ["subject", "identity", "format"],
          "inspect_native_exports Evidence format does not match its subject",
        ),
      );
    const subject = evidenceSubjectDisplay(evidence);
    const module_name = subject?.name ?? null;
    const module_path = subject?.local_path ?? null;
    const base = {
      evidence_id: evidence.evidence_id,
      operation: evidence.operation,
      module_name,
      module_path,
      source: "native-export" as const,
    };
    // An ordinal-only PE export has no name to match a P/Invoke declaration against.
    // An ELF name that is not UTF-8 is a Latin-1 display of other bytes, so it
    // cannot be matched by string equality either (nativeExportsView does the same).
    const symbols: NativeSymbol[] =
      report.format === "pe"
        ? report.exports.flatMap((row) =>
            row.name === null
              ? []
              : [{ ...base, name: row.name, address: row.address }],
          )
        : report.exports.flatMap((row) =>
            row.name_utf8_decodable
              ? [{ ...base, name: row.name, address: row.value }]
              : [],
          );
    return ok({
      evidence,
      platform,
      supported: true,
      exportCoverage: {
        exhaustive: report.coverage.status === "complete",
        limitations: [
          ...report.limitations,
          ...(report.coverage.reason === null
            ? []
            : [`Export inventory incomplete: ${report.coverage.reason}.`]),
          ...report.issues.map(
            (issue) =>
              `Export entry ${issue.location ?? "?"}: ${issue.message} (${issue.code}).`,
          ),
        ],
      },
      symbols,
    });
  }
  return ok({
    evidence,
    platform,
    supported: false,
    symbols: [],
  });
};

/** Authenticate and parse source Evidence once, retaining it for session recording. */
export const readManagedNativeVerificationSource = (
  rawInput: unknown,
): Result<ManagedNativeVerificationSource, AnalysisError> => {
  const frame = requestFrameSchema.safeParse(rawInput);
  if (!frame.success)
    return err(
      analysisInputErrorFromIssues(OPERATION, frame.error.issues, rawInput, {
        cause: frame.error,
      }),
    );
  const managed = readManagedInspectionEvidence(
    frame.data.managed_boundaries,
    MANAGED_OPERATION,
    managedNativeBoundaryInspectionSchema,
    { operation: OPERATION, path: ["managed_boundaries"] },
  );
  if (!managed.ok) return managed;

  const nativeObservations: ManagedNativeVerificationSource["nativeObservations"][number][] =
    [];
  const ids = new Set([managed.value.evidence.evidence_id]);
  for (const [index, raw] of frame.data.native_observations.entries()) {
    const native = readNativeObservation(raw);
    if (!native.ok) return native;
    const id = native.value.evidence.evidence_id;
    if (ids.has(id))
      return err(
        inputFailure(
          ["native_observations", index],
          id === managed.value.evidence.evidence_id
            ? "Native observation Evidence must be distinct from managed boundary Evidence"
            : "Native observation Evidence IDs must be unique",
        ),
      );
    ids.add(id);
    nativeObservations.push(native.value);
  }
  return ok({
    managedEvidence: managed.value.evidence,
    managed: managed.value.result,
    nativeObservations,
  });
};
