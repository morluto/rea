import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisOperation,
  type AnalysisProvider,
  type CapabilityDescriptor,
  type ExecutionOptions,
  type ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../resources/index.js";
import { managedStaticCapabilities } from "./ManagedStaticProviderMetadata.js";
import { MANAGED_STATIC_PROVIDER } from "../domain/investigationProviders.js";
import {
  MANAGED_TOOL_CONTRACTS,
  managedMembersInputSchema,
  managedTargetInputSchema,
  type ManagedToolName,
} from "../contracts/managed/managedToolContracts.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import {
  AnalysisCapabilityUnavailableError,
  cancelledBy,
  isAborted,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { EvidenceLocation } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type {
  ManagedArtifactInspection,
  ManagedMemberInspection,
  ManagedNativeBoundaryInspection,
} from "../domain/managed/managedArtifact.js";
import { err, ok, type Result } from "../domain/result.js";
import { inspectManagedArtifactBytes } from "./ManagedArtifactInspector.js";
import { inspectManagedMembersBytes } from "./ManagedMemberInspector.js";
import { inspectManagedNativeBoundariesBytes } from "./ManagedNativeBoundaryInspector.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { managedInspectionTargetFailure } from "../domain/managed/managedReaderFailure.js";
import {
  analysisInputErrorFromIssues,
  invalidAnalysisInputValue,
} from "../domain/inputIssueProjection.js";
import type { z } from "zod";
import {
  hashManagedSource,
  managedCleanupError,
  readManagedSnapshot,
  verifyManagedSourceIdentity,
} from "./ManagedSnapshot.js";
import { errorMessage } from "../kernel/errorMessage.js";
import type { PortablePdbSelection } from "./PortablePdbDebugMap.js";

type ManagedInspectionParameters = Omit<
  z.output<typeof managedMembersInputSchema>,
  "detail"
>;

export class ManagedStaticProvider implements AnalysisProvider {
  readonly #capabilities: readonly CapabilityDescriptor[] =
    managedStaticCapabilities();

  identity(): ProviderIdentity {
    return MANAGED_STATIC_PROVIDER;
  }

  capabilities(): readonly CapabilityDescriptor[] {
    return this.#capabilities;
  }

  createClient(target: BinaryTarget): AnalysisClient {
    return new ManagedStaticClient(target);
  }
}

class ManagedStaticClient implements AnalysisClient {
  #snapshotBytes: Buffer | undefined;
  readonly #resources = new ArtifactResourceScope();

  constructor(private readonly target: BinaryTarget) {}

  async execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ) {
    if (operation === "health")
      return ok(createAnalysisExecution(null, MANAGED_STATIC_PROVIDER));
    if (!isManagedOperation(operation))
      return err(
        new AnalysisCapabilityUnavailableError(
          MANAGED_STATIC_PROVIDER.id,
          operation,
          "Operation is not implemented by the managed static provider.",
        ),
      );
    if (this.target.format !== "pe")
      return err(
        unsupportedTarget(
          operation,
          this.target.path,
          this.target.format,
          `Managed static triage requires a PE target; observed ${this.target.format}.`,
        ),
      );
    try {
      const input =
        operation === "inspect_managed_members"
          ? managedMembersInputSchema.safeParse(parameters)
          : managedTargetInputSchema.safeParse(parameters);
      if (!input.success)
        return err(
          analysisInputErrorFromIssues(
            operation,
            input.error.issues,
            parameters,
          ),
        );
      const inspection: ManagedInspectionParameters = input.data;
      if (inspection.pdb_path !== undefined && inspection.pdb_embedded === true)
        return err(
          invalidAnalysisInputValue(
            operation,
            ["pdb_path"],
            "pdb_path and pdb_embedded are mutually exclusive",
          ),
        );
      const snapshotOptions = {
        signal: options?.signal,
        resources: this.#resources,
        ...(input.data.max_snapshot_bytes === undefined
          ? {}
          : { maxBytes: input.data.max_snapshot_bytes }),
      };
      if (isAborted(options?.signal))
        return err(cancelledBy(operation, options.signal));
      const snapshot = this.#snapshotBytes;
      const observed =
        snapshot === undefined
          ? await readManagedSnapshot(this.target.path, operation, {
              ...snapshotOptions,
              expectedSha256: this.target.sha256,
            })
          : await hashManagedSource(this.target.path, operation, {
              ...snapshotOptions,
              expectedSha256: this.target.sha256,
            });
      const admitted = verifyManagedSourceIdentity(
        this.target,
        observed,
        operation,
      );
      if (!admitted.ok) return admitted;
      const bytes = snapshot ?? observed.bytes;
      if (bytes === undefined)
        throw invariantViolation("Managed snapshot bytes are unavailable");
      this.#snapshotBytes = bytes;
      const pdb =
        operation === "inspect_managed_members"
          ? await readSelectedPdb(inspection, snapshotOptions)
          : undefined;
      if (isAborted(options?.signal))
        return err(cancelledBy(operation, options.signal));
      const result = inspectManagedOperation(
        operation,
        inspection,
        bytes,
        this.target,
        pdb,
      );
      return ok(
        createAnalysisExecution(result, MANAGED_STATIC_PROVIDER, {
          rawResult: null,
          limitations: result.limitations,
          subject: this.target,
          locations: managedLocations(result),
        }),
      );
    } catch (cause: unknown) {
      if (isCleanupFailure(cause))
        return err(this.#cleanupError(operation, cause));
      if (cause instanceof AnalysisError) return err(cause);
      if (isAborted(options?.signal))
        return err(cancelledBy(operation, options.signal));
      const targetFailure = managedInspectionTargetFailure(
        operation,
        this.target.path,
        cause,
      );
      if (targetFailure !== undefined) return err(targetFailure);
      return err(
        new ProviderAdapterError(MANAGED_STATIC_PROVIDER.id, operation, {
          cause,
        }),
      );
    }
  }

  async close(): Promise<Result<null, AnalysisError>> {
    this.#snapshotBytes = undefined;
    try {
      await this.#resources.close();
      return ok(null);
    } catch (cause: unknown) {
      return err(this.#cleanupError("close", cause));
    }
  }

  #cleanupError(operation: string, cause: unknown): ProviderCleanupError {
    const failure = managedCleanupError(cause, this.target.path, operation);
    if (failure instanceof ProviderCleanupError) return failure;
    const cleanup =
      cause instanceof ArtifactReaderFailure ? cause.cleanup : undefined;
    return new ProviderCleanupError(
      MANAGED_STATIC_PROVIDER.id,
      cleanup?.resources ?? [this.target.path],
      {
        reason: cleanup?.reason ?? errorMessage(cause),
      },
      { cause, operation },
    );
  }
}

const isCleanupFailure = (cause: unknown): boolean =>
  cause instanceof RegularFileCleanupFailure ||
  (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined);

const isManagedOperation = (
  operation: AnalysisOperation,
): operation is ManagedToolName =>
  MANAGED_TOOL_CONTRACTS.some(({ name }) => name === operation);

const readSelectedPdb = async (
  { pdb_path: path, pdb_embedded: embedded }: ManagedInspectionParameters,
  options: Parameters<typeof readManagedSnapshot>[2],
): Promise<PortablePdbSelection | undefined> => {
  if (path === undefined)
    return embedded === true ? { kind: "embedded" } : undefined;
  const { bytes, sha256 } = await readManagedSnapshot(
    path,
    "inspect_managed_members",
    options,
  );
  return { kind: "external", path, bytes, sha256 };
};

const inspectManagedOperation = (
  operation: ManagedToolName,
  parameters: ManagedInspectionParameters,
  bytes: Buffer,
  target: BinaryTarget,
  pdb: PortablePdbSelection | undefined,
):
  | ManagedArtifactInspection
  | ManagedMemberInspection
  | ManagedNativeBoundaryInspection => {
  if (operation === "inspect_managed_members") {
    const { type_names: typeNames } = parameters;
    return inspectManagedMembersBytes(bytes, target, {
      ...(typeNames === undefined ? {} : { typeNames }),
      ...(pdb === undefined ? {} : { pdb }),
      ...(parameters.max_metadata_representation_bytes === undefined
        ? {}
        : {
            maxRepresentationBytes:
              parameters.max_metadata_representation_bytes,
          }),
    });
  }
  if (operation === "inspect_managed_artifact") {
    return inspectManagedArtifactBytes(
      bytes,
      target,
      parameters.max_metadata_representation_bytes,
    );
  }
  return inspectManagedNativeBoundariesBytes(
    bytes,
    target,
    parameters.max_metadata_representation_bytes,
  );
};

const managedLocations = (
  result:
    | ManagedArtifactInspection
    | ManagedMemberInspection
    | ManagedNativeBoundaryInspection,
): readonly EvidenceLocation[] => {
  if ("pe" in result) {
    if (result.pe.cli === null) return [{ kind: "file-offset", offset: 0 }];
    return [
      {
        kind: "file-offset-range",
        start: result.pe.cli.header_offset,
        end: result.pe.cli.header_offset + result.pe.cli.header_size,
      },
      ...[result.module, result.assembly]
        .filter((value) => value !== null)
        .map((value) => ({
          kind: "file-offset" as const,
          offset: value.row_offset,
        })),
    ];
  }
  if ("methods" in result)
    return [
      ...(result.module === null
        ? [{ kind: "file-offset" as const, offset: 0 }]
        : [{ kind: "file-offset" as const, offset: result.module.row_offset }]),
      ...result.methods
        .filter((method) => method.body.file_offset !== null)
        .map((method) => ({
          kind: "file-offset" as const,
          offset: method.body.file_offset ?? 0,
        })),
    ];
  return [
    ...(result.module === null
      ? [{ kind: "file-offset" as const, offset: 0 }]
      : [{ kind: "file-offset" as const, offset: result.module.row_offset }]),
    ...result.pinvoke_imports.map((mapping) => ({
      kind: "file-offset" as const,
      offset: mapping.row_offset,
    })),
  ];
};
