import { expect, it } from "vitest";
import { sha256 } from "../../tests/support/sha256.js";
import {
  nativeLoadImageSummarySchema,
  nativeLoadImageViewRequestSchema,
  projectNativeLoadImageView,
} from "../domain/analysisView/nativeLoadImageView.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { intelHexRecord } from "../domain/firmware/hexRecords.fixture.js";
import { createHexRecordDecoder } from "../domain/firmware/hexRecords.js";
import { planIntelHexProgram } from "../domain/firmware/intelHexProgram.js";
import type { NativeLoadImageObservation } from "../domain/native/nativeLoadImage.js";
import { err } from "../domain/result.js";
import {
  attestGhidraIntelHexLoadImage,
  decodedMapMismatch,
} from "./GhidraIntelHexLoadImage.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import { attestGhidraNativeLoadImage } from "./GhidraLoadImageAttest.js";
import { GhidraSessionError } from "./GhidraSessionError.js";
import { projectSessionError } from "./GhidraSessionErrorProjection.js";

type Mapping = NativeLoadImageObservation["mappings"][number];
const table = Buffer.from("00020020910a0008", "hex");
const code = Buffer.from("7047", "hex");
const carrier = Buffer.from(
  [
    intelHexRecord(4, 0, [8, 0]),
    intelHexRecord(0, 0x0a80, [...table.subarray(0, 4)]),
    intelHexRecord(0, 0x0a90, [...code]),
    intelHexRecord(0, 0x0a84, [...table.subarray(4)]),
    intelHexRecord(1, 0),
  ].join("\n"),
);
const packedDigest = sha256(Buffer.concat([table, code]));
const sourceDigest = sha256(carrier);

const mapping = (
  range: Pick<Mapping, "start" | "end" | "length" | "sha256">,
): Mapping => ({
  block: "imported",
  address_space: "ram",
  initialized: true,
  loaded: true,
  overlay: false,
  readable: true,
  writable: true,
  executable: true,
  source_file_index: 0,
  file_offset: null,
  ...range,
});
const scratchRam: Mapping = {
  ...mapping({
    start: "0x20000000",
    end: "0x20000003",
    length: 4,
    sha256: null,
  }),
  block: "scratch",
  initialized: false,
  executable: false,
  source_file_index: null,
};

const fixture = (source = carrier) => {
  const decoder = createHexRecordDecoder("intel-hex", source.length);
  if (!decoder.ok || !decoder.value.write(source).ok)
    throw new Error("Expected valid authored HEX records");
  const decoded = decoder.value.finish();
  if (!decoded.ok) throw new Error("Expected complete HEX input");
  const planned = planIntelHexProgram(decoded.value, {
    variant: "armv7-m",
    vectorAddress: 0x0800_0a80,
  });
  if (!planned.ok) throw new Error("Expected valid authored Reset vector");
  const target = {
    path: "/controlled/toy.hex",
    kind: "executable",
    format: "intel-hex-program",
    architecture: "arm",
    availableArchitectures: ["arm"],
    bits: 32,
    byteOrder: "little",
    sha256: source === carrier ? sourceDigest : sha256(source),
    packedSha256: packedDigest,
    intelHex: planned.value,
  } as const satisfies BinaryTarget;
  const measured: NativeLoadImageObservation = {
    executable_format: "Raw Binary",
    language_id: "ARM:LE:32:Cortex",
    compiler_spec_id: "default",
    image_base: "0x0",
    default_address_space: "ram",
    source_files: [
      {
        name: "packed.bin",
        size: 10,
        original_sha256: packedDigest,
        modified_sha256: packedDigest,
      },
    ],
    mappings: [
      mapping({
        start: "0x8000a90",
        end: "0x8000a91",
        length: 2,
        sha256: sha256(code),
      }),
      mapping({
        start: "0x8000a80",
        end: "0x8000a87",
        length: 8,
        sha256: sha256(table),
      }),
    ],
    relocations: [],
    entry_points: ["0x8000a90"],
    entry_context: [
      {
        address: "0x8000a90",
        registers: [{ name: "TMode", value_hex: "0x1" }],
      },
    ],
  };
  return { target, measured };
};

const withStarts = (
  starts: readonly (readonly [type: number, data: readonly number[]])[],
) =>
  Buffer.from(
    [
      ...carrier.toString().split("\n").slice(0, -1),
      ...starts.map(([type, data]) => intelHexRecord(type, 0, [...data])),
      intelHexRecord(1, 0),
    ].join("\n"),
  );

it("attests the sparse image through inspection and pages contributing HEX lines", async () => {
  const { target, measured } = fixture();
  const result = await attestGhidraNativeLoadImage({
    target,
    measured,
    operation: "inspect_native_load_image",
    client: {},
    mapSessionError: (failure) => {
      throw failure;
    },
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    status: "verified",
    format: "intel-hex-program",
    target_sha256: sourceDigest,
    packed_sha256: packedDigest,
    decoded_bytes: 10,
    entry: { address: "0x8000a90", isa_mode: "thumb", basis: "vector-table" },
    vector_table: { address: "0x8000a80", reset_vector: "0x08000a91" },
    observations: measured,
  });
  const parent = {
    evidenceId: "ev:" + sourceDigest,
    operation: "inspect_native_load_image",
    predicateType: "inspect_native_load_image",
    normalizedResult: result.value,
    limitations: [],
  };
  const summary = projectNativeLoadImageView(parent, { kind: "summary" });
  if (!summary.ok) throw summary.error;
  if (summary.value.kind !== "summary") throw new Error("Expected summary");
  const facts = nativeLoadImageSummarySchema.parse(summary.value.summary);
  expect(summary.value.limitations).toContainEqual(
    expect.stringMatching(
      /Reset.*0x08000a91.*analyze_function.*procedure 0x8000a90/u,
    ),
  );
  expect(summary.value.limitations).toContainEqual(
    expect.stringMatching(/Reset.*0x8000a90.*overlap.*IRQ 0.*0x8000ac0/u),
  );
  expect(facts.counts.regions).toBe(2);
  expect(facts.verification).not.toHaveProperty("regions");

  const view = nativeLoadImageViewRequestSchema.parse({
    kind: "native-load-image",
    collection: "regions",
    limit: 1,
  });
  expect(projectNativeLoadImageView(parent, view)).toMatchObject({
    ok: true,
    value: {
      items: {
        collection: "regions",
        rows: [
          {
            source_index: 0,
            record: {
              address: "0x8000a80",
              size: 8,
              sha256: sha256(table),
              backing: {
                kind: "decoded-region",
                ordinal: 0,
                first_line: 2,
                last_line: 4,
                record_count: 2,
              },
            },
          },
        ],
      },
      coverage: { total: 2, next_offset: 1 },
    },
  });
});

it.each<Partial<Mapping>>([
  { start: "0x8000a92" },
  { end: "0x8000a92" },
  { length: 3 },
  { sha256: sha256(table) },
  { source_file_index: null },
  { initialized: false },
  { loaded: false },
  { overlay: true },
  { address_space: "other" },
  { readable: false },
  { writable: false },
  { executable: false },
])("rejects a decoded region with changed mapping facts %j", (change) => {
  const { target, measured } = fixture();
  Object.assign(measured.mappings[0]!, change);
  expect(attestGhidraIntelHexLoadImage(target, measured)).toMatchObject({
    ok: true,
    value: {
      status: "mismatch",
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: "decoded_region_mapping",
          matched: false,
        }),
      ]),
    },
  });
});

it.each<[string, (observation: NativeLoadImageObservation) => void]>([
  [
    "original_file_sha256",
    (o) => {
      o.source_files[0]!.original_sha256 = sourceDigest;
    },
  ],
  [
    "modified_file_sha256",
    (o) => {
      o.source_files[0]!.modified_sha256 = sourceDigest;
    },
  ],
  [
    "default_address_space",
    (o) => {
      o.default_address_space = "other";
    },
  ],
  [
    "decoded_region_mapping",
    (o) => {
      o.mappings.push({ ...o.mappings[0]! });
    },
  ],
  [
    "decoded_region_mapping",
    (o) => {
      o.mappings.shift();
    },
  ],
  [
    "decoded_region_mapping",
    (o) => {
      o.mappings.push({ ...scratchRam });
    },
  ],
  [
    "decoded_region_mapping",
    (o) => {
      o.mappings.push({
        ...scratchRam,
        start: "0x8000a88",
        end: "0x8000a8b",
      });
    },
  ],
  [
    "entry_points",
    (o) => {
      o.entry_points.push("0x8000a80");
    },
  ],
  [
    "entry_context.TMode",
    (o) => {
      o.entry_context[0]!.registers[0]!.value_hex = "0x0";
    },
  ],
])("reports disagreement in %s", (name, mutate) => {
  const { target, measured } = fixture();
  mutate(measured);
  expect(attestGhidraIntelHexLoadImage(target, measured)).toMatchObject({
    ok: true,
    value: {
      status: "mismatch",
      limitations: expect.not.arrayContaining([
        expect.stringMatching(/analyze_function|IRQ 0/u),
      ]),
      checks: expect.arrayContaining([
        expect.objectContaining({ name, matched: false }),
      ]),
    },
  });
});

it("says that content after the end record was not read", () => {
  const unread = (source = carrier) => {
    const { target, measured } = fixture(source);
    const result = attestGhidraIntelHexLoadImage(target, measured);
    if (!result.ok) throw new Error(result.error);
    expect(result.value.status).toBe("verified");
    return result.value.limitations.filter((line) =>
      line.includes("after its end record"),
    );
  };
  expect(unread()).toEqual([]);
  expect(unread(Buffer.concat([carrier, Buffer.from("\n"), carrier]))).toEqual([
    expect.stringMatching(/from line \d+ on\. REA read only/u),
  ]);
});

it("records offset disclosure as a mismatch without retaining the packed offset", () => {
  const { target, measured } = fixture();
  measured.mappings[0]!.file_offset = 123456;
  const result = attestGhidraIntelHexLoadImage(target, measured);
  if (!result.ok) throw new Error(result.error);
  expect(result.value).toMatchObject({
    status: "mismatch",
    checks: expect.arrayContaining([
      expect.objectContaining({
        name: "mapping_file_offset_absent",
        matched: false,
        file_offset: null,
      }),
    ]),
  });
  expect(result.value.observations.mappings[0]?.file_offset).toBeNull();
  expect(JSON.stringify(result.value)).not.toContain("123456");
  expect(measured.mappings[0]?.file_offset).toBe(123456);
});

it.each([
  { starts: [[5, [8, 0, 0x0a, 0x80]]], names: ["0x8000a80"] },
  { starts: [[5, [8, 0, 0x0a, 0x91]]], names: [] },
  { starts: [], names: [] },
] as const)(
  "reports a declared start only when it names the vector table (%o)",
  ({ starts, names }) => {
    const { target, measured } = fixture(withStarts(starts));
    const result = attestGhidraIntelHexLoadImage(target, measured);
    if (!result.ok) throw new Error(result.error);
    expect(result.value).toMatchObject({
      status: "verified",
      entry: { address: "0x8000a90", basis: "vector-table" },
    });
    const reported = result.value.limitations.filter((line) =>
      line.includes("declares its start"),
    );
    expect(reported).toHaveLength(names.length);
    for (const [index, name] of names.entries()) {
      expect(reported[index]).toContain(name);
      expect(reported[index]).toContain("0x8000a90");
    }
  },
);

it("reports each start record that names the vector table", () => {
  const { target, measured } = fixture();
  const result = attestGhidraIntelHexLoadImage(
    {
      ...target,
      intelHex: {
        ...target.intelHex,
        declaredStart: 0xa80,
        declaredStartSegment: { cs: 0x080, ip: 0x280, line: 2 },
        selection: { ...target.intelHex.selection, vectorAddress: 0xa80 },
      },
    },
    measured,
  );
  if (!result.ok) throw new Error(result.error);
  expect(
    result.value.limitations.filter((line) =>
      line.includes("declares its start"),
    ),
  ).toEqual([
    expect.stringContaining("start as 0xa80"),
    expect.stringContaining("start as CS:IP 0080:0280"),
  ]);
});

it("names the first failed check with both sides of the comparison", () => {
  const { target, measured } = fixture();
  measured.mappings[0]!.sha256 = sha256(table);
  const mismatch = decodedMapMismatch(
    attestGhidraIntelHexLoadImage(target, measured),
  );
  expect(mismatch).toMatchObject({
    check: "decoded_region_mapping",
    address: "0x8000a90",
  });
  expect(mismatch.expected).toContain(sha256(code));
  expect(mismatch.observed).toContain(sha256(table));
  const projected = projectSessionError(
    "health",
    GhidraSessionError.create(
      "admission",
      "mismatch",
      {},
      { cause: new GhidraAdmissionError("decoded_map_mismatch", mismatch) },
    ),
    {
      backing: "decoded-regions",
      limits: { ghidraStartupTimeoutMs: 1_000 },
      programName: undefined,
      source: "fresh-import",
    },
  );
  expect(projected).toMatchObject({
    diagnostics: {
      reason: "decoded_map_mismatch",
      failed_check: "decoded_region_mapping",
      address: "0x8000a90",
      expected: mismatch.expected,
      observed: mismatch.observed,
    },
    remediationAction: expect.stringMatching(
      /open_binary and only its path, then run inspect_artifact/u,
    ),
  });
  expect(decodedMapMismatch(err("unusable"))).toEqual({
    check: "unrepresentable",
    observed: "unusable",
  });
});
