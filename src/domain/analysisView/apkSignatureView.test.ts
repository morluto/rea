import { expect, it } from "vitest";
import {
  PAGED_TEXTS,
  readProjectedPages,
} from "../../../tests/support/viewPages.js";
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

it("selects nothing for an empty filter", () => {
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
      coverage: { total: 0 },
    });
  }
});

it("keeps every signer, digest and lineage row across byte-bounded pages", () => {
  const subjects = PAGED_TEXTS.map((text) => `CN=${text}`);
  const digests = PAGED_TEXTS.map((text, index) =>
    index
      .toString(16)
      .padStart(2, "0")
      .repeat(Math.ceil(text.length / 2)),
  );
  const report = makeReport(subjects);
  const signers = report.schemes.v2.signers;
  const [first, ...others] = signers;
  if (first === undefined) throw new Error("Expected a v2 signer");
  const parent = makeParent(
    apkSignatureResultSchema.parse({
      ...report,
      schemes: {
        ...report.schemes,
        v2: {
          ...report.schemes.v2,
          signers: [
            {
              ...first,
              digests: digests.map((declared_digest_hex) => ({
                uninterpreted_bytes: 0,
                signature_algorithm_id: 259,
                algorithm: "sha256",
                declared_digest_hex,
                matches_apk: null,
              })),
            },
            ...others,
          ],
        },
        v3: {
          ...report.schemes.v3,
          present: true,
          signers: [
            {
              ...first,
              rotation: {
                present: true,
                lineage: signers.map(({ certificate }) => ({
                  certificate,
                  flags: 1,
                  capabilities: {
                    installed_data: true,
                    shared_uid: false,
                    permission: false,
                    rollback: false,
                    auth: false,
                  },
                })),
                decode_error: null,
              },
            },
          ],
        },
      },
    }),
  );
  const read = (view: Readonly<Record<string, unknown>>) =>
    readProjectedPages(parent, { kind: "apk-signature", ...view }, "items");
  const signer = `apk:${ART_SHA}:v2:signer`;
  expect(read({ collection: "signers", schemes: ["v2"] })).toMatchObject(
    subjects.map((subject, index) => ({
      id: `${signer}:${String(index)}`,
      certificate: { subject },
    })),
  );
  expect(
    read({ collection: "digests", signer_ids: [`${signer}:0`] }),
  ).toMatchObject(
    digests.map((declared_digest_hex, index) => ({
      id: `${signer}:0:digests:${String(index)}`,
      declared_digest_hex,
    })),
  );
  expect(read({ collection: "lineage", schemes: ["v3"] })).toMatchObject(
    subjects.map((subject, index) => ({
      id: `apk:${ART_SHA}:v3:signer:0:lineage:${String(index)}`,
      certificate: { subject },
    })),
  );
});

it("keeps v3.2 unknown in Evidence recorded before it was examined", () => {
  const report = makeReport(["CN=older"]);
  const older = projectAnalysisView(makeParent(report), { kind: "summary" });
  if (!older.ok) throw older.error;
  expect(older.value).toMatchObject({
    unknowns: expect.arrayContaining([
      expect.stringMatching(/^v3\.2 signing was not examined/u),
    ]),
  });
  expect(older.value).not.toHaveProperty(["summary", "schemes", "v3.2"]);

  const current = projectAnalysisView(
    makeParent({
      ...report,
      schemes: {
        ...report.schemes,
        "v3.2": { present: false, signers: [], uninterpreted_bytes: 0 },
      },
    }),
    { kind: "summary" },
  );
  if (!current.ok) throw current.error;
  expect(current.value).toHaveProperty(["summary", "schemes", "v3.2"], {
    present: false,
    signers: 0,
  });
  expect(JSON.stringify(current.value)).not.toContain("was not examined");
});

it("pages v3.2 signers, lineage and the requirement a v3 signer declares", () => {
  const report = makeReport(["CN=base"]);
  const base = report.schemes.v2.signers[0]!;
  const rotation = {
    present: true,
    lineage: [
      {
        certificate: base.certificate,
        flags: 1,
        capabilities: {
          installed_data: true,
          shared_uid: false,
          permission: false,
          rollback: false,
          auth: false,
        },
      },
    ],
    decode_error: null,
  };
  const requirement = { min_sdk: 37, max_sdk: null, decode_error: null };
  const parent = makeParent({
    ...report,
    schemes: {
      ...report.schemes,
      v3: {
        present: true,
        signers: [{ ...base, rotation, hybrid_requirement: requirement }],
        uninterpreted_bytes: 0,
      },
      "v3.2": {
        present: true,
        signers: [
          { ...base, rotation },
          { ...base, rotation },
        ],
        uninterpreted_bytes: 0,
      },
    },
  });
  const page = (
    collection: "signers" | "lineage",
    scheme: "v3" | "v3.2",
  ): unknown => {
    const result = projectAnalysisView(parent, {
      kind: "apk-signature",
      collection,
      schemes: [scheme],
      offset: 0,
      limit: 32,
    });
    if (!result.ok) throw result.error;
    return (result.value as { items?: unknown }).items;
  };
  expect(page("signers", "v3")).toMatchObject([
    { hybrid_requirement: requirement },
  ]);
  expect(page("signers", "v3.2")).toMatchObject([
    { id: `apk:${ART_SHA}:v3.2:signer:0` },
    { id: `apk:${ART_SHA}:v3.2:signer:1` },
  ]);
  expect(page("lineage", "v3.2")).toHaveLength(2);
});
