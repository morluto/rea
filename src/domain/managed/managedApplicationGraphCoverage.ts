import { joinCoverageStatus } from "../coverage.js";
import type { ApplicationGraphEvidence } from "../javascript/javascriptApplicationEvidenceSchemas.js";
import {
  managedInspectionCoverage,
  type ManagedArtifactInspection,
  type ManagedInspectionState,
  type ManagedMemberInspection,
  type ManagedNativeBoundaryInspection,
} from "./managedArtifact.js";
import { managedTokenScopesMatch } from "./managedInspectionEvidence.js";

export type OmittedCallReason =
  | "member-ref"
  | "method-spec"
  | "unknown-target"
  | "method-reference"
  | "absent-node"
  | "self-call";

export type OmittedFieldAccessReason = "member-ref" | "absent-node";

export interface ManagedRelationOmissions {
  readonly callSites: Readonly<Record<OmittedCallReason, number>>;
  readonly fieldAccessSites: Readonly<Record<OmittedFieldAccessReason, number>>;
}

export const omittedRelationSites = (
  omissions: ManagedRelationOmissions | null,
): number =>
  omissions === null
    ? 0
    : [
        ...Object.values(omissions.callSites),
        ...Object.values(omissions.fieldAccessSites),
      ].reduce((total, count) => total + count, 0);

export interface ManagedGraphCoverageSources {
  readonly artifact: ManagedArtifactInspection | null;
  readonly members: ManagedMemberInspection | null;
  readonly boundaries: ManagedNativeBoundaryInspection | null;
}

export interface ManagedGraphProjectionOmissions {
  readonly inputStates: readonly ManagedInspectionState[];
  readonly unscopedTokenRelationships: boolean;
  readonly selectedTypes: readonly string[] | null;
  readonly methodRows: ManagedMemberInspection["method_rows"] | undefined;
  readonly relations: ManagedRelationOmissions | null;
}

type GraphCoverage = ApplicationGraphEvidence["coverage"];

const graphCoverage = <
  Status extends GraphCoverage["status"],
  Count extends (GraphCoverage & { status: Status })["omitted_count"],
>(
  status: Status,
  omittedCount: Count,
) => ({
  status,
  truncated: false as const,
  omitted_count: omittedCount,
  limits: [],
});

export const managedSourceCoverage = (
  state: ManagedInspectionState,
): ApplicationGraphEvidence["coverage"] =>
  state === "complete" ? graphCoverage(state, 0) : graphCoverage(state, null);

export const assessManagedGraphOmissions = (
  sources: ManagedGraphCoverageSources,
  relations: ManagedRelationOmissions | null,
): ManagedGraphProjectionOmissions => ({
  relations,
  unscopedTokenRelationships:
    sources.members !== null &&
    sources.boundaries !== null &&
    (sources.boundaries.pinvoke_imports.some(
      ({ member_token }) => member_token !== null,
    ) ||
      sources.boundaries.native_implementations.length > 0) &&
    !managedTokenScopesMatch(
      sources.members.identity_scope.requires_mvid,
      sources.boundaries.identity_scope.requires_mvid,
    ),
  inputStates: [sources.members, sources.boundaries, sources.artifact].flatMap(
    (source) => (source === null ? [] : [source.coverage.state]),
  ),
  selectedTypes: sources.members?.selection?.type_names ?? null,
  methodRows:
    sources.members === null ||
    (sources.members.method_rows !== null &&
      sources.members.method_rows.offset === 0 &&
      sources.members.method_rows.count === sources.members.method_rows.total)
      ? undefined
      : sources.members.method_rows,
});

export const managedGraphEvidenceCoverage = (
  omissions: ManagedGraphProjectionOmissions,
): ApplicationGraphEvidence["coverage"] => {
  const input = joinCoverageStatus([
    "complete",
    ...omissions.inputStates.map(managedInspectionCoverage),
  ]);
  if (input === "unknown") return graphCoverage(input, null);
  if (
    input === "partial" ||
    omissions.unscopedTokenRelationships ||
    omissions.selectedTypes !== null ||
    omissions.methodRows !== undefined
  )
    return graphCoverage("partial", null);
  const counted = omittedRelationSites(omissions.relations);
  return counted > 0
    ? graphCoverage("partial", counted)
    : graphCoverage("complete", 0);
};
