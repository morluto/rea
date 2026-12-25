import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import {
  artifactFileCeilingConstraint,
  artifactReadBudgetConstraint,
  closeArtifactScope,
  ArtifactReaderFailure,
  readAdmittedRange,
  withStableArtifactHandle,
  ArtifactResourceScope,
  type StableArtifactFileSystem,
  type StableArtifactHandle,
} from "../../resources/index.js";
import type { PeCertificatesPort } from "../../ports/binaryDiagnostics/PeCertificatesPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import {
  peCertificateEntryLimit,
  MAX_INSPECT_PE_CERTIFICATE_FILE_BYTES,
  type InspectPeCertificatesInput,
} from "../../domain/native/peCertificates.js";
import { err, ok } from "../../domain/result.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import { PE_CERTIFICATES_PROVIDER } from "../../domain/investigationProviders.js";
import {
  PeCertificateAsn1Failure,
  type PeCertificateDecodeAllowance,
} from "./PeCertificateAsn1.js";
import { parsePeCertificatesFromHandle } from "./PeCertificateParser.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";

const OPERATION = "inspect_pe_certificates";
const PE_HEADER_PREFIX_BYTES = 4096;

export class PeCertificatesProvider implements PeCertificatesPort {
  readonly identity = PE_CERTIFICATES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();
  readonly #fileSystem: StableArtifactFileSystem | undefined;

  constructor(options?: { readonly fileSystem?: StableArtifactFileSystem }) {
    this.#fileSystem = options?.fileSystem;
  }

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      PE_CERTIFICATES_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectPeCertificatesInput, options?: ExecutionOptions) {
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () =>
        withStableArtifactHandle(
          input.path,
          PE_FILE_CEILING_BYTES,
          {
            readBudget: maxFileBytesReadBudget(
              input.max_file_bytes,
              MAX_INSPECT_PE_CERTIFICATE_FILE_BYTES,
            ),
            retainBytes: (size) => Math.min(size, PE_HEADER_PREFIX_BYTES),
            signal: options?.signal,
            resourceScope: this.#resources,
            ...(this.#fileSystem === undefined
              ? {}
              : { fileSystem: this.#fileSystem }),
            onIdentity: (identity) => {
              observed = identity;
            },
          },
          async (handle) => {
            const coveredHandle: StableArtifactHandle = {
              ...handle,
              readRange: (offset, length) =>
                Number.isSafeInteger(offset) &&
                Number.isSafeInteger(length) &&
                offset >= 0 &&
                length >= 0 &&
                offset + length <= handle.prefix.length
                  ? Promise.resolve(
                      handle.prefix.subarray(offset, offset + length),
                    )
                  : readAdmittedRange("PE certificate", handle, offset, length),
            };
            return ok(
              await parsePeCertificatesFromHandle(
                coveredHandle,
                {
                  path: input.path,
                  sha256: handle.sha256,
                  bytes: handle.size,
                },
                input,
              ),
            );
          },
        ),
      );
    } catch (cause) {
      return err(peCertificatesFailure(cause, input, observed));
    }
  }
}

const decoderAllowanceFailure = (
  cause: PeCertificateAsn1Failure,
  { allowance, limit }: PeCertificateDecodeAllowance,
) => {
  const selected = {
    "asn1-nodes": {
      limits: { max_asn1_values: limit },
      name: "The PE certificate ASN.1 value allowance",
      unit: "values per PKCS#7 payload",
    },
    "asn1-depth": {
      limits: { max_asn1_depth: limit },
      name: "The PE certificate ASN.1 nesting allowance",
      unit: "nesting levels per PKCS#7 payload",
    },
    "decoded-text": {
      limits: { max_decoded_text_bytes: limit },
      name: "The PE certificate decoded-text allowance",
      unit: "bytes per PKCS#7 payload",
    },
    "oid-bytes": {
      limits: { max_oid_bytes: limit },
      name: "The PE certificate OBJECT IDENTIFIER allowance",
      unit: "bytes per OID",
    },
    "oid-arc-bytes": {
      limits: { max_oid_arc_bytes: limit },
      name: "The PE certificate OBJECT IDENTIFIER arc allowance",
      unit: "bytes per base-128 arc",
    },
  }[allowance];
  return new AnalysisResourceConstraintError(
    OPERATION,
    "memory",
    `PKCS#7 signedData exceeds a fixed decoder allowance: ${cause.message}`,
    selected.limits,
    {
      cause,
      ...fixedAllowanceOptions(selected.name, "parser", {
        limit,
        unit: selected.unit,
      }),
    },
  );
};

const peCertificatesFailure = (
  cause: unknown,
  input: InspectPeCertificatesInput,
  observed?: { readonly sha256: string; readonly bytes: number },
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      operation: OPERATION,
      providerId: PE_CERTIFICATES_PROVIDER.id,
      path: input.path,
      description: "PE image",
      fallbackMessage: "PE certificate inspection failed.",
      recognise: (failure, origin) => {
        const reported = {
          max_file_bytes: input.max_file_bytes,
          max_entries: input.max_entries,
        };
        const readBudget = artifactReadBudgetConstraint(
          OPERATION,
          failure,
          reported,
        );
        if (readBudget !== undefined) return readBudget;
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit" &&
          failure.boundary === "file-size"
        )
          return artifactFileCeilingConstraint(
            OPERATION,
            failure,
            {
              name: "The PE whole-file ceiling (32-bit file offsets)",
              bytes: PE_FILE_CEILING_BYTES,
            },
            reported,
          );
        if (
          origin === "owned-or-classified" &&
          failure instanceof PeCertificateAsn1Failure &&
          failure.exhausted !== null
        )
          return decoderAllowanceFailure(failure, failure.exhausted);
        if (
          origin === "owned-or-classified" &&
          failure instanceof ArtifactReaderFailure &&
          failure.reason === "limit"
        )
          return new AnalysisResourceConstraintError(
            OPERATION,
            failure.boundary ?? "memory",
            failure.message,
            {
              max_file_bytes: input.max_file_bytes,
              max_entries: input.max_entries,
            },
            {
              cause: failure,
              ...(failure.boundary === "capacity"
                ? {
                    retryable: false,
                    limit: peCertificateEntryLimit(input.max_entries),
                  }
                : { limit: undefined }),
            },
          );
        return undefined;
      },
    },
    observed,
  );
};
