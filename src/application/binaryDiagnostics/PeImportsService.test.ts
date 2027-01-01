import { bufferByteSource } from "../../domain/byteSource.js";
import { createHash } from "node:crypto";
import {
  peImportImage,
  peWithoutImportTableFixture,
} from "../../../tests/fixtures/binaryDiagnostics/peImports.js";
import { parsePeImportsFromHandle } from "../../native/pe/PeImportParser.js";
import {
  inspectPeImportsInputSchema,
  peImportsSchema,
  type PeImports,
} from "../../domain/native/peImports.js";
import { expect, it } from "vitest";
import { PeImportsService } from "./PeImportsService.js";
import { PE_IMPORTS_PROVIDER } from "../../domain/investigationProviders.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";

const path = "/artifacts/app.exe";
const parseFixture = (bytes: Buffer) =>
  parsePeImportsFromHandle(
    bufferByteSource(bytes),
    {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    },
    inspectPeImportsInputSchema.parse({ path }),
  );
const report = await parseFixture(peWithoutImportTableFixture());

const inspect = (value: PeImports) =>
  new PeImportsService({
    identity: PE_IMPORTS_PROVIDER,
    inspect: async () => ok(value),
  }).inspect({ path });

it.each(["imports", "delay_imports", "examined_dlls"] as const)(
  "rejects contradictory complete %s coverage",
  async (field) => {
    const result = await inspect({
      ...report,
      coverage: { ...report.coverage, [field]: 1 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
  },
);

it.each(["import_directory", "delay_import_directory"] as const)(
  "accepts unexamined %s declarations only with partial coverage",
  async (field) => {
    for (const status of ["complete", "partial"] as const) {
      const value: PeImports = {
        ...report,
        [field]: { rva: 0xfffffff0, size: 40, locations: [] },
        coverage: {
          ...report.coverage,
          status,
          reason:
            status === "partial"
              ? "First descriptor cannot be examined."
              : null,
        },
        issues:
          status === "partial"
            ? [
                {
                  code: "malformed_entry",
                  location: "0xfffffff0",
                  message: "First descriptor cannot be examined.",
                },
              ]
            : [],
      };
      const result = await inspect(value);
      expect(result.ok).toBe(status === "partial");
      if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
    }
  },
);

it("publishes every consumed directory span as its own Evidence location", async () => {
  const split: PeImports = {
    ...report,
    import_directory: {
      rva: 0x1000,
      size: 40,
      locations: [
        { offset: 0x100, bytes: 20 },
        { offset: 0x1e0, bytes: 20 },
      ],
    },
    imports: [
      {
        index: 0,
        name: "KERNEL32.dll",
        name_rva: 0x1100,
        original_first_thunk_rva: 0x1120,
        first_thunk_rva: 0x1128,
        time_date_stamp: 0,
        forwarder_chain: 0,
        location: { offset: 0x100, bytes: 20 },
        functions: [],
      },
    ],
    coverage: { ...report.coverage, examined_dlls: 1 },
    imphash: { ...report.imphash, reason: "The descriptor has no functions." },
    limitations: ["Loaded import state remains unobserved."],
  };
  const result = await inspect(split);
  if (!result.ok) throw result.error;
  expect(result.value.locations).toEqual([
    { kind: "artifact-path", path: report.artifact.path },
    { kind: "file-offset-range", start: 0x100, end: 0x114 },
    { kind: "file-offset-range", start: 0x1e0, end: 0x1f4 },
  ]);
  const invalid = structuredClone(split);
  invalid.import_directory!.locations[1]!.offset = report.artifact.bytes - 8;
  const outside = await inspect(invalid);
  expect(outside.ok).toBe(false);
  if (!outside.ok) expect(outside.error).toBeInstanceOf(AnalysisOutputError);
});

it("retains examined unsupported descriptors without inventing DLL rows", async () => {
  const partial: PeImports = {
    ...report,
    delay_import_directory: {
      rva: 0x1000,
      size: 64,
      locations: [{ offset: 0x100, bytes: 64 }],
    },
    coverage: {
      ...report.coverage,
      status: "partial",
      reason: "An unsupported descriptor was examined.",
      examined_dlls: 1,
    },
    issues: [
      {
        code: "unsupported_form",
        location: "0x1000",
        message: "Delay descriptor uses virtual addresses.",
      },
    ],
  };
  const result = await inspect(partial);
  if (!result.ok) throw result.error;
  const normalized = peImportsSchema.parse(result.value.normalized_result);
  expect(normalized.coverage).toMatchObject({
    status: "partial",
    examined_dlls: 1,
  });
  expect(normalized.delay_imports).toEqual([]);
  expect(result.value.locations).toEqual([
    { kind: "artifact-path", path },
    { kind: "file-offset-range", start: 0x100, end: 0x140 },
  ]);
});

const withImports = await parseFixture(peImportImage({ bits: 64 }));

it("retains the first IAT slot address in the selected image", async () => {
  const result = await inspect(withImports);
  if (!result.ok) throw result.error;
  const normalized = peImportsSchema.parse(result.value.normalized_result);
  expect(normalized.image_base).toBe("0x180000000");
  expect(normalized.imports[0]?.functions[0]).toMatchObject({
    iat_rva: 0x1040,
    iat_va: "0x180001040",
  });
});

it.each(["a slot VA off by one", "a slot VA without an image base"])(
  "rejects %s as inconsistent provider output",
  async (problem) => {
    const value = structuredClone(withImports);
    if (problem === "a slot VA off by one")
      value.imports[0]!.functions[0]!.iat_va = "0x180001041";
    else delete value.image_base;
    const result = await inspect(value);
    if (result.ok) throw new Error("Unexpected IAT slot");
    expect(result.error).toBeInstanceOf(AnalysisOutputError);
  },
);
