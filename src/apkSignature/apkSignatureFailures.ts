import {
  APK_SIGNATURE_BUDGETS,
  apkSignatureBudgetLimit,
} from "../domain/apkSignature/apkSignatureQuery.js";
import {
  ArtifactReaderFailure,
  stableArtifactInputFailure,
  readerIntegrityFailure,
  artifactFilePrimaryFacts,
  type ArtifactFilePrimaryFacts,
  artifactFileCancellationError,
  projectStableArtifactFailure,
  projectSelectedArtifactFileFailure,
} from "../resources/index.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
  unsupportedTarget,
  unrecognizedTarget,
} from "../domain/analysisErrorCore.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import type { ApkSchemeError } from "../domain/apkSignature/apkSignatureSchemes.js";
import type { ApkSigningBlockError } from "../domain/apkSignature/apkSigningBlock.js";
import type { ApkCentralDirectoryError } from "../domain/apkSignature/apkV1Signature.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { APK_SIGNATURE_PROVIDER_IDENTITY } from "./ApkSignatureRelease.js";
import { errorMessage } from "../kernel/errorMessage.js";

const OPERATION = "inspect_apk_signature";

const malformedApk = (
  path: string,
  detail: string,
  offset?: number,
): AnalysisTargetFailureError =>
  new AnalysisTargetFailureError(OPERATION, path, {
    kind: "malformed",
    format: "zip",
    detail,
    ...(offset === undefined ? {} : { offset }),
  });

export const mapApkBlockError = (
  error: ApkSigningBlockError,
  path: string,
): AnalysisError => {
  switch (error.kind) {
    case "not-a-zip":
      return unrecognizedTarget(
        OPERATION,
        path,
        "zip",
        `The selected file is not a ZIP/APK (${error.detail}). Select a local .apk/.zip/.aab archive.`,
      );
    case "zip64-unsupported":
      return unsupportedTarget(
        OPERATION,
        path,
        "zip",
        `This archive uses a Zip64 structure this reader does not decode (${error.detail}).`,
        { undecodedContent: true },
      );
    case "multi-disk-unsupported":
      return unsupportedTarget(
        OPERATION,
        path,
        "zip",
        `The selected archive declares an unsupported multi-disk ZIP layout (${error.detail}). Select a complete single-disk APK/ZIP archive.`,
      );
    case "malformed-zip":
      return malformedApk(
        path,
        `Damaged ZIP/APK at byte ${String(error.offset)}: ${error.detail}.`,
        error.offset,
      );
    case "malformed-block":
      return malformedApk(
        path,
        `Malformed APK Signing Block at byte ${String(error.offset)}: ${error.detail}.`,
        error.offset,
      );
    case "truncated":
      return new AnalysisTargetFailureError(OPERATION, path, error.failure, {
        cause: error,
      });
    case "limit": {
      const { name, maximum } = error.failure.limit;
      return parseLimitConstraint(OPERATION, "capacity", error, {
        legacyMaximumKey: name,
        retryable: false,
        limit: apkSignatureBudgetLimit("max_signing_block_pairs", maximum),
      });
    }
  }
};

export const mapApkSchemeError = (
  error: ApkSchemeError,
  scheme: string,
  path: string,
): AnalysisError => {
  if (error.kind === "malformed-signer")
    return malformedApk(
      path,
      `Malformed APK Signature Scheme ${scheme} block: ${error.detail}.`,
    );
  const { name, maximum } = error.failure.limit;
  const parameter =
    name === "signers"
      ? "max_signers"
      : name === "lineage-nodes"
        ? "max_lineage_nodes"
        : "max_scheme_elements";
  return parseLimitConstraint(OPERATION, "capacity", error, {
    legacyMaximumKey: `max_${name.replace(/-/g, "_")}`,
    retryable: false,
    limit: apkSignatureBudgetLimit(parameter, maximum),
  });
};

export const mapCentralDirectoryError = (
  error: ApkCentralDirectoryError,
  path: string,
): AnalysisError => {
  if (error.kind !== "limit")
    return malformedApk(
      path,
      `Malformed ZIP central directory at byte ${String(error.offset)}: ${error.detail}.`,
      error.offset,
    );
  const { name, maximum } = error.failure.limit;
  return parseLimitConstraint(OPERATION, "capacity", error, {
    legacyMaximumKey: name,
    retryable: false,
    limit: apkSignatureBudgetLimit("max_v1_signature_entries", maximum),
  });
};

export const v1SignerCapacityError = (
  limit: number,
  requiredSigners?: number,
): AnalysisError =>
  new AnalysisResourceConstraintError(
    OPERATION,
    "capacity",
    `The archive pairs more than ${String(limit)} v1 signature blocks with .SF files.`,
    { max_v1_signers: limit },
    {
      retryable: false,
      limit: apkSignatureBudgetLimit("max_v1_signers", limit, requiredSigners),
    },
  );

export const apkOutputBudgetError = (
  reportedBytes: number,
  maxOutputBytes = APK_SIGNATURE_BUDGETS.max_output_bytes.default_value,
  exact = false,
): AnalysisError =>
  new AnalysisResourceConstraintError(
    OPERATION,
    "capacity",
    `The decoded signing report (${String(reportedBytes)} bytes) exceeds the ${String(maxOutputBytes)}-byte output budget.`,
    { max_output_bytes: maxOutputBytes },
    {
      retryable: false,
      limit: apkSignatureBudgetLimit(
        "max_output_bytes",
        maxOutputBytes,
        exact ? reportedBytes : undefined,
      ),
    },
  );

export const apkSignatureFailure = (
  cause: unknown,
  path: string,
  identity?: { readonly sha256: string; readonly bytes: number },
  maxFileBytes = APK_SIGNATURE_BUDGETS.max_file_bytes.default_value,
): AnalysisError =>
  projectStableArtifactFailure(
    cause,
    primaryFailure(artifactFilePrimaryFacts(cause), path, maxFileBytes),
    path,
    APK_SIGNATURE_PROVIDER_IDENTITY.id,
    OPERATION,
    identity,
  );

const primaryFailure = (
  facts: ArtifactFilePrimaryFacts,
  path: string,
  maxFileBytes: number,
): AnalysisError => {
  const { cause, origin } = facts;
  if (origin === "owned-or-classified" && cause instanceof AnalysisError)
    return cause;
  if (
    origin === "owned-or-classified" &&
    cause instanceof ArtifactReaderFailure
  )
    return artifactReaderFailure(cause, path, maxFileBytes);
  return (
    projectSelectedArtifactFileFailure(cause, OPERATION, path, "APK") ??
    adapterFailure(cause, path)
  );
};

const artifactReaderFailure = (
  cause: ArtifactReaderFailure,
  path: string,
  maxFileBytes: number,
): AnalysisError => {
  switch (cause.reason) {
    case "integrity":
      return readerIntegrityFailure(OPERATION, path, cause);
    case "cancelled":
      return artifactFileCancellationError(OPERATION, cause);
    case "limit": {
      const requiredBytes =
        cause.observedBytes !== undefined &&
        cause.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(cause.observedBytes)
          : undefined;
      return new AnalysisResourceConstraintError(
        OPERATION,
        "file-size",
        cause.message,
        { max_file_bytes: maxFileBytes },
        {
          cause,
          retryable: false,
          limit: apkSignatureBudgetLimit(
            "max_file_bytes",
            maxFileBytes,
            requiredBytes,
          ),
        },
      );
    }
    case "path":
      return stableArtifactInputFailure(cause, OPERATION);
    default:
      return adapterFailure(cause, path);
  }
};

const adapterFailure = (cause: unknown, path: string): AnalysisError =>
  new ProviderAdapterError(APK_SIGNATURE_PROVIDER_IDENTITY.id, OPERATION, {
    cause,
    diagnostics: {
      path,
      reason: errorMessage(cause),
    },
  });
