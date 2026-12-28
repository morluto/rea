import type { EspFlashSelection } from "../../domain/firmware/espFlashLocation.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import type { NativeLoadSelection } from "../../domain/rawBinary.js";
import {
  sameFunctionBounds,
  type FunctionBoundsSelection,
} from "../../domain/functionBounds.js";
import { artifactTargetSelectedPath } from "../../domain/binaryTargetTypes.js";
import type { AnalysisProviderSelector } from "../../domain/providerSelection.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import {
  snapshotBindingMismatch,
  snapshotMatchesTarget,
  snapshotTarget,
  type SnapshotBindingMismatch,
  type AnalysisSnapshot,
} from "../../domain/analysisSnapshot.js";
import { parseBinaryTarget } from "../BinaryTargetResolver.js";
import { debugCompanionRejectedError } from "../DebugCompanionAdmission.js";
import type { ArtifactResourceScope } from "../../resources/index.js";
import {
  EvidenceIntegrityError,
  AnalysisSnapshotMismatchError,
} from "../../domain/evidenceErrors.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { err, type Result } from "../../domain/result.js";
import type { SessionProviderRoute } from "./SessionProviderRouter.js";
import {
  profilelessSnapshotMismatch,
  profilelessNativeDispatchProfile,
} from "./ProfilelessNativeWorkflowSnapshot.js";
import { SessionProviderRouter } from "./SessionProviderRouter.js";

export type AnalysisSnapshotLoader = () => Promise<
  Result<AnalysisSnapshot, AnalysisError>
>;

export interface BinarySessionOpenOptions {
  readonly signal?: AbortSignal;
  readonly targetKind?: BinaryTarget["kind"];
  readonly loadSelection?: NativeLoadSelection;
  readonly dsymPath?: string;
  readonly pdbPath?: string;
  readonly espFlash?: EspFlashSelection;
  readonly functionBounds?: FunctionBoundsSelection;
  readonly snapshot?: AnalysisSnapshot;
  readonly loadSnapshot?: AnalysisSnapshotLoader;
  readonly providerId?: AnalysisProviderSelector;
}

interface CurrentOpenBinding {
  readonly target: BinaryTarget;
  readonly profile: AnalysisProfileCommitment | null;
  readonly route: SessionProviderRoute;
}

export interface ResolvedSessionOpen {
  readonly target: BinaryTarget;
  readonly route: SessionProviderRoute;
  readonly sameTarget: boolean;
}

interface ResolveSessionOpenInput {
  readonly resources: ArtifactResourceScope;
  readonly router: SessionProviderRouter;
  readonly current: CurrentOpenBinding | undefined;
  readonly path: string;
  readonly options: BinarySessionOpenOptions;
  readonly stagedSnapshotMismatch: (
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | null,
  ) => SnapshotBindingMismatch | undefined;
}

interface ResolveSessionTargetInput {
  readonly router: SessionProviderRouter;
  readonly current: CurrentOpenBinding | undefined;
  readonly target: BinaryTarget;
  readonly options: BinarySessionOpenOptions;
  readonly stagedSnapshotMismatch: (
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | null,
  ) => SnapshotBindingMismatch | undefined;
}

export const resolveSessionOpen = async (
  input: ResolveSessionOpenInput,
): Promise<Result<ResolvedSessionOpen, AnalysisError>> => {
  const { path, options } = input;
  const parsed = await parseBinaryTarget(path, {
    resources: input.resources,
    ...(options.targetKind === undefined
      ? {}
      : { targetKind: options.targetKind }),
    ...(options.loadSelection === undefined
      ? {}
      : { loadSelection: options.loadSelection }),
    ...(options.dsymPath === undefined ? {} : { dsymPath: options.dsymPath }),
    ...(options.pdbPath === undefined ? {} : { pdbPath: options.pdbPath }),
    ...(options.espFlash === undefined ? {} : { espFlash: options.espFlash }),
    ...(options.functionBounds === undefined
      ? {}
      : { functionBounds: options.functionBounds }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!parsed.ok) return parsed;
  return resolveSessionTarget({ ...input, target: parsed.value });
};

export const resolveSessionTarget = async (
  input: ResolveSessionTargetInput,
): Promise<Result<ResolvedSessionOpen, AnalysisError>> => {
  const { router, current, target, options } = input;
  const sameTarget = sameSessionTarget(current?.target, target);
  const resolvedRoute =
    sameTarget && options.providerId === undefined && current !== undefined
      ? ({ ok: true, value: current.route } as const)
      : await router.resolve(target, options.providerId, options.signal);
  if (!resolvedRoute.ok) return resolvedRoute;
  return validateResolvedSessionTarget({
    ...input,
    route: resolvedRoute.value,
  });
};

export const validateResolvedSessionTarget = (
  input: Omit<ResolveSessionTargetInput, "router"> & {
    readonly route: SessionProviderRoute;
  },
): Result<ResolvedSessionOpen, AnalysisError> => {
  const { current, target, route, options, stagedSnapshotMismatch } = input;
  const unused = unusedPdbCompanion(target, route);
  if (unused !== undefined) return err(unused);
  const sameTarget = sameSessionTarget(current?.target, target);
  const snapshotError = validateSnapshot({
    snapshot: options.snapshot,
    target,
    profile: route.profile,
    profilelessWorkflowProfile: profilelessNativeDispatchProfile(route),
    current,
    stagedSnapshotMismatch,
  });
  if (snapshotError !== undefined) return err(snapshotError);
  return { ok: true, value: { target, route, sameTarget } };
};

const unusedPdbCompanion = (
  target: BinaryTarget,
  route: SessionProviderRoute,
): AnalysisError | undefined => {
  if (target.format !== "pe" || target.pdbCompanion === undefined)
    return undefined;
  const provider = route.binding?.identity.id;
  if (provider === "ghidra") return undefined;
  return debugCompanionRejectedError(
    target.sourcePath ?? target.path,
    {
      reason: `pdb_path is applied only by the ghidra provider; the selected provider is ${provider ?? "none"}`,
      remediationAction:
        "Select provider_id ghidra with Ghidra configured, or omit pdb_path to analyze without the PDB.",
      diagnostics: {
        pdb_path: target.pdbCompanion.sourcePath,
        selected_provider: provider ?? null,
        rejection: "provider_without_pdb_support",
      },
    },
    "pdb_path",
  );
};

const pdbCompanionKey = (target: BinaryTarget): string | undefined =>
  target.format === "pe" && target.pdbCompanion !== undefined
    ? JSON.stringify([
        target.pdbCompanion.sourcePath,
        target.pdbCompanion.sha256,
      ])
    : undefined;

const sameSessionTarget = (
  current: BinaryTarget | undefined,
  target: BinaryTarget,
): boolean =>
  current !== undefined &&
  current.path === target.path &&
  (current.sourcePath ?? current.path) === (target.sourcePath ?? target.path) &&
  artifactTargetSelectedPath(current) === artifactTargetSelectedPath(target) &&
  sameFunctionBounds(current.functionBounds, target.functionBounds) &&
  pdbCompanionKey(current) === pdbCompanionKey(target) &&
  snapshotMatchesTarget(snapshotTarget(current), target);

interface ValidateSnapshotInput {
  readonly snapshot: AnalysisSnapshot | undefined;
  readonly target: BinaryTarget;
  readonly profile: AnalysisProfileCommitment | null;
  readonly profilelessWorkflowProfile: AnalysisProfileCommitment | undefined;
  readonly current: CurrentOpenBinding | undefined;
  readonly stagedSnapshotMismatch: (
    target: BinaryTarget,
    profile: AnalysisProfileCommitment | null,
  ) => SnapshotBindingMismatch | undefined;
}

const validateSnapshot = ({
  snapshot,
  target,
  profile,
  profilelessWorkflowProfile,
  current,
  stagedSnapshotMismatch,
}: ValidateSnapshotInput): EvidenceIntegrityError | undefined => {
  if (snapshot !== undefined) {
    const mismatch =
      profile === null
        ? profilelessSnapshotMismatch(
            snapshot,
            target,
            profilelessWorkflowProfile,
          )
        : snapshotBindingMismatch(snapshot, target, profile);
    if (mismatch !== undefined)
      return new AnalysisSnapshotMismatchError(
        "Analysis snapshot target, provider, or analysis profile does not match the requested binary",
        mismatch,
      );
  }
  const stagedMismatch =
    current === undefined
      ? stagedSnapshotMismatch(
          target,
          profile ?? profilelessWorkflowProfile ?? null,
        )
      : undefined;
  if (stagedMismatch !== undefined)
    return new AnalysisSnapshotMismatchError(
      "Analysis snapshot does not match the staged target, provider, or analysis profile",
      stagedMismatch,
    );
  return undefined;
};
