import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { ElectronFusePort } from "../ports/electron/ElectronFusePort.js";
import { createElectronFuseEvidence } from "../domain/electron/electronFuseEvidence.js";
import {
  ArtifactResourceScope,
  assertArtifactReadActive,
  artifactFileCompletion,
} from "../resources/index.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import {
  describeElectronFuseFindings,
  electronFuseReportSchema,
  type ElectronFuseReport,
  type InspectElectronFusesRequest,
} from "../domain/electron/electronFuses.js";
import { err, ok, type Result } from "../domain/result.js";
import { resolveElectronFuseTarget } from "./ElectronFusePath.js";
import {
  ELECTRON_FUSE_LIMITS,
  electronFuseReadLimitation,
  readElectronFuseImage,
  type ElectronFuseImage,
} from "./ElectronFuseReader.js";
import { electronFuseFailure } from "./ElectronFuseFailures.js";
import { ELECTRON_FUSE_PROVIDER_IDENTITY } from "./ElectronFuseProviderIdentity.js";

const OPERATION = "inspect_electron_fuses";

export class ElectronFuseProvider implements ElectronFusePort {
  readonly identity = ELECTRON_FUSE_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  async close(): Promise<void> {
    try {
      await this.#resources.close();
    } catch (cause: unknown) {
      throw electronFuseFailure(cause, "artifact-resources");
    }
  }

  async inspect(
    input: InspectElectronFusesRequest,
    options?: ExecutionOptions,
  ): Promise<Result<ElectronFuseReport, AnalysisError>> {
    try {
      return await this.#resources.run(
        () => this.#inspectFile(input, options),
        options?.signal,
      );
    } catch (cause: unknown) {
      return err(electronFuseFailure(cause, input.path));
    }
  }

  async #inspectFile(
    input: InspectElectronFusesRequest,
    options?: ExecutionOptions,
  ): Promise<Result<ElectronFuseReport, AnalysisError>> {
    const limits = {
      maxFileBytes:
        input.max_file_bytes ?? ELECTRON_FUSE_LIMITS.maximumFileBytes,
      maxSentinelsPerSlice:
        input.max_sentinels_per_slice ??
        ELECTRON_FUSE_LIMITS.maximumSentinelsPerSlice,
      maxFuses: input.max_fuses ?? ELECTRON_FUSE_LIMITS.maximumFuses,
    };
    let resolvedPath = input.path;
    let completed: ElectronFuseReport | undefined;
    try {
      assertArtifactReadActive(options?.signal);
      const located = await resolveElectronFuseTarget(
        input.path,
        options?.signal,
      );
      assertArtifactReadActive(options?.signal);
      resolvedPath = located.file.path;
      const image = await readElectronFuseImage(located.file.path, {
        resources: this.#resources,
        selection: located.file,
        maxFileBytes: limits.maxFileBytes,
        maxSentinelsPerSlice: limits.maxSentinelsPerSlice,
        maxFuses: limits.maxFuses,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      completed = reportFor(image, located.selectedPath, resolvedPath, limits);
      assertArtifactReadActive(options?.signal);
      return ok(completed);
    } catch (cause: unknown) {
      const failure = electronFuseFailure(cause, input.path);
      const completion = artifactFileCompletion(cause);
      const report =
        completed ??
        (completion === undefined
          ? undefined
          : reportFor(
              completion.value as ElectronFuseImage,
              input.path,
              resolvedPath,
              limits,
            ));
      if (report !== undefined) {
        failure.retainPartialObservation(
          createElectronFuseEvidence(input, report, this.identity),
        );
      }
      return err(failure);
    }
  }
}

const reportFor = (
  image: ElectronFuseImage,
  selectedPath: string,
  resolvedPath: string,
  limits: {
    readonly maxFileBytes: number;
    readonly maxSentinelsPerSlice: number;
    readonly maxFuses: number;
  },
): ElectronFuseReport => {
  const findings = describeElectronFuseFindings(image.slices, image.format);
  const parsed = electronFuseReportSchema.safeParse({
    artifact: {
      selected_path: selectedPath,
      resolved_path: resolvedPath,
      sha256: image.sha256,
      bytes: image.bytes,
      format: image.format,
    },
    slices: image.slices,
    runtime_implications: findings.runtime_implications,
    limitations: [...findings.limitations, electronFuseReadLimitation(limits)],
  });
  if (!parsed.success)
    throw new AnalysisOutputError(
      OPERATION,
      "Electron fuse reader produced a report outside its schema.",
      { cause: parsed.error },
    );
  return parsed.data;
};
