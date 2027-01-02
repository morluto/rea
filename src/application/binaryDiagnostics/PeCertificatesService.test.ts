import { inspectPeCertificatesInputSchema } from "../../domain/native/peCertificates.js";
import { peCertificateFixture } from "../../native/pe/PeCertificates.fixture.js";
import { parsePeCertificateFixture } from "../../../tests/fixtures/binaryDiagnostics/peCertificates.js";
import { expect, it } from "vitest";
import { PeCertificatesService } from "./PeCertificatesService.js";
import { PE_CERTIFICATES_PROVIDER } from "../../domain/investigationProviders.js";
import type { PeCertificates } from "../../domain/native/peCertificates.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";

const input = inspectPeCertificatesInputSchema.parse({
  path: "/artifacts/app.exe",
});

const bytes = peCertificateFixture(false);
const parsed = await parsePeCertificateFixture(bytes, input);
const inspect = (value: PeCertificates) =>
  new PeCertificatesService({
    identity: PE_CERTIFICATES_PROVIDER,
    inspect: async () => ok(value),
  }).inspect({ path: input.path });

it("retains complete certificate provenance from the production parser", async () => {
  const result = await inspect(structuredClone(parsed));
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toEqual(parsed);
  expect(result.value.locations).toEqual([
    { kind: "artifact-path", path: input.path },
    { kind: "file-offset-range", start: 0x200, end: bytes.length },
  ]);
});

it.each([
  [
    "invented examined entry",
    (value: PeCertificates) => {
      value.coverage.examined_entries += 1;
    },
  ],
  [
    "entries without a table",
    (value: PeCertificates) => {
      value.table = null;
    },
  ],
  [
    "data directory outside the artifact",
    (value: PeCertificates) => {
      value.table!.data_directory_location.offset = value.artifact.bytes;
    },
  ],
  [
    "entry outside its table",
    (value: PeCertificates) => {
      const { location, payload } = value.entries[0]!;
      location.offset = 0;
      location.bytes = payload.location.offset + payload.location.bytes;
    },
  ],
  [
    "payload outside its entry",
    (value: PeCertificates) => {
      const { location } = value.entries[0]!.payload;
      location.bytes += location.offset;
      location.offset = 0;
    },
  ],
  [
    "certificate outside its payload",
    (value: PeCertificates) => {
      value.entries[0]!.pkcs7!.certificates[0]!.location.offset = 0;
    },
  ],
  [
    "complete coverage with undecoded unsigned attributes",
    (value: PeCertificates) => {
      value.entries[0]!.pkcs7!.signers[0]!.unsigned_attribute_oids = [
        "1.3.6.1.4.1.311.3.3.1",
      ];
    },
  ],
] as const)(
  "rejects %s before creating observed Evidence",
  async (_label, mutate) => {
    const value = structuredClone(parsed);
    mutate(value);
    const result = await inspect(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
  },
);
