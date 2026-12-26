import { AnalysisTargetFailureError } from "../analysisErrorCore.js";
import type { TargetFailureOf } from "../targetFailure.js";
import type { ManagedParseIssue } from "./managedArtifact.js";

export interface ManagedMetadataHeaderFacts {
  readonly version: string;
  readonly streamNames: readonly string[];
}

export class ManagedReaderFailure extends Error {
  readonly metadataHeader: ManagedMetadataHeaderFacts | null;

  constructor(
    readonly issue: ManagedParseIssue,
    options?: ErrorOptions & {
      readonly metadataHeader?: ManagedMetadataHeaderFacts;
    },
  ) {
    super(issue.detail, options);
    this.metadataHeader = options?.metadataHeader ?? null;
  }
}

export class ManagedHeapAmbiguityFailure extends ManagedReaderFailure {}

export const isManagedCoverageGap = (code: ManagedParseIssue["code"]) =>
  code === "unsupported-metadata" || code === "unsupported-signature";

/** The ParseFailure format of a managed PE/CLI image and its ECMA-335 metadata. */
export const MANAGED_PE_CLI_FORMAT = "pe-cli";

export const managedIssueTargetFailure = ({
  code,
  scope,
  offset,
  detail,
}: ManagedParseIssue):
  | TargetFailureOf<"malformed" | "unsupported">
  | undefined => {
  if (code === "resource-limit") return undefined;
  const facts = {
    format: MANAGED_PE_CLI_FORMAT,
    detail,
    field: scope,
    ...(offset === null ? {} : { offset }),
  };
  return isManagedCoverageGap(code)
    ? { kind: "unsupported", ...facts, undecodedContent: true }
    : { kind: "malformed", ...facts };
};

export const managedMetadataFailureStatus = (
  issue: ManagedParseIssue,
): "partial" | "malformed" =>
  managedIssueTargetFailure(issue)?.kind === "malformed"
    ? "malformed"
    : "partial";

export const managedInspectionTargetFailure = (
  operation: string,
  path: string,
  cause: unknown,
): AnalysisTargetFailureError | undefined => {
  if (!(cause instanceof ManagedReaderFailure)) return undefined;
  const failure = managedIssueTargetFailure(cause.issue);
  return failure === undefined
    ? undefined
    : new AnalysisTargetFailureError(operation, path, failure, { cause });
};

export const managedFailure = (
  code: ManagedParseIssue["code"],
  scope: string,
  detail: string,
  offset: number | null = null,
): ManagedReaderFailure =>
  new ManagedReaderFailure({ code, scope, offset, detail });

export const retainManagedValueFailure = (
  cause: unknown,
  issues: ManagedParseIssue[],
): ManagedReaderFailure => {
  if (
    !(cause instanceof ManagedReaderFailure) ||
    cause.issue.code === "resource-limit" ||
    cause.issue.code === "unsupported-metadata"
  )
    throw cause;
  if (!(cause instanceof ManagedHeapAmbiguityFailure)) issues.push(cause.issue);
  return cause;
};

export const readManagedValue = <Value>(
  operation: () => Value,
  issues: ManagedParseIssue[],
): Value | undefined => {
  try {
    return operation();
  } catch (cause: unknown) {
    retainManagedValueFailure(cause, issues);
    return undefined;
  }
};

export const uniqueManagedParseIssues = (
  issues: readonly ManagedParseIssue[],
): readonly ManagedParseIssue[] => [
  ...new Map(issues.map((issue) => [JSON.stringify(issue), issue])).values(),
];

export const appendManagedParseIssues = (
  issues: ManagedParseIssue[],
  ...found: readonly (readonly ManagedParseIssue[])[]
): void => {
  for (const list of found) for (const issue of list) issues.push(issue);
};
