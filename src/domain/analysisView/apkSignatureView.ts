import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { digestSchema } from "../digests.js";
import { z } from "zod";
import {
  apkSignatureResultSchema,
  apkSignatureUninterpretedBytes,
  apkSignatureMatchesSubject,
  type ApkSignatureResult,
} from "../apkSignature/apkSignatureReport.js";
import {
  apkSignatureSchemeSchema,
  apkSignatureViewItemsSchema,
  apkSignatureViewRequestSchema,
} from "../apkSignature/apkSignatureQuery.js";
import { cachedImmutableJsonIndex } from "../immutableJson.js";
import type { JsonValue } from "../jsonValue.js";
import { ok, type Result } from "../result.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { filterSet } from "./selectViewRows.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { createRowByteBudget } from "./analysisViewPageBudget.js";
import { PLACEHOLDER_COVERAGE } from "./byteBoundedViewRows.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import {
  boundedViewLimitations,
  boundedViewMessages,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import { evidenceSubjectTarget } from "../evidence.js";
import { isRecord } from "../../kernel/isRecord.js";

const identityFields = new Set([
  "id",
  "scheme",
  "index",
  "signer_id",
  "signer_index",
  "certificate_sha256",
]);
const schemes = ["v1", "v2", "v3", "v3.1"] as const;
type Scheme = (typeof schemes)[number];
type Selection = z.infer<typeof apkSignatureViewRequestSchema>;
const signerId = (
  report: ApkSignatureResult,
  scheme: Scheme,
  index: number,
): string => `apk:${report.artifact.sha256}:${scheme}:signer:${String(index)}`;
const recordId = (
  signer: string,
  collection: "digests" | "lineage",
  index: number,
): string => `${signer}:${collection}:${String(index)}`;

export const apkSignatureSourceCoverageSchema = z.strictObject({
  scope: z.literal("declared-signing-records"),
  uninterpreted_bytes: z.int().nonnegative(),
  signer_identity: z.enum(["complete-within-records", "partial"]),
  lineage_decoding: z.enum(["complete-within-records", "partial"]),
  signature_verification: z.literal("not-performed"),
  v1_entry_coverage: z.literal("unknown"),
  authenticity: z.literal("unknown"),
});
export const apkSignatureSummarySchema = z.strictObject({
  artifact: apkSignatureResultSchema.shape.artifact,
  schemes: z.record(
    apkSignatureSchemeSchema,
    z.strictObject({ present: z.boolean(), signers: z.int().nonnegative() }),
  ),
  signers: z.array(
    z.strictObject({
      id: z.string(),
      scheme: apkSignatureSchemeSchema,
      index: z.int().nonnegative(),
      certificate_sha256: digestSchema.nullable(),
    }),
  ),
  counts: z.strictObject({
    signers: z.int().nonnegative(),
    digests: z.int().nonnegative(),
    lineage: z.int().nonnegative(),
  }),
  source_stamp: apkSignatureResultSchema.shape.source_stamp
    .omit({ certificate: true })
    .extend({ certificate_sha256: digestSchema.nullable() }),
  posture: apkSignatureResultSchema.shape.posture,
  source_coverage: apkSignatureSourceCoverageSchema,
});
interface Checked {
  readonly report: ApkSignatureResult;
  readonly summary: z.infer<typeof apkSignatureSummarySchema>;
  readonly unknowns: readonly string[];
}
const buildChecked = (report: ApkSignatureResult): Checked => {
  const unknowns = [
    "Declared signer and rotation identities are unverified; authenticity and v1 entry coverage remain unknown.",
  ];
  if (report.source_stamp.decode_error !== null)
    unknowns.push(`Source stamp: ${report.source_stamp.decode_error}`);
  const schemeCounts: Partial<Checked["summary"]["schemes"]> = {};
  const identities: z.infer<typeof apkSignatureSummarySchema>["signers"] = [];
  let digests = 0,
    lineage = 0,
    unknownIdentity = false,
    unknownLineage = false;
  for (const scheme of schemes) {
    const { present, signers } = report.schemes[scheme];
    schemeCounts[scheme] = { present, signers: signers.length };
    for (const [index, signer] of signers.entries()) {
      identities.push({
        id: signerId(report, scheme, index),
        scheme,
        index,
        certificate_sha256: signer.certificate?.sha256_fingerprint ?? null,
      });
      unknownIdentity ||= signer.certificate === null;
      if (signer.certificate === null)
        unknowns.push(
          `${scheme} signer ${String(index)} has no resolved declared certificate identity.`,
        );
      if ("decode_error" in signer && signer.decode_error !== null)
        unknowns.push(
          `${scheme} signer ${String(index)}: ${String(signer.decode_error)}`,
        );
      if ("digests" in signer) digests += signer.digests.length;
      if (scheme === "v3" || scheme === "v3.1") {
        const rotation = report.schemes[scheme].signers[index]!.rotation;
        lineage += rotation.lineage.length;
        unknownLineage ||= rotation.decode_error !== null;
        if (rotation.decode_error !== null)
          unknowns.push(
            `${scheme} signer ${String(index)} lineage: ${rotation.decode_error}`,
          );
      }
    }
  }
  const summary = apkSignatureSummarySchema.parse({
    artifact: report.artifact,
    schemes: schemeCounts,
    signers: identities,
    counts: { signers: identities.length, digests, lineage },
    source_stamp: {
      present: report.source_stamp.present,
      certificate_sha256:
        report.source_stamp.certificate?.sha256_fingerprint ?? null,
      decode_error: report.source_stamp.decode_error,
    },
    posture: report.posture,
    source_coverage: {
      scope: "declared-signing-records",
      uninterpreted_bytes: apkSignatureUninterpretedBytes(report),
      signer_identity: unknownIdentity ? "partial" : "complete-within-records",
      lineage_decoding: unknownLineage ? "partial" : "complete-within-records",
      signature_verification: "not-performed",
      v1_entry_coverage: "unknown",
      authenticity: "unknown",
    },
  });
  return { report, summary, unknowns };
};
const checked = cachedImmutableJsonIndex(buildChecked);
const deriveLineageUnknownFlags = (value: unknown): unknown => {
  if (!isRecord(value)) return value;
  const schemes = value.schemes;
  if (!isRecord(schemes)) return value;
  let schemesChanged = false;
  const nextSchemes: Record<string, unknown> = { ...schemes };
  for (const name of ["v3", "v3.1"] as const) {
    const scheme = schemes[name];
    if (!isRecord(scheme) || !Array.isArray(scheme.signers)) continue;
    let signersChanged = false;
    const signers = scheme.signers.map((signer: unknown) => {
      if (!isRecord(signer)) return signer;
      const rotation = signer.rotation;
      if (!isRecord(rotation) || !Array.isArray(rotation.lineage))
        return signer;
      let changed = false;
      const lineage = rotation.lineage.map((node: unknown) => {
        if (
          !isRecord(node) ||
          node.unknown_flags !== undefined ||
          typeof node.flags !== "number"
        )
          return node;
        changed = true;
        return { ...node, unknown_flags: (node.flags & ~0x1f) >>> 0 };
      });
      if (!changed) return signer;
      signersChanged = true;
      return { ...signer, rotation: { ...rotation, lineage } };
    });
    if (!signersChanged) continue;
    schemesChanged = true;
    nextSchemes[name] = { ...scheme, signers };
  }
  return schemesChanged ? { ...value, schemes: nextSchemes } : value;
};

const readReport = createAnalysisViewResultReader({
  safeParse: (input) =>
    apkSignatureResultSchema.safeParse(deriveLineageUnknownFlags(input)),
});
const read = (parent: AnalysisViewParent): Result<Checked, AnalysisError> => {
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const subject = evidenceSubjectTarget(parent.subject);
  if (
    subject !== undefined &&
    !apkSignatureMatchesSubject(report.artifact, subject)
  )
    return invalidAnalysisViewSubject(
      "APK subject does not match its recorded artifact",
    );
  return ok(checked(report) ?? buildChecked(report));
};

function* records(
  report: ApkSignatureResult,
  selection: Selection,
): Generator<Record<string, JsonValue> & { id: string; signer_id?: string }> {
  const wanted = filterSet(selection.schemes);
  for (const scheme of schemes) {
    if (wanted !== undefined && !wanted.has(scheme)) continue;
    for (const [signerIndex, signer] of report.schemes[
      scheme
    ].signers.entries()) {
      const id = signerId(report, scheme, signerIndex);
      if (selection.collection === "signers") {
        const jarSigner = "signature_file" in signer ? signer : undefined;
        const blockSigner = "digests" in signer ? signer : undefined;
        yield {
          id,
          scheme,
          index: signerIndex,
          certificate: signer.certificate,
          uninterpreted_signed_data_bytes:
            blockSigner?.uninterpreted_signed_data_bytes ?? null,
          uninterpreted_signer_bytes:
            blockSigner?.uninterpreted_signer_bytes ?? null,
          certificate_sha256: signer.certificate?.sha256_fingerprint ?? null,
          signatures: blockSigner?.signatures ?? [],
          public_key_bytes: blockSigner?.public_key_bytes ?? null,
          min_sdk: blockSigner?.min_sdk ?? null,
          max_sdk: blockSigner?.max_sdk ?? null,
          signature_file: jarSigner?.signature_file ?? null,
          block_file: jarSigner?.block_file ?? null,
          signer_infos: jarSigner?.signer_infos ?? [],
          decode_error: jarSigner?.decode_error ?? null,
        };
      } else if (selection.collection === "digests" && "digests" in signer) {
        for (const [index, digest] of signer.digests.entries())
          yield {
            ...digest,
            id: recordId(id, "digests", index),
            scheme,
            index,
            signer_id: id,
            signer_index: signerIndex,
          };
      } else if (
        selection.collection === "lineage" &&
        (scheme === "v3" || scheme === "v3.1")
      ) {
        for (const [index, node] of report.schemes[scheme].signers[
          signerIndex
        ]!.rotation.lineage.entries())
          yield {
            ...node,
            certificate_sha256: node.certificate?.sha256_fingerprint ?? null,
            id: recordId(id, "lineage", index),
            scheme,
            index,
            signer_id: id,
            signer_index: signerIndex,
            previous_id:
              index === 0 ? null : recordId(id, "lineage", index - 1),
          };
      }
    }
  }
}

export const projectApkSignatureView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof apkSignatureViewRequestSchema>
  >(admitted, "summary", "apk-signature");
  if (view === undefined)
    return invalidAnalysisView(
      "APK Evidence supports summary and apk-signature signer/digest/lineage pages",
    );
  const parsed = read(parent);
  if (!parsed.ok) return parsed;
  const { report, summary } = parsed.value;
  const shared = {
    ...viewParentIdentity(parent, "inspect_apk_signature"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: boundedViewLimitations(parent),
    unknowns: boundedViewMessages(
      parsed.value.unknowns,
      parent.evidenceId,
      "unknowns",
    ),
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, summary);
  const ids = filterSet(view.ids);
  const signers = filterSet(view.signer_ids);
  const fields = filterSet<string>(view.fields);
  const items: Record<string, JsonValue>[] = [];
  const envelope = {
    kind: "apk-signature" as const,
    view,
    ...shared,
    source_coverage: summary.source_coverage,
    items: [],
    coverage: PLACEHOLDER_COVERAGE,
  } as unknown as JsonValue;
  const budget = createRowByteBudget(envelope, "retain");
  let total = 0;
  const rows =
    ids?.size === 0 || signers?.size === 0 ? [] : records(report, view);
  for (const row of rows) {
    if (ids !== undefined && !ids.has(row.id)) continue;
    if (signers !== undefined && !signers.has(row.signer_id ?? row.id))
      continue;
    if (
      total++ < view.offset ||
      items.length >= view.limit ||
      !budget.canAdmitMore()
    )
      continue;
    const item: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(row))
      if (identityFields.has(key) || fields === undefined || fields.has(key))
        item[key] = value;
    if (budget.admit(item as unknown as JsonValue)) items.push(item);
  }
  return ok({
    kind: "apk-signature" as const,
    view,
    ...shared,
    source_coverage: summary.source_coverage,
    items: apkSignatureViewItemsSchema.parse(items),
    coverage: pageViewCoverage(view.offset, items.length, total),
  });
};
