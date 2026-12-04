import {
  closeArtifactResources,
  projectStableArtifactFailure,
  withStableArtifactHandle,
  yieldArtifactRead,
  artifactFilePrimaryFacts,
  ArtifactResourceScope,
} from "../../resources/index.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import {
  projectZstandardFrameAllowance,
  ZstandardFrameAllowanceError,
} from "../../domain/compression/zstandardFrameAllowance.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import { NATIVE_TOOLCHAIN_PROVIDER } from "../../domain/investigationProviders.js";
import {
  classifyToolchainMarkers,
  nativeToolchainFileLimit,
  nativeToolchainSchema,
  type IdentifyNativeToolchainInput,
  type NativeToolchainReport,
} from "../../domain/native/nativeToolchain.js";
import { err, ok } from "../../domain/result.js";
import { isNativeStructureFailure } from "../../domain/binaryContainer.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import { requireSelectedNativeImageFromReader } from "../../domain/apple/machoSliceSelection.js";
import { readBinaryContainerFromReader } from "../../domain/native/readBinaryContainer.js";
import { binaryMetadataArchitecture } from "../../domain/binaryMetadataArchitecture.js";
import { scanToolchainMarkers } from "./NativeToolchainScan.js";

const OPERATION = "identify_native_toolchain";
const HEADER_PREFIX_BYTES = 4096;

const LIMITATIONS = [
  "Markers are matched in printable ASCII runs of the image bytes, including symbol and import/export name tables; symbol tables are not decoded and UTF-16 text is not searched.",
  "A marker shows that its text is stored in the image, not that the code using it runs. A language linked in as a library can contribute markers.",
  "Only Nim, Zig, Haskell (GHC), OCaml, D and Fortran (gfortran, Intel, LLVM Flang) markers are listed. Go and Rust have inspect_go_binary and inspect_rust_binary; DWARF producer and language attributes are read by inspect_dwarf_units.",
] as const;

/**
 * Satisfies the application's NativeToolchainPort structurally; composition
 * checks the fit, so this provider does not import the application layer.
 */
export class NativeToolchainProvider {
  readonly identity = NATIVE_TOOLCHAIN_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      NATIVE_TOOLCHAIN_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: IdentifyNativeToolchainInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let snapshot:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () => {
        const report = await withStableArtifactHandle(
          input.path,
          input.max_file_bytes,
          {
            signal: options?.signal,
            resourceScope: this.#resources,
            retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
            onIdentity: (identity) => {
              snapshot = identity;
            },
          },
          async (handle) => {
            const pause = () => yieldArtifactRead(options?.signal);
            const selected = await requireSelectedNativeImageFromReader(
              OPERATION,
              input.path,
              handle,
              input.architecture,
            );
            const container = await readBinaryContainerFromReader(
              selected.source,
              OPERATION,
              pause,
              input.max_structure_bytes,
            );
            const scan = await scanToolchainMarkers(
              selected.source,
              container,
              input.max_scan_bytes,
              input.max_version_bytes,
              selected.fileOffset,
              pause,
            );
            const { candidates, verdict } = classifyToolchainMarkers(
              scan.markers,
            );
            const report: NativeToolchainReport = {
              artifact: {
                path: input.path,
                sha256: handle.sha256,
                bytes: handle.size,
              },
              format: container.format,
              bits: container.bits,
              byte_order: container.byte_order,
              architecture:
                binaryMetadataArchitecture(container.architecture) ?? null,
              ...(selected.selection === null
                ? {}
                : { selected_slice: selected.selection }),
              verdict,
              candidates,
              markers: scan.markers,
              coverage: scan.coverage,
              limitations: [
                ...LIMITATIONS,
                ...(scan.coverage.reason === null
                  ? []
                  : [scan.coverage.reason]),
                ...(container.section_names_limitation === undefined
                  ? []
                  : [container.section_names_limitation]),
              ],
            };
            return nativeToolchainSchema.parse(report);
          },
        );
        return ok(report);
      });
    } catch (cause) {
      return err(nativeToolchainFailure(cause, input, snapshot));
    }
  }
}

const nativeToolchainFailure = (
  cause: unknown,
  input: IdentifyNativeToolchainInput,
  snapshot: { readonly sha256: string; readonly bytes: number } | undefined,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: NATIVE_TOOLCHAIN_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "ELF, Mach-O or PE image",
      fallbackMessage: "Native toolchain identification failed.",
      recognise: (failure) => {
        if (failure instanceof ZstandardFrameAllowanceError)
          return projectZstandardFrameAllowance(OPERATION, failure);
        if (isNativeStructureFailure(failure))
          return nativeStructureConstraint(OPERATION, failure);
        return undefined;
      },
      fileSize: (failure) =>
        parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            "native-toolchain",
            failure.message,
            { name: "max_file_bytes", maximum: input.max_file_bytes },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: nativeToolchainFileLimit(input.max_file_bytes),
          },
        ),
    }),
  );
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    NATIVE_TOOLCHAIN_PROVIDER.id,
    OPERATION,
    snapshot,
  );
};
