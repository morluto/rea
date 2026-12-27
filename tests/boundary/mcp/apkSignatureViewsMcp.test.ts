import { afterAll, expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { apkSignatureResultSchema } from "../../../src/domain/apkSignature/apkSignatureReport.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

const ART_SHA = "a".repeat(64);
const CERT_SHA = "b".repeat(64);

const makeCert = (subject: string) => ({
  sha256_fingerprint: CERT_SHA,
  subject,
  issuer: "CN=MCP",
  serial_number: "01",
  not_before: "2026-01-01T00:00:00Z",
  not_after: "2027-01-01T00:00:00Z",
  public_key_algorithm: "RSA",
});

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves APK signature rows across %s byte-bounded MCP pages",
  async (mode) => {
    const subjects =
      mode === "ordinary"
        ? Array.from(
            { length: 16 },
            (_, idx) => `CN=s_${String(idx)}_${"a".repeat(90_000)}`,
          )
        : ["CN=head", `CN=big_${"x".repeat(1_200_000)}`, "CN=tail"];
    const digestsHex =
      mode === "ordinary"
        ? Array.from(
            { length: 16 },
            (_, idx) => `${String(idx % 10).repeat(2)}${"ab".repeat(45_000)}`,
          )
        : ["aa", `aa${"bc".repeat(600_000)}`, "cc"];

    const report = apkSignatureResultSchema.parse({
      artifact: { path: "/tmp/apk-mcp.apk", sha256: ART_SHA, bytes: 4096 },
      schemes: {
        v1: {
          present: false,
          has_manifest: false,
          signature_files: [],
          block_files: [],
          signers: [],
        },
        v2: {
          present: true,
          signers: subjects.map((subject, idx) => ({
            uninterpreted_signed_data_bytes: 0,
            uninterpreted_signer_bytes: 0,
            certificate: makeCert(subject),
            digests:
              idx === 0
                ? digestsHex.map((declared_digest_hex) => ({
                    uninterpreted_bytes: 0,
                    signature_algorithm_id: 259,
                    algorithm: "sha256" as const,
                    declared_digest_hex,
                    matches_apk: null,
                  }))
                : [],
            signatures: [],
            public_key_bytes: 294,
            min_sdk: 24,
            max_sdk: 35,
          })),
          uninterpreted_bytes: 0,
        },
        v3: {
          present: true,
          signers: [
            {
              uninterpreted_signed_data_bytes: 0,
              uninterpreted_signer_bytes: 0,
              certificate: makeCert("CN=v3-signer"),
              digests: [],
              signatures: [],
              public_key_bytes: 294,
              min_sdk: 28,
              max_sdk: 35,
              rotation: {
                present: true,
                lineage: subjects.map((subject) => ({
                  certificate: makeCert(subject),
                  flags: 1,
                  unknown_flags: 0,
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
          uninterpreted_bytes: 0,
        },
        "v3.1": { present: false, signers: [], uninterpreted_bytes: 0 },
      },
      source_stamp: { present: false, certificate: null, decode_error: null },
      posture: {
        v1_only: false,
        schemes_agree_on_signer: false,
        signer_change_declared_by_rotation: null,
        v1_signers_match_block_signers: null,
        rotation_present: true,
        source_stamp_present: false,
        strongest_scheme: "v3",
        self_consistent: null,
      },
      runtime_execution: "not-performed",
    });

    const parent = createEvidence(
      { kind: "unknown", reason: "not-observed" },
      { id: "apk-sig-mcp-test", name: "APK Sig MCP", version: "1" },
      {
        predicateType: "rea.analysis",
        operation: "inspect_apk_signature",
        parameters: { path: "/tmp/apk-mcp.apk" },
        result: report,
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("selected views must not rerun APK inspection");
    });
    const { client } = await createApplicationMcpHarness({
      session,
      schemaValidator: validation,
    });
    expect(session.recordEvidence(parent).ok).toBe(true);
    const source = {
      kind: "retained-evidence",
      evidence_id: parent.evidence_id,
    };

    const cases = [
      {
        collection: "signers" as const,
        viewExtra: { schemes: ["v2"] as const },
        expectedIds: subjects.map(
          (_, idx) => `apk:${ART_SHA}:v2:signer:${String(idx)}`,
        ),
        expectedValues: subjects,
        readValue: (row: Record<string, unknown>) =>
          (row.certificate as { subject: string }).subject,
      },
      {
        collection: "digests" as const,
        viewExtra: { signer_ids: [`apk:${ART_SHA}:v2:signer:0`] },
        expectedIds: digestsHex.map(
          (_, idx) => `apk:${ART_SHA}:v2:signer:0:digests:${String(idx)}`,
        ),
        expectedValues: digestsHex,
        readValue: (row: Record<string, unknown>) =>
          row.declared_digest_hex as string,
      },
      {
        collection: "lineage" as const,
        viewExtra: { schemes: ["v3"] as const },
        expectedIds: subjects.map(
          (_, idx) => `apk:${ART_SHA}:v3:signer:0:lineage:${String(idx)}`,
        ),
        expectedValues: subjects,
        readValue: (row: Record<string, unknown>) =>
          (row.certificate as { subject: string }).subject,
      },
    ];

    for (const testCase of cases) {
      const ids: string[] = [];
      const values: string[] = [];
      const offsets: Array<number | null> = [];
      const pageSizes: number[] = [];
      const pageBytes: number[] = [];
      let next: number | null = 0;
      while (next !== null) {
        const reply = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source,
            view: {
              kind: "apk-signature",
              collection: testCase.collection,
              ...testCase.viewExtra,
              offset: next,
              limit: 64,
            },
          },
        });
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        const page = analysisViewResultSchema.parse(
          parseEvidence(reply.structuredContent).normalized_result,
        );
        if (
          page.kind !== "apk-signature" ||
          page.view.collection !== testCase.collection
        )
          throw new Error(`Expected apk-signature ${testCase.collection} page`);
        const bytes = Buffer.byteLength(JSON.stringify(page));
        if (mode === "ordinary")
          expect(bytes).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        expect(page.coverage.total).toBe(testCase.expectedIds.length);
        expect(page.items.length).toBeGreaterThan(0);
        for (const item of page.items) {
          ids.push(item.id);
          values.push(testCase.readValue(item as Record<string, unknown>));
        }
        pageSizes.push(page.items.length);
        pageBytes.push(bytes);
        next = page.coverage.next_offset;
        offsets.push(next);
        expect(offsets.length).toBeLessThanOrEqual(testCase.expectedIds.length);
      }
      if (mode === "oversized-singleton") {
        expect(offsets).toEqual([1, 2, null]);
        expect(pageSizes).toEqual([1, 1, 1]);
        expect(pageBytes[1]).toBeGreaterThan(ANALYSIS_VIEW_PAGE_BYTES);
        expect(pageBytes[0]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
        expect(pageBytes[2]).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
      } else {
        expect(offsets.length).toBeGreaterThan(1);
      }
      expect(ids).toEqual(testCase.expectedIds);
      expect(values).toEqual(testCase.expectedValues);
    }
  },
);
