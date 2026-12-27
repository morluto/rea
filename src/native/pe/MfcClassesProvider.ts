import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import { projectPeBinaryFailure } from "./PeBinaryFailure.js";
import {
  closeArtifactScope,
  withStableArtifactHandle,
  assertArtifactReadActive,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { MfcClassesPort } from "../../ports/binaryDiagnostics/MfcClassesPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  MAX_INSPECT_MFC_FILE_BYTES,
  mfcRecordLimit,
  type InspectMfcClassesInput,
  type MfcClasses,
} from "../../domain/native/mfcClasses.js";
import { err, ok } from "../../domain/result.js";
import { MFC_CLASSES_PROVIDER } from "../../domain/investigationProviders.js";
import {
  parseMfcClassesFromHandle,
  MFC_RECORD_LIMIT,
} from "./MfcClassesParser.js";

const OPERATION = "inspect_mfc_classes";
const PE_HEADER_PREFIX_BYTES = 4096;

export class MfcClassesProvider implements MfcClassesPort {
  readonly identity = MFC_CLASSES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, MFC_CLASSES_PROVIDER, OPERATION);
  }

  async inspect(input: InspectMfcClassesInput, options?: ExecutionOptions) {
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    let completed: MfcClasses | undefined;
    try {
      return await this.#resources.run(async () => {
        const report = await withStableArtifactHandle<MfcClasses>(
          input.path,
          PE_FILE_CEILING_BYTES,
          {
            readBudget: maxFileBytesReadBudget(
              input.max_file_bytes,
              MAX_INSPECT_MFC_FILE_BYTES,
            ),
            retainBytes: (size) => Math.min(size, PE_HEADER_PREFIX_BYTES),
            signal: options?.signal,
            resourceScope: this.#resources,
            onIdentity: (identity) => {
              observed = identity;
            },
            onVerifiedResult: (value) => {
              completed = value;
            },
          },
          async (handle) => {
            assertArtifactReadActive(options?.signal);
            const report = await parseMfcClassesFromHandle(
              handle,
              { path: input.path, sha256: handle.sha256, bytes: handle.size },
              input,
              options?.signal,
            );
            assertArtifactReadActive(options?.signal);
            return report;
          },
        );
        return ok(report);
      });
    } catch (cause) {
      const failure = projectPeBinaryFailure<typeof MFC_RECORD_LIMIT>(
        cause,
        input,
        {
          operation: OPERATION,
          providerId: MFC_CLASSES_PROVIDER.id,
          fileCeiling: {
            name: "The PE whole-file ceiling (32-bit file offsets)",
            bytes: PE_FILE_CEILING_BYTES,
          },
          limits: [MFC_RECORD_LIMIT],
          limitRecovery: (_limit, failure) => {
            const { required } = failure.failure.limit;
            return {
              retryable: false,
              limit: {
                ...mfcRecordLimit(failure.maximum_bytes),
                ...(typeof required === "number"
                  ? { required_value: required }
                  : {}),
              },
            };
          },
          ...(completed === undefined ? {} : { completed }),
        },
        observed,
      );
      return err(failure);
    }
  }
}
