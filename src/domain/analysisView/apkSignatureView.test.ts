import { expect, it } from "vitest";
import {
  apkSignatureResultSchema,
  type ApkSignatureResult,
} from "../apkSignature/apkSignatureReport.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const ART_SHA = "a".repeat(64);
const CERT_SHA = "b".repeat(64);

const makeReport = (subjects: readonly string[]): ApkSignatureResult =>
  apkSignatureResultSchema.parse({
    artifact: { path: "/tmp/apk-unit.apk", sha256: ART_SHA, bytes: 2048 },
    schemes: {
      v1: {
        present: false,
        has_manifest: false,
        signature_files: [],
        block_files: [],
        signers: [],
      },
      v2: {
        present: subjects.length > 0,
        signers: subjects.map((subject) => ({
          uninterpreted_signed_data_bytes: 0,
          uninterpreted_signer_bytes: 0,
          certificate: {
            sha256_fingerprint: CERT_SHA,
            subject,
            issuer: "CN=Unit",
            serial_number: "01",
            not_before: "2026-01-01T00:00:00Z",
            not_after: "2027-01-01T00:00:00Z",
            public_key_algorithm: "RSA",
          },
          digests: [],
          signatures: [],
          public_key_bytes: 294,
          min_sdk: 24,
          max_sdk: 35,
        })),
        uninterpreted_bytes: 0,
      },
      v3: { present: false, signers: [], uninterpreted_bytes: 0 },
      "v3.1": { present: false, signers: [], uninterpreted_bytes: 0 },
    },
    source_stamp: { present: false, certificate: null, decode_error: null },
    posture: {
      v1_only: false,
      schemes_agree_on_signer: true,
      signer_change_declared_by_rotation: null,
      v1_signers_match_block_signers: null,
      rotation_present: false,
      source_stamp_present: false,
      strongest_scheme: "v2",
      self_consistent: null,
    },
    runtime_execution: "not-performed",
  });

const makeParent = (report: ApkSignatureResult): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"c".repeat(64)}`,
  operation: "inspect_apk_signature",
  normalizedResult: report,
  limitations: [],
});

it("budgets signers after field projection so compact columns fit in 1 page", () => {
  const subjects = Array.from(
    { length: 16 },
    (_, idx) => `CN=s_${String(idx)}_${"a".repeat(90_000)}`,
  );
  const parent = makeParent(makeReport(subjects));

  const compact = projectAnalysisView(parent, {
    kind: "apk-signature",
    collection: "signers",
    fields: ["certificate_sha256"],
    offset: 0,
    limit: 64,
  });
  if (!compact.ok) throw compact.error;
  if (compact.value.kind !== "apk-signature")
    throw new Error("Expected apk-signature page");
  expect(Buffer.byteLength(JSON.stringify(compact.value))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  expect(compact.value.coverage).toMatchObject({
    status: "page",
    examined: 16,
    total: 16,
    next_offset: null,
    exhausted: true,
  });
  expect(compact.value.items).toEqual(
    subjects.map((_, index) => ({
      id: `apk:${ART_SHA}:v2:signer:${String(index)}`,
      scheme: "v2",
      index,
      certificate_sha256: CERT_SHA,
    })),
  );
});

it("keeps empty filters and past-end offsets empty and exhausted", () => {
  const parent = makeParent(makeReport(["CN=only-0", "CN=only-1"]));
  for (const emptyView of [
    {
      kind: "apk-signature" as const,
      collection: "signers" as const,
      ids: [],
      offset: 0,
      limit: 32,
    },
    {
      kind: "apk-signature" as const,
      collection: "digests" as const,
      signer_ids: [],
      offset: 0,
      limit: 32,
    },
    {
      kind: "apk-signature" as const,
      collection: "lineage" as const,
      schemes: [],
      offset: 0,
      limit: 32,
    },
  ]) {
    const res = projectAnalysisView(parent, emptyView);
    if (!res.ok) throw res.error;
    expect(res.value).toMatchObject({
      kind: "apk-signature",
      items: [],
      coverage: {
        status: "empty",
        examined: 0,
        total: 0,
        next_offset: null,
        exhausted: true,
      },
    });
  }

  const pastEnd = projectAnalysisView(parent, {
    kind: "apk-signature",
    collection: "signers",
    offset: 99,
    limit: 32,
  });
  if (!pastEnd.ok) throw pastEnd.error;
  expect(pastEnd.value).toMatchObject({
    kind: "apk-signature",
    items: [],
    coverage: {
      status: "empty",
      examined: 0,
      total: 2,
      next_offset: null,
      exhausted: true,
    },
  });
});

it("loads saved APK lineage evidence that predates unknown_flags", () => {
  const base = makeReport(["CN=legacy"]);
  const signer = base.schemes.v2.signers[0]!;
  const legacy = {
    ...base,
    schemes: {
      ...base.schemes,
      v3: {
        present: true,
        signers: [
          {
            ...signer,
            rotation: {
              present: true,
              decode_error: null,
              lineage: [
                {
                  certificate: signer.certificate,
                  flags: 0x20,
                  capabilities: {
                    installed_data: false,
                    shared_uid: false,
                    permission: false,
                    rollback: false,
                    auth: false,
                  },
                },
              ],
            },
          },
        ],
        uninterpreted_bytes: 0,
      },
    },
  } as unknown as ApkSignatureResult;
  const view = projectAnalysisView(makeParent(legacy), {
    kind: "apk-signature",
    collection: "lineage",
    offset: 0,
    limit: 32,
  });
  if (!view.ok) throw view.error;
  expect(view.value).toMatchObject({
    kind: "apk-signature",
    items: [{ flags: 0x20, unknown_flags: 0x20 }],
  });
});
