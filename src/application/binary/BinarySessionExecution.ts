import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import {
  artifactTargetSelectedPath,
  type BinaryTarget,
} from "../../domain/binaryTargetTypes.js";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { EvidenceSubjectTarget } from "../../domain/evidence.js";
import { providerAlternativeRemediation } from "../../domain/providerAlternativeRecovery.js";
import { binaryTargetSelection } from "../../domain/targetIdentity.js";
import { targetSelectionInputs } from "../../domain/targetSelectionInputs.js";
import { err, ok, type Result } from "../../domain/result.js";
import type {
  AnalysisClient,
  AnalysisExecution,
  AnalysisOperation,
  CapabilityDescriptor,
  ExecutionOptions,
} from "../../ports/AnalysisProvider.js";
import { offeredOperationAlternatives } from "../OperationAlternatives.js";
import type { ProviderAlternative } from "../OperationAlternatives.js";
import {
  isSnapshotCacheable,
  requestsStandaloneDecompile,
  requiresNativeSourceAdmissionBeforeReplay,
} from "./AnalysisSnapshotCache.js";
import type { SessionProviderRoute } from "./SessionProviderRouter.js";

interface ActiveExecutionBinding {
  readonly target: BinaryTarget;
  readonly client: AnalysisClient;
  readonly profile: AnalysisProfileCommitment | null;
  readonly route: SessionProviderRoute;
}

/** Return the selected profile only for a capability of its provider. */
export const profileForCapability = (
  profile: AnalysisProfileCommitment | null,
  capability: CapabilityDescriptor,
): AnalysisProfileCommitment | undefined =>
  profile?.provider.id === capability.provider.id ? profile : undefined;

export interface PreparedSessionExecution {
  readonly active: ActiveExecutionBinding;
  readonly capability: CapabilityDescriptor;
  readonly profile: AnalysisProfileCommitment | undefined;
  readonly cacheable: boolean;
  readonly cached: AnalysisExecution | undefined;
}

interface PrepareSessionExecutionInput {
  /** Session admission has already refused a call with no target open. */
  readonly active: ActiveExecutionBinding;
  readonly operation: AnalysisOperation;
  /** The admitted public call, when this operation is a workflow prerequisite. */
  readonly callerOperation: string | undefined;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly snapshotContext?: ExecutionOptions["snapshotContext"];
  readonly nativeSourceAdmitted: boolean;
  /** Current availability as binary_session reports it, not the declaration. */
  readonly isOperationAvailable: (operation: AnalysisOperation) => boolean;
  readonly isOperationAdvertised:
    | ((operation: AnalysisOperation) => boolean)
    | undefined;
  readonly unboundOperationError: (
    operation: AnalysisOperation,
    route: SessionProviderRoute,
  ) => AnalysisError | undefined;
  /**
   * A configured provider, other than the selected one, that declares this
   * operation available for the current target. Absent when none does, so the
   * refusal falls back to the inventory guidance.
   */
  readonly alternativeProvider: (
    operation: AnalysisOperation,
  ) => ProviderAlternative | undefined;
  readonly lookupSnapshot: (
    target: BinaryTarget,
    profile: AnalysisProfileCommitment,
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
  ) => AnalysisExecution | undefined;
}

/** Recovery for an operation absent from the selected binary route. */
const undeclaredOperationGuidance = (
  operation: string,
  entryCommentAvailable: boolean,
): string => {
  const entryComment =
    entryCommentAvailable &&
    (operation === "set_comment" || operation === "set_inline_comment")
      ? `If the address is exactly a function entry and an entry comment is intended, use MCP annotate_native_function with procedure set to that entry and ${operation === "set_comment" ? "comment" : "inline_comment"}, or CLI rea annotate-native-function with the target, entry and ${operation === "set_comment" ? "--comment" : "--inline-comment"}. This edits session metadata, not arbitrary-address comments; whether CLI edits persist after the invocation depends on the provider and selected checkpoint mode. `
      : "";
  return `${entryComment}In MCP, inspect binary_session with detail: "complete" for candidate availability, target support, and capabilities. If a suitable candidate is available, explicitly call open_binary with the same target and its provider_id. In CLI, use rea providers to inspect readiness and capabilities; target support remains unknown until a target is selected. Select an available candidate with --provider and check the result. Switching may discard provider session edits; retained Evidence does not restore them. Candidate availability does not guarantee support for this target.`;
};

/** A present but unavailable capability, the only variant carrying recovery. */
type UnavailableCapability = Extract<
  CapabilityDescriptor,
  { readonly available: false }
>;

/** The refusal for an operation the selected provider cannot run here. */
const capabilityRefusal = (
  input: PrepareSessionExecutionInput,
  capability: UnavailableCapability | undefined,
): AnalysisError => {
  const {
    active,
    operation,
    isOperationAvailable,
    isOperationAdvertised,
    unboundOperationError,
    alternativeProvider,
  } = input;
  const selectionError = unboundOperationError(operation, active.route);
  if (selectionError !== undefined) return selectionError;
  const providerId =
    capability?.provider.id ??
    active.route.binding?.identity.id ??
    active.route.identity.id;
  const reason =
    capability?.reason ?? "operation is not declared by this provider";
  // Both an omitted operation and an unavailable declaration may have a
  // target-compatible sibling that already offered the operation.
  const sibling = alternativeProvider(operation);
  const providerRecovery =
    sibling === undefined
      ? undefined
      : providerAlternativeRemediation({
          operation,
          providerId: sibling.providerId,
          targetPath: artifactTargetSelectedPath(active.target),
          selection: targetSelectionInputs(active.target),
        });
  if (capability === undefined) {
    const annotate = active.route.capabilities.get("annotate_native_function");
    const entryCommentAvailable =
      active.route.binding !== null &&
      annotate?.available === true &&
      annotate.provider.id === active.route.binding.identity.id;
    const isOffered = (alternative: AnalysisOperation) =>
      isOperationAvailable(alternative) &&
      (isOperationAdvertised?.(alternative) ?? true);
    const offered = offeredOperationAlternatives(operation, isOffered);
    const metadataReader = "inspect_native_dispatch_metadata";
    // Keep this hint on the class-label call. The metadata workflow may
    // itself reach list_names after its byte reader declines a request.
    const offerMetadata =
      input.callerOperation === "get_objc_classes" &&
      operation === "list_names" &&
      isOffered(metadataReader);
    const recovery = providerRecovery ?? offered?.remediation;
    const remediationAction = offerMetadata
      ? `Call ${metadataReader} on the open target for decoded dispatch metadata. The class-label inventory requires list_names.${recovery === undefined ? "" : ` ${recovery}`}`
      : recovery;
    const alternatives = offerMetadata ? [metadataReader] : offered?.operations;
    return new AnalysisCapabilityUnavailableError(
      providerId,
      operation,
      reason,
      {
        userMessage: `The selected provider does not declare ${operation}.`,
        fallbackRemediationAction: undeclaredOperationGuidance(
          operation,
          entryCommentAvailable,
        ),
        ...(alternatives === undefined ? {} : { alternatives }),
        ...(remediationAction === undefined ? {} : { remediationAction }),
      },
    );
  }
  return new AnalysisCapabilityUnavailableError(providerId, operation, reason, {
    ...(capability.userMessage === undefined
      ? {}
      : { userMessage: capability.userMessage }),
    ...(providerRecovery !== undefined
      ? { remediationAction: providerRecovery }
      : capability.remediation === undefined
        ? {}
        : { remediationAction: capability.remediation }),
  });
};

/** Resolve capability, profile, and snapshot state before invoking a provider. */
export const prepareSessionExecution = (
  input: PrepareSessionExecutionInput,
): Result<PreparedSessionExecution, AnalysisError> => {
  const {
    active,
    operation,
    parameters,
    nativeSourceAdmitted,
    lookupSnapshot,
  } = input;
  const capability = active.route.capabilities.get(operation);
  if (capability?.available !== true)
    return err(capabilityRefusal(input, capability));
  if (requestsStandaloneDecompile(operation, parameters)) {
    const callDestination = parameters.analysis === "call_destination";
    const declared = callDestination
      ? capability.callDestinationDecompile
      : capability.independentDecompile;
    if (declared !== true)
      return err(
        new AnalysisCapabilityUnavailableError(
          capability.provider.id,
          operation,
          callDestination
            ? "This provider does not declare call-destination decompilation."
            : "This provider does not declare fresh independent decompilation.",
        ),
      );
  }
  const profile = profileForCapability(active.profile, capability);
  const cacheable =
    profile !== undefined &&
    isSnapshotCacheable(
      operation,
      capability,
      parameters,
      input.snapshotContext,
    );
  const cached =
    cacheable &&
    (!requiresNativeSourceAdmissionBeforeReplay(capability.provider.id) ||
      nativeSourceAdmitted)
      ? lookupSnapshot(active.target, profile, operation, parameters)
      : undefined;
  return ok({ active, capability, profile, cacheable, cached });
};

/** Attach the selected profile only when the provider identity agrees. */
export const commitExecutionProfile = (
  operation: AnalysisOperation,
  result: Result<AnalysisExecution, AnalysisError>,
  profile: AnalysisProfileCommitment | undefined,
): Result<AnalysisExecution, AnalysisError> => {
  if (!result.ok || profile === undefined) return result;
  const provider = result.value.provider;
  if (
    provider.id !== profile.provider.id ||
    provider.name !== profile.provider.name ||
    provider.version !== profile.provider.version
  )
    return err(
      new ProviderAdapterError(profile.provider.id, `${operation}:profile`),
    );
  return ok({
    ...result.value,
    analysisProfile: structuredClone(profile),
  });
};

/** Bind an execution to the selected target, preserving valid artifact subjects. */
export const bindExecutionTarget = (
  result: Result<AnalysisExecution, AnalysisError>,
  operation: AnalysisOperation,
  target: BinaryTarget,
): Result<AnalysisExecution, AnalysisError> => {
  if (!result.ok) return result;
  const selection = binaryTargetSelection(target);
  const subject: EvidenceSubjectTarget = {
    path: target.path,
    sha256: target.sha256,
    format: target.format,
    ...(target.architecture === undefined
      ? {}
      : { architecture: target.architecture }),
    ...(selection === null ? {} : { selection }),
  };
  if (
    result.value.subject !== undefined &&
    result.value.subject !== null &&
    result.value.subject.sha256 !== target.sha256 &&
    !isArtifactBundleSubject(operation, result.value.subject, target) &&
    !isInspectedPlistSubject(operation, result.value.subject)
  )
    return err(
      new ProviderAdapterError(
        result.value.provider.id,
        `${operation}:subject`,
      ),
    );
  const provided = result.value.subject;
  if (provided === undefined) return ok({ ...result.value, subject });
  // A provider subject naming the target's own bytes and format is the
  // target, so it makes the target's selection, unless the provider stated
  // one; a null selection is an observation of the whole file.
  return provided !== null &&
    provided.selection === undefined &&
    selection !== null &&
    provided.sha256 === target.sha256 &&
    provided.format === target.format
    ? ok({ ...result.value, subject: { ...provided, selection } })
    : result;
};

/** inspect_plist observes the plist it read, not the session target. */
const isInspectedPlistSubject = (
  operation: AnalysisOperation,
  subject: EvidenceSubjectTarget,
): boolean => operation === "inspect_plist" && subject.format === "plist";

const isArtifactBundleSubject = (
  operation: AnalysisOperation,
  subject: EvidenceSubjectTarget,
  target: BinaryTarget,
): boolean =>
  target.bundleInfoPlist !== undefined &&
  (operation === "inventory_artifact" ||
    operation === "inspect_artifact" ||
    operation === "extract_artifact") &&
  subject.path === artifactTargetSelectedPath(target);
