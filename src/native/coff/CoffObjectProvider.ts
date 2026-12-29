import { maxFileBytesReadBudget } from "../../domain/artifactReadBudget.js";
import { COFF_OBJECT_PROVIDER } from "../../domain/investigationProviders.js";
import {
  COFF_OBJECT_FILE_CEILING_BYTES,
  MAX_INSPECT_COFF_OBJECT_READ_BYTES,
  coffNameTextLimit,
  type CoffObject,
  type InspectCoffObjectInput,
} from "../../domain/native/coffObject.js";
import { err, ok } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { CoffObjectPort } from "../../ports/binaryDiagnostics/CoffObjectPort.js";
import {
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  withStableArtifactHandle,
} from "../../resources/index.js";
import { projectPeBinaryFailure } from "../pe/PeBinaryFailure.js";
import {
  COFF_TEXT_LIMIT,
  parseCoffObjectFromHandle,
} from "./CoffObjectParser.js";

const OPERATION = "inspect_coff_object";
const HEADER_PREFIX_BYTES = 4096;

const CEILING = {
  name: "The COFF whole-file ceiling (32-bit file offsets)",
  bytes: COFF_OBJECT_FILE_CEILING_BYTES,
} as const;

export class CoffObjectProvider implements CoffObjectPort {
  readonly identity = COFF_OBJECT_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, COFF_OBJECT_PROVIDER, OPERATION);
  }

  async inspect(input: InspectCoffObjectInput, options?: ExecutionOptions) {
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    let completed: CoffObject | undefined;
    try {
      return ok(
        await this.#resources.run(
          () =>
            withStableArtifactHandle<CoffObject>(
              input.path,
              COFF_OBJECT_FILE_CEILING_BYTES,
              {
                readBudget: maxFileBytesReadBudget(
                  input.max_file_bytes,
                  MAX_INSPECT_COFF_OBJECT_READ_BYTES,
                ),
                retainBytes: (size) =>
                  Math.min(size, HEADER_PREFIX_BYTES, input.max_file_bytes),
                signal: options?.signal,
                resourceScope: this.#resources,
                onIdentity: (identity) => {
                  observed = identity;
                },
                onVerifiedResult: (report) => {
                  completed = report;
                },
              },
              async (handle) => {
                assertArtifactReadActive(options?.signal);
                const report = await parseCoffObjectFromHandle(
                  handle,
                  {
                    path: input.path,
                    sha256: handle.sha256,
                    bytes: handle.size,
                  },
                  input,
                  options?.signal,
                );
                assertArtifactReadActive(options?.signal);
                return report;
              },
            ),
          options?.signal,
        ),
      );
    } catch (cause) {
      return err(
        projectPeBinaryFailure<typeof COFF_TEXT_LIMIT>(
          cause,
          { path: input.path, max_file_bytes: input.max_file_bytes },
          {
            operation: OPERATION,
            providerId: COFF_OBJECT_PROVIDER.id,
            field: "path",
            description: "COFF object",
            fileCeiling: CEILING,
            limits: [COFF_TEXT_LIMIT],
            limitRecovery: (_limit, failure) => ({
              retryable: false,
              limit: coffNameTextLimit(
                failure.maximum_bytes,
                failure.failure.limit.required,
              ),
            }),
            ...(completed === undefined ? {} : { completed }),
          },
          observed,
        ),
      );
    }
  }
}
