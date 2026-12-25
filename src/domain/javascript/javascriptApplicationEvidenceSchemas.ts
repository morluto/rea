import { coverageStatusSchema, type CoverageStatus } from "../coverage.js";
import { z } from "zod";
import { javascriptSourceRangeSchema } from "./javascriptSourceCoordinates.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { nonEmptyTextSchema } from "../textSchemas.js";

const unsafePathSegments = new Set(["", ".", ".."]);
const isSafeRelativePath = (path: string): boolean => {
  if (path.startsWith("/")) return false;
  return path.split("/").every((part) => !unsafePathSegments.has(part));
};
const relativePathSchema = z
  .string()
  .min(1)
  .refine(
    isSafeRelativePath,
    "Expected a normalized relative POSIX path without traversal",
  );

const applicationEvidenceAuthoritySchema = z.enum([
  "artifact-bytes",
  "ast-static-analysis",
  "static-relationship-inference",
  "passive-cdp-runtime",
  "cross-layer-reconciliation",
  "cross-version-comparison",
  "controlled-replay",
  "native-analysis-provider",
  "managed-static-analysis",
  "historical-reference",
  "user-assertion",
  "unknown",
]);

const applicationFactStateSchema = z.enum([
  "observed",
  "inferred",
  "unknown",
  "unavailable",
]);

const applicationConfidenceSchema = z.enum([
  "exact",
  "high",
  "medium",
  "low",
  "unknown",
]);

const applicationUnavailableReasonSchema = z.enum([
  "not-applicable",
  "not-observed",
  "truncated",
  "provider-unavailable",
  "unresolved",
  "unknown",
]);

const unavailableFactSchema = z.strictObject({
  available: z.literal(false),
  reason: applicationUnavailableReasonSchema,
  detail: nonEmptyTextSchema,
});

const availableArtifactSchema = z
  .strictObject({
    available: z.literal(true),
    artifact_id: prefixedDigestSchema("art"),
    sha256: digestSchema,
  })
  .superRefine((artifact, context) => {
    if (artifact.artifact_id !== `art_${artifact.sha256}`)
      context.addIssue({
        code: "custom",
        path: ["artifact_id"],
        message: "Artifact identifier must commit the same SHA-256 digest",
      });
  });

const applicationArtifactReferenceSchema = z.discriminatedUnion("available", [
  availableArtifactSchema,
  unavailableFactSchema,
]);

const sourceRangeSchema = javascriptSourceRangeSchema.safeExtend({
  kind: z.literal("source-range"),
  source: nonEmptyTextSchema,
});

const fileOffsetRangeSchema = z
  .strictObject({
    kind: z.literal("file-offset-range"),
    start: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    end: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .superRefine((location, context) => {
    if (location.end < location.start)
      context.addIssue({
        code: "custom",
        path: ["end"],
        message: "File offset range end must not precede its start",
      });
  });

const applicationLocationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("artifact-path"),
    path: relativePathSchema,
  }),
  sourceRangeSchema,
  fileOffsetRangeSchema,
  z.strictObject({
    kind: z.literal("url"),
    url: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("runtime"),
    capture_sha256: digestSchema,
    target_key: nonEmptyTextSchema,
    frame_key: nonEmptyTextSchema.nullable(),
    script_key: nonEmptyTextSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("native-address"),
    address: nonEmptyTextSchema,
    symbol: nonEmptyTextSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("package-export"),
    package_name: nonEmptyTextSchema,
    export_path: nonEmptyTextSchema,
  }),
]);

export const applicationGraphEvidenceLocationSchema = z.discriminatedUnion(
  "available",
  [
    z.strictObject({
      available: z.literal(true),
      value: applicationLocationSchema,
    }),
    unavailableFactSchema,
  ],
);

const applicationExtractorSchema = z.strictObject({
  name: z.string().min(1),
  version: z.string().min(1),
  operation: z.string().min(1),
  executable_sha256: digestSchema.nullable(),
});

const applicationLimitSchema = z.strictObject({
  name: z.string().min(1),
  value: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  unit: z.enum([
    "items",
    "bytes",
    "milliseconds",
    "depth",
    "characters",
    "instructions",
    "other",
  ]),
});

const coverageLimitsSchema = z.array(applicationLimitSchema);
const omittedCountSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER);

export const applicationCoverageSchema = z.union([
  z.strictObject({
    status: z.literal("complete"),
    truncated: z.literal(false),
    omitted_count: z.literal(0),
    limits: coverageLimitsSchema,
  }),
  z.strictObject({
    status: z.literal("partial"),
    truncated: z.literal(false),
    omitted_count: omittedCountSchema.nullable(),
    limits: coverageLimitsSchema,
  }),
  z.strictObject({
    status: z.literal("partial"),
    truncated: z.literal(true),
    omitted_count: z.union([omittedCountSchema.positive(), z.null()]),
    limits: z.array(applicationLimitSchema).min(1),
  }),
  z.strictObject({
    status: z.enum(["unknown", "unavailable"]),
    truncated: z.literal(false),
    omitted_count: z.null(),
    limits: coverageLimitsSchema,
  }),
]);
export type ApplicationCoverage = z.infer<typeof applicationCoverageSchema>;

export const applicationCoverageStatusSchema = z.enum([
  ...coverageStatusSchema.options,
  "unavailable",
]);

export const applicationCoverageKnowledge = (
  status: z.infer<typeof applicationCoverageStatusSchema>,
): CoverageStatus => (status === "unavailable" ? "unknown" : status);

export const completeApplicationCoverage = (
  limits: ApplicationCoverage["limits"] = [],
): ApplicationCoverage =>
  applicationCoverageSchema.parse({
    status: "complete",
    truncated: false,
    omitted_count: 0,
    limits,
  });

export const partialApplicationCoverage = (
  limits: ApplicationCoverage["limits"],
  omittedCount: number | null,
): ApplicationCoverage =>
  applicationCoverageSchema.parse({
    status: "partial",
    truncated: false,
    omitted_count: omittedCount,
    limits,
  });

export const truncatedApplicationCoverage = (
  limits: ApplicationCoverage["limits"],
  omittedCount: number | null,
): ApplicationCoverage =>
  applicationCoverageSchema.parse({
    status: "partial",
    truncated: true,
    omitted_count: omittedCount,
    limits,
  });

const applicationGraphEvidenceBaseSchema = z.strictObject({
  authority: applicationEvidenceAuthoritySchema,
  state: applicationFactStateSchema,
  confidence: applicationConfidenceSchema,
  artifact: applicationArtifactReferenceSchema,
  location: applicationGraphEvidenceLocationSchema,
  extractor: applicationExtractorSchema,
  coverage: applicationCoverageSchema,
  limitations: z.array(nonEmptyTextSchema),
  evidence_ids: z.array(prefixedDigestSchema("ev")),
});

export const applicationGraphEvidenceContextSchema =
  applicationGraphEvidenceBaseSchema.omit({ location: true });

type EvidenceValue = z.infer<typeof applicationGraphEvidenceBaseSchema>;
type EvidenceIssueSink = {
  addIssue(issue: {
    readonly code: "custom";
    readonly path?: PropertyKey[];
    readonly message: string;
  }): void;
};

const inferredAuthorityLabels = new Map<
  ApplicationGraphEvidenceContext["authority"],
  string
>([
  ["static-relationship-inference", "Static relationship"],
  ["cross-layer-reconciliation", "Cross-layer reconciliation"],
  ["cross-version-comparison", "Cross-version comparison"],
]);

const checkAuthorityState = (
  evidence: ApplicationGraphEvidenceContext,
  context: EvidenceIssueSink,
): void => {
  const label = inferredAuthorityLabels.get(evidence.authority);
  if (label !== undefined && evidence.state !== "inferred")
    context.addIssue({
      code: "custom",
      path: ["state"],
      message: `${label} authority must remain inferred`,
    });
  if (
    evidence.authority === "unknown" &&
    !["unknown", "unavailable"].includes(evidence.state)
  )
    context.addIssue({
      code: "custom",
      path: ["state"],
      message: "Unknown authority cannot claim an observed fact",
    });
};

const checkStateConfidence = (
  evidence: ApplicationGraphEvidenceContext,
  context: EvidenceIssueSink,
): void => {
  if (
    ["unknown", "unavailable"].includes(evidence.state) &&
    (evidence.confidence !== "unknown" || evidence.limitations.length === 0)
  )
    context.addIssue({
      code: "custom",
      message:
        "Unknown and unavailable facts require unknown confidence and an explicit limitation",
    });
  if (evidence.state === "observed" && evidence.confidence === "unknown")
    context.addIssue({
      code: "custom",
      path: ["confidence"],
      message: "Observed facts require a bounded non-unknown confidence",
    });
  if (
    evidence.state === "inferred" &&
    !["high", "medium", "low"].includes(evidence.confidence)
  )
    context.addIssue({
      code: "custom",
      path: ["confidence"],
      message: "Inferred facts require high, medium, or low confidence",
    });
  if (evidence.confidence === "exact" && evidence.state !== "observed")
    context.addIssue({
      code: "custom",
      path: ["confidence"],
      message: "Exact confidence is reserved for observed facts",
    });
};

const checkContextTraceability = (
  evidence: ApplicationGraphEvidenceContext,
  context: EvidenceIssueSink,
): void => {
  if (evidence.state === "inferred" && evidence.limitations.length === 0)
    context.addIssue({
      code: "custom",
      path: ["limitations"],
      message: "Inferred facts require an explicit limitation",
    });
  if (
    evidence.coverage.status !== "complete" &&
    evidence.limitations.length === 0
  )
    context.addIssue({
      code: "custom",
      path: ["limitations"],
      message: "Non-complete coverage requires an explicit limitation",
    });
};

export const isCompatibleApplicationGraphEvidenceLocation = (
  evidence: Pick<ApplicationGraphEvidenceContext, "state">,
  location: z.infer<typeof applicationGraphEvidenceLocationSchema>,
): boolean => evidence.state !== "observed" || location.available;

const checkTraceability = (
  evidence: EvidenceValue,
  context: EvidenceIssueSink,
): void => {
  if (
    !isCompatibleApplicationGraphEvidenceLocation(evidence, evidence.location)
  )
    context.addIssue({
      code: "custom",
      path: ["location"],
      message: "Observed facts require an actionable location",
    });
  checkContextTraceability(evidence, context);
};

const checkArtifactBacking = (
  evidence: ApplicationGraphEvidenceContext,
  context: EvidenceIssueSink,
): void => {
  const artifactBacked = [
    "artifact-bytes",
    "ast-static-analysis",
    "controlled-replay",
    "native-analysis-provider",
    "managed-static-analysis",
  ].includes(evidence.authority);
  if (
    artifactBacked &&
    evidence.state !== "unavailable" &&
    !evidence.artifact.available
  )
    context.addIssue({
      code: "custom",
      path: ["artifact"],
      message: "Artifact-backed facts require a content digest",
    });
};

export const isValidApplicationGraphEvidenceContext = (
  evidence: ApplicationGraphEvidenceContext,
): boolean => {
  let valid = true;
  const sink: EvidenceIssueSink = {
    addIssue: () => {
      valid = false;
    },
  };
  checkAuthorityState(evidence, sink);
  checkStateConfidence(evidence, sink);
  checkContextTraceability(evidence, sink);
  checkArtifactBacking(evidence, sink);
  return valid;
};

export const applicationGraphEvidenceSchema =
  applicationGraphEvidenceBaseSchema.superRefine((evidence, context) => {
    checkAuthorityState(evidence, context);
    checkStateConfidence(evidence, context);
    checkTraceability(evidence, context);
    checkArtifactBacking(evidence, context);
  });

export const applicationNodeIdentitySchema = z.discriminatedUnion("strategy", [
  z.strictObject({
    strategy: z.literal("content-digest"),
    stability: z.literal("global-exact"),
    sha256: digestSchema,
  }),
  z.strictObject({
    strategy: z.literal("source-map-original"),
    stability: z.literal("source-map-exact"),
    source_map_sha256: digestSchema,
    original_source: z.string(),
    source_root: z.string().nullable(),
    source_sha256: digestSchema.nullable(),
    source_index: z.int().min(0),
    declaration_index: z.int().min(0),
  }),
  z.strictObject({
    strategy: z.literal("canonical-path"),
    stability: z.literal("artifact-version"),
    artifact_sha256: digestSchema,
    path: relativePathSchema,
  }),
  z.strictObject({
    strategy: z.literal("structural-fingerprint"),
    stability: z.literal("cross-version-inference"),
    algorithm: z.string().min(1),
    fingerprint_sha256: digestSchema,
    basis: z
      .array(
        z.enum([
          "syntax-tree",
          "control-flow",
          "imports",
          "exports",
          "literals",
          "api-usage",
        ]),
      )
      .min(1),
  }),
  z.strictObject({
    strategy: z.literal("artifact-local-key"),
    stability: z.literal("artifact-version"),
    artifact_sha256: digestSchema,
    namespace: nonEmptyTextSchema,
    key: z.string(),
  }),
  z.strictObject({
    strategy: z.literal("runtime-instance"),
    stability: z.literal("capture-only"),
    capture_evidence_id: prefixedDigestSchema("ev"),
    capture_sha256: digestSchema,
    runtime_key: nonEmptyTextSchema,
  }),
  z.strictObject({
    strategy: z.literal("observation-fingerprint"),
    stability: z.literal("observation-only"),
    observation_sha256: digestSchema,
    scope: nonEmptyTextSchema,
  }),
]);

export type ApplicationGraphEvidence = z.infer<
  typeof applicationGraphEvidenceSchema
>;

export type ApplicationGraphEvidenceContext = z.infer<
  typeof applicationGraphEvidenceContextSchema
>;

export type ApplicationNodeIdentity = z.infer<
  typeof applicationNodeIdentitySchema
>;

export const qualifyJavaScriptLoaderEvidence = (
  evidence: ApplicationGraphEvidence,
  condition: string,
): ApplicationGraphEvidence => ({
  ...evidence,
  confidence:
    evidence.confidence === "exact" || evidence.confidence === "high"
      ? "medium"
      : evidence.confidence,
  coverage:
    evidence.coverage.status === "complete"
      ? { ...evidence.coverage, status: "partial" }
      : evidence.coverage,
  limitations: [...evidence.limitations, condition],
});
