import { managedModuleRow } from "./managedModuleIdentity.js";
import { z } from "zod";

import { evidenceSchema, type Evidence } from "../evidence.js";
import { evidenceInputSchema } from "../evidenceReference.js";
import type { EvidenceRequestFrameInput } from "../evidenceInputContract.js";
import {
  cliMetadataGuidSchema,
  managedMetadataTokenSchema,
  managedMetadataStatusSchema,
  managedMemberInspectionSchema,
  type ManagedMemberInspection,
} from "./managedArtifact.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { readManagedInspectionEvidence } from "./managedInspectionEvidence.js";
import { AnalysisInputError } from "../analysisErrorCore.js";
import { EvidenceIntegrityError } from "../evidenceErrors.js";
import { err, ok, type Result } from "../result.js";
import { nonEmptyTextSchema } from "../textSchemas.js";
import { incrementCount } from "../valueCounts.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const evidenceIdSchema = prefixedDigestSchema("ev");

const decompilerSchema = z.strictObject({
  name: nonEmptyTextSchema,
  version: nonEmptyTextSchema.nullable().default(null),
  family: z.enum(["ilspy", "dnspy", "dnlib", "mono-cecil", "other"]),
  executable_sha256: digestSchema.nullable().default(null),
  options: z.array(z.string()).default([]),
});

/** Each reconstruction kind names the language its text is written in. */
const RECONSTRUCTION_LANGUAGE = {
  "decompiled-csharp": "csharp",
  "decompiled-il": "il",
  "semantic-pseudocode": "pseudocode",
} as const;

const reconstructionKindSchema = z.enum([
  "decompiled-csharp",
  "decompiled-il",
  "semantic-pseudocode",
]);
const reconstructionLanguageSchema = z.enum(["csharp", "il", "pseudocode"]);

const managedReconstructionMethodInputSchema = z.strictObject({
  token: managedMetadataTokenSchema,
  signature_sha256: digestSchema,
  normalized_il_sha256: digestSchema.nullable(),
  reconstruction: z
    .strictObject({
      kind: reconstructionKindSchema,
      language: reconstructionLanguageSchema,
      text: nonEmptyTextSchema,
      text_sha256: digestSchema.optional(),
      source_path: nonEmptyTextSchema.nullable().optional(),
      start_line: z.int().min(1).nullable().optional(),
      end_line: z.int().min(1).nullable().optional(),
    })
    .superRefine((reconstruction, context) => {
      const language = RECONSTRUCTION_LANGUAGE[reconstruction.kind];
      if (reconstruction.language !== language)
        context.addIssue({
          code: "custom",
          path: ["language"],
          message: `language ${reconstruction.language} does not match kind ${reconstruction.kind}, whose text is ${language}.`,
        });
      const { start_line: start, end_line: end } = reconstruction;
      if (start != null && end != null && end < start)
        context.addIssue({
          code: "custom",
          path: ["end_line"],
          message: `end_line ${String(end)} is before start_line ${String(start)}.`,
        });
    }),
});

/** One method lock carries at most one reconstruction of each kind. */
const managedReconstructionMethodsSchema = z
  .array(managedReconstructionMethodInputSchema)
  .min(1)
  .superRefine((methods, context) => {
    const first = new Map<string, number>();
    for (const [index, { token, reconstruction }] of methods.entries()) {
      const key = `${token}\u0000${reconstruction.kind}`;
      const earlier = first.get(key);
      if (earlier === undefined) {
        first.set(key, index);
        continue;
      }
      context.addIssue({
        code: "custom",
        path: [index, "reconstruction", "kind"],
        message: `methods[${String(index)}] repeats the ${reconstruction.kind} reconstruction of ${token} from methods[${String(earlier)}]; import one reconstruction of each kind per method.`,
      });
    }
  });

type ManagedReconstructionMethodInput = z.infer<
  typeof managedReconstructionMethodInputSchema
>;

const managedReconstructionImportRequestShape = {
  decompiler: decompilerSchema,
  methods: managedReconstructionMethodsSchema,
  notes: z.array(nonEmptyTextSchema).default([]),
};

const reconstructionInput = <Source extends z.ZodType>(source: Source) =>
  z.strictObject({
    ...managedReconstructionImportRequestShape,
    static_members: source,
  });

/** Complete semantic reconstruction input with its original source record. */
export const managedReconstructionImportInputSchema =
  reconstructionInput(evidenceSchema);

/** Public reconstruction request accepts records inline or by exact retained identity. */
export const managedReconstructionImportRequestSchema =
  reconstructionInput(evidenceInputSchema);

const importedMethodSchema = z.strictObject({
  token: managedMetadataTokenSchema,
  declaring_type: z.string().nullable(),
  name: z.string(),
  signature_sha256: digestSchema,
  normalized_il_sha256: digestSchema.nullable(),
  body_sha256: digestSchema.nullable(),
  il_size: z.int().min(0),
  reconstruction: z.strictObject({
    kind: reconstructionKindSchema,
    language: reconstructionLanguageSchema,
    text: nonEmptyTextSchema,
    text_sha256: digestSchema,
    text_length: z.int().min(1),
    line_count: z.int().min(1),
    source_path: nonEmptyTextSchema.nullable(),
    start_line: z.int().min(1).nullable(),
    end_line: z.int().min(1).nullable(),
  }),
  validation: z.strictObject({
    matched_static_member: z.literal(true),
    exact_build_required: z.literal(true),
    canonical_observation: z.literal(false),
    confidence_floor: z.literal("inference"),
  }),
});

export const managedReconstructionImportResultSchema = z.strictObject({
  reconstruction_id: prefixedDigestSchema("mre"),
  phase: z.literal("reconstruction-import"),
  executed: z.literal(false),
  static_observation: z.strictObject({
    evidence_id: evidenceIdSchema,
    artifact_sha256: digestSchema,
    artifact_path: z.string().min(1),
    byte_length: z.int().min(0),
    module_name: z.string().nullable(),
    mvid: cliMetadataGuidSchema.nullable(),
    metadata_status: managedMetadataStatusSchema,
  }),
  decompiler: decompilerSchema.extend({
    options_sha256: digestSchema,
  }),
  summary: z.strictObject({
    imported_methods: z.int().min(1),
    decompiled_csharp_methods: z.int().min(0),
    decompiled_il_methods: z.int().min(0),
    pseudocode_methods: z.int().min(0),
    total_text_bytes: z.int().min(1),
  }),
  methods: z.array(importedMethodSchema).min(1),
  notes: z.array(nonEmptyTextSchema),
  evidence_links: z.array(evidenceIdSchema).length(1),
  limitations: z.array(nonEmptyTextSchema),
});

export type ManagedReconstructionImportInput = z.infer<
  typeof managedReconstructionImportInputSchema
>;
export type ManagedReconstructionImportRequest =
  EvidenceRequestFrameInput<ManagedReconstructionImportInput>;
export type ManagedReconstructionImportResult = z.infer<
  typeof managedReconstructionImportResultSchema
>;

type Member = ManagedMemberInspection["methods"][number];
type ImportedMethod = ManagedReconstructionImportResult["methods"][number];
type StaticObservation =
  ManagedReconstructionImportResult["static_observation"];

const countLines = (text: string): number =>
  text.length === 0 ? 0 : text.split(/\r\n|\r|\n/u).length;

interface LockMismatch {
  readonly field: "token" | "signature_sha256" | "normalized_il_sha256";
  readonly message: string;
}

/** Match one caller lock to its static member, naming the first field that differs. */
const matchObservedMethod = (
  methodsByToken: ReadonlyMap<string, Member>,
  candidate: ManagedReconstructionMethodInput,
): Result<Member, LockMismatch> => {
  const { token } = candidate;
  const observed = methodsByToken.get(token);
  if (observed === undefined)
    return err({
      field: "token",
      message: `Reconstruction method lock ${token} does not match a static managed member observation: no observed method has this token.`,
    });
  if (observed.signature.raw_sha256 !== candidate.signature_sha256)
    return err({
      field: "signature_sha256",
      message: `Reconstruction method lock ${token} does not match the static managed member: signature_sha256 differs from the observed ${observed.signature.raw_sha256}.`,
    });
  const observedIl = observed.body.normalized_il_sha256;
  if (observed.body.status !== "present" || observedIl === null)
    return err({
      field: "normalized_il_sha256",
      message: `Reconstruction method lock ${token} does not match the static managed member: its body is ${observed.body.status} without a normalized IL identity.`,
    });
  if (candidate.normalized_il_sha256 !== observedIl)
    return err({
      field: "normalized_il_sha256",
      message: `Reconstruction method lock ${token} does not match the static managed member: normalized_il_sha256 differs from the observed ${observedIl}.`,
    });
  return ok(observed);
};

const buildImportedMethod = (
  observed: Member,
  candidate: ManagedReconstructionMethodInput,
  textSha256: string,
): ImportedMethod => ({
  token: observed.token,
  declaring_type: observed.declaring_type,
  name: observed.name,
  signature_sha256: observed.signature.raw_sha256,
  normalized_il_sha256: observed.body.normalized_il_sha256,
  body_sha256: observed.body.il_sha256,
  il_size: observed.body.il_size,
  reconstruction: {
    kind: candidate.reconstruction.kind,
    language: candidate.reconstruction.language,
    text: candidate.reconstruction.text,
    text_sha256: textSha256,
    text_length: candidate.reconstruction.text.length,
    line_count: countLines(candidate.reconstruction.text),
    source_path: candidate.reconstruction.source_path ?? null,
    start_line: candidate.reconstruction.start_line ?? null,
    end_line: candidate.reconstruction.end_line ?? null,
  },
  validation: {
    matched_static_member: true as const,
    exact_build_required: true as const,
    canonical_observation: false as const,
    confidence_floor: "inference" as const,
  },
});

const buildReconstructionSummary = (
  methods: readonly ImportedMethod[],
): ManagedReconstructionImportResult["summary"] => {
  const counts = new Map<ImportedMethod["reconstruction"]["kind"], number>();
  const totalTextBytes = methods.reduce((total, { reconstruction }) => {
    incrementCount(counts, reconstruction.kind);
    return total + Buffer.byteLength(reconstruction.text, "utf8");
  }, 0);
  return {
    imported_methods: methods.length,
    decompiled_csharp_methods: counts.get("decompiled-csharp") ?? 0,
    decompiled_il_methods: counts.get("decompiled-il") ?? 0,
    pseudocode_methods: counts.get("semantic-pseudocode") ?? 0,
    total_text_bytes: totalTextBytes,
  };
};

const buildStaticObservation = (
  staticEvidence: Evidence,
  members: ManagedMemberInspection,
): StaticObservation => {
  const module = managedModuleRow(members);
  return {
    evidence_id: staticEvidence.evidence_id,
    artifact_sha256: members.artifact.sha256,
    artifact_path: members.artifact.path,
    byte_length: members.artifact.byte_length,
    module_name: module?.name ?? null,
    mvid: module?.mvid ?? null,
    metadata_status: members.metadata.status,
  };
};

const buildDecompilerRecord = (
  decompiler: ManagedReconstructionImportInput["decompiler"],
): ManagedReconstructionImportResult["decompiler"] => ({
  ...decompiler,
  options_sha256: digestCanonicalValue(
    decompiler.options,
    "Managed reconstruction",
  ),
});

const RECONSTRUCTION_LIMITATIONS = [
  "Decompiler output is imported as reconstruction evidence and analyst inference; metadata and IL observations remain canonical.",
  "This operation did not execute, load, reflect over, debug, instrument, patch, or decompile the target artifact.",
  "The imported reconstruction is valid only for the exact artifact SHA-256, MVID, method signature, and normalized IL shape recorded here.",
  "Obfuscated names, decompiler variables, and control-flow restructuring are not treated as proof without separate validation.",
];

export interface ResolvedManagedReconstructionImport {
  readonly request: ManagedReconstructionImportRequest;
  readonly staticEvidence: Evidence;
  readonly members: ManagedMemberInspection;
  readonly methods: readonly ImportedMethod[];
}

/** Parse the managed member facts once, then validate every caller lock at its request path. */
export const resolveManagedReconstructionImport = (
  input: ManagedReconstructionImportRequest,
): Result<
  ResolvedManagedReconstructionImport,
  AnalysisInputError | EvidenceIntegrityError
> => {
  const source = readManagedInspectionEvidence(
    input.static_members,
    "inspect_managed_members",
    managedMemberInspectionSchema,
    { operation: "import_managed_reconstruction", path: ["static_members"] },
  );
  if (!source.ok) return source;

  const pending = new Set(input.methods.map(({ token }) => token));
  const methodsByToken = new Map<string, Member>();
  for (const method of source.value.result.methods) {
    const { token } = method;
    if (!pending.delete(token)) continue;
    methodsByToken.set(token, method);
    if (pending.size === 0) break;
  }

  const methods: ImportedMethod[] = [];
  for (const [index, candidate] of input.methods.entries()) {
    const observed = matchObservedMethod(methodsByToken, candidate);
    if (!observed.ok)
      return err(
        new AnalysisInputError("import_managed_reconstruction", {}, [
          {
            path: ["methods", index, observed.error.field],
            reason: "invalid_value",
            message: observed.error.message,
          },
        ]),
      );
    const textSha256 = sha256Hex(candidate.reconstruction.text);
    if (
      candidate.reconstruction.text_sha256 !== undefined &&
      candidate.reconstruction.text_sha256 !== textSha256
    ) {
      const message = `Reconstruction text hash mismatch for ${candidate.token}`;
      return err(
        new AnalysisInputError("import_managed_reconstruction", {}, [
          {
            path: ["methods", index, "reconstruction", "text_sha256"],
            reason: "invalid_value",
            message,
          },
        ]),
      );
    }
    methods.push(buildImportedMethod(observed.value, candidate, textSha256));
  }
  return ok({
    request: input,
    staticEvidence: source.value.evidence,
    members: source.value.result,
    methods,
  });
};

/** Build the import solely from facts authenticated and validated by the resolver. */
export const executeManagedReconstructionImport = (
  resolved: ResolvedManagedReconstructionImport,
): ManagedReconstructionImportResult => {
  const { request, staticEvidence, members, methods } = resolved;
  const withoutId: Omit<
    ManagedReconstructionImportResult,
    "reconstruction_id"
  > = {
    phase: "reconstruction-import",
    executed: false,
    static_observation: buildStaticObservation(staticEvidence, members),
    decompiler: buildDecompilerRecord(request.decompiler),
    summary: buildReconstructionSummary(methods),
    methods: [...methods],
    notes: request.notes,
    evidence_links: [staticEvidence.evidence_id],
    limitations: RECONSTRUCTION_LIMITATIONS,
  };
  return managedReconstructionImportResultSchema.parse({
    ...withoutId,
    reconstruction_id: `mre_${digestCanonicalValue(
      withoutId,
      "Managed reconstruction",
    )}`,
  });
};
