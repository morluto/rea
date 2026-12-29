import { afterAll, expect, it } from "vitest";
import { apkSignatureResultSchema } from "../../../src/domain/apkSignature/apkSignatureReport.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import {
  connectRetainedView,
  readViewPages,
} from "../../support/mcp/retainedViewPages.js";
import { PAGED_TEXTS } from "../../support/viewPages.js";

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

it("keeps every APK signature row across byte-bounded MCP pages", async () => {
  const subjects = PAGED_TEXTS.map((text) => `CN=${text}`);
  const digestsHex = PAGED_TEXTS.map((text, index) =>
    index
      .toString(16)
      .padStart(2, "0")
      .repeat(Math.ceil(text.length / 2)),
  );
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
  const { client } = await connectRetainedView(parent, validation);
  const signer = `apk:${ART_SHA}:v2:signer`;
  const signers = await readViewPages(
    client,
    parent,
    { kind: "apk-signature", collection: "signers", schemes: ["v2"] },
    (page): readonly unknown[] => page.items,
  );
  expect(signers).toMatchObject(
    subjects.map((subject, index) => ({
      id: `${signer}:${String(index)}`,
      certificate: { subject },
    })),
  );
  const digests = await readViewPages(
    client,
    parent,
    {
      kind: "apk-signature",
      collection: "digests",
      signer_ids: [`${signer}:0`],
    },
    (page): readonly unknown[] => page.items,
  );
  expect(digests).toMatchObject(
    digestsHex.map((declared_digest_hex, index) => ({
      id: `${signer}:0:digests:${String(index)}`,
      declared_digest_hex,
    })),
  );
  const lineage = await readViewPages(
    client,
    parent,
    { kind: "apk-signature", collection: "lineage", schemes: ["v3"] },
    (page): readonly unknown[] => page.items,
  );
  expect(lineage).toMatchObject(
    subjects.map((subject, index) => ({
      id: `apk:${ART_SHA}:v3:signer:0:lineage:${String(index)}`,
      certificate: { subject },
    })),
  );
});
