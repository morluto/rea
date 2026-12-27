import { expect, it } from "vitest";
import { NativeInitializersService } from "./NativeInitializersService.js";
import { NATIVE_INITIALIZERS_PROVIDER } from "../../domain/investigationProviders.js";
import type { NativeInitializers } from "../../domain/native/nativeInitializers.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import { readNativeInitializers } from "../../native/initializers/NativeInitializersProvider.js";
import { machoArm64FatInitializers } from "../../native/initializers/NativeInitializers.fixture.js";

const identity = NATIVE_INITIALIZERS_PROVIDER;
const report: NativeInitializers = {
  artifact: { path: "/artifacts/app", sha256: "a".repeat(64), bytes: 4096 },
  format: "elf",
  status: "parsed",
  applicability: "applicable",
  architecture: "x86_64",
  bits: 64,
  byte_order: "little",
  machine: 62,
  elf_type: 3,
  slice: null,
  coverage: {
    status: "complete",
    examined_entries: 1,
    total_entries: 1,
    returned_entries: 1,
    offset: 0,
    limit: 64,
  },
  entries: [
    {
      index: 0,
      kind: "init_array",
      slot_va: "0x200",
      slot_file_offset: 512,
      slot_bytes: 8,
      value_va: "0x100",
      value_file_offset: 256,
      slot_section: { name: ".init_array", trust: "observed-untrusted" },
      section: { name: ".text", trust: "observed-untrusted" },
      symbol: { name: "ctor", trust: "observed-untrusted" },
      resolution: "relative_addend",
      detail: "DT_INIT_ARRAY",
    },
  ],
  limitations: ["fixture limitation"],
};

const serviceFor = (value: NativeInitializers) =>
  new NativeInitializersService({
    identity,
    inspect: () => Promise.resolve(ok(value)),
  });

const readArm64Fixture = () => {
  const bytes = machoArm64FatInitializers();
  return readNativeInitializers(
    bytes,
    { ...report.artifact, bytes: bytes.length },
    {
      path: report.artifact.path,
      offset: 0,
      limit: 64,
      architecture: "arm64",
    },
  );
};

const arm = await readArm64Fixture();
if (arm.slice === null || arm.entries.length === 0)
  throw new Error("Expected an initializer in the authored universal slice");
const selected = { ...arm, slice: arm.slice };
const inspectArm = (value: NativeInitializers) =>
  serviceFor(value).inspect({
    path: report.artifact.path,
    architecture: "arm64",
  });
const invalid = { ok: false, error: { _tag: "AnalysisOutputError" } };

it("records the selected image and each slot range as Evidence", async () => {
  const result = await serviceFor(report).inspect({
    path: report.artifact.path,
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    confidence: "observed",
    subject: { identity: { format: "elf", architecture: "x86_64" } },
    normalized_result: report,
    locations: [
      { kind: "artifact-path", path: report.artifact.path },
      { kind: "file-offset-range", start: 512, end: 520 },
    ],
  });
});

it.each(["arm64", "x86_64", undefined] as const)(
  "binds a universal initializer report to the caller's architecture %s",
  async (architecture) => {
    const result = await serviceFor(selected).inspect({
      path: report.artifact.path,
      ...(architecture === undefined ? {} : { architecture }),
    });
    expect(result.ok).toBe(architecture === "arm64");
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(AnalysisOutputError);
      return;
    }
    expect(result.value).toMatchObject({
      subject: {
        identity: { format: "mach-o-universal", architecture: "arm64" },
      },
      normalized_result: selected,
      parameters: { architecture: "arm64" },
    });
  },
);

it("rejects an architecture selection when the report has no universal slice", async () => {
  const result = await serviceFor(report).inspect({
    path: report.artifact.path,
    architecture: "arm64",
  });
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError" },
  });
});

it.each([
  ["a page that does not match the request", { offset: 1 }],
  ["a limit that does not match the request", { limit: 63 }],
  ["a returned count that differs from the entries", { returned_entries: 0 }],
  ["partial coverage on a parsed report", { status: "partial" }],
  ["unknown coverage on a parsed report", { status: "unknown" }],
] as const)("rejects provider output with %s", async (_label, coverage) => {
  const result = await serviceFor({
    ...report,
    coverage: { ...report.coverage, ...coverage },
  }).inspect({ path: report.artifact.path });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
});

it("rejects a slot offset outside the artifact", async () => {
  const [entry] = report.entries;
  const result = await serviceFor({
    ...report,
    entries: [{ ...entry!, slot_file_offset: 4092 }],
  }).inspect({ path: report.artifact.path });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
});

it.each([
  { machine: 0x01000007 },
  { architecture: "x86_64" as const },
  { format: "elf" as const },
  { slice: { ...selected.slice, architecture: "x86_64" as const } },
])(
  "refuses contradictory selected-image facts %j before Evidence",
  async (changes) => {
    expect(await inspectArm({ ...selected, ...changes })).toMatchObject(
      invalid,
    );
  },
);

it.each([
  ["arm64e", 0, false],
  ["arm64e", 1, false],
  ["arm64e", 0x8000000c, false],
  ["arm64e", 0x80000002, true],
  ["arm64e.x1", 0x8000000c, true],
  ["arm64e.x1", 0x80000002, false],
  ["arm64", 0x80000002, true],
] as const)(
  "checks %s selection against subtype %i (accepted %s)",
  async (architecture, cpu_subtype, accepted) => {
    const result = await serviceFor({
      ...selected,
      slice: { ...selected.slice, cpu_subtype },
    }).inspect({ path: report.artifact.path, architecture });
    expect(result).toMatchObject(accepted ? { ok: true } : invalid);
  },
);

it.each(["slot_file_offset", "value_file_offset"] as const)(
  "refuses %s in the container outside the selected slice",
  async (field) => {
    const value = structuredClone(selected);
    value.entries[0]![field] = 0;
    expect(await inspectArm(value)).toMatchObject(invalid);
  },
);

it("keeps an entry offset that starts at the selected slice", async () => {
  const value = structuredClone(selected);
  value.entries[0]!.value_file_offset = selected.slice.file_offset;
  const result = await inspectArm(value);
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toEqual(value);
});

it.each([
  { label: "ends at EOF", extraOffset: 0, extraSize: 0, accepted: true },
  {
    label: "starts one byte too late",
    extraOffset: 1,
    extraSize: 0,
    accepted: false,
  },
  {
    label: "extends one byte too far",
    extraOffset: 0,
    extraSize: 1,
    accepted: false,
  },
])(
  "binds the selected slice extent when it $label",
  async ({ extraOffset, extraSize, accepted }) => {
    const value = {
      ...selected,
      slice: {
        ...selected.slice,
        file_offset:
          selected.artifact.bytes - selected.slice.size + extraOffset,
        size: selected.slice.size + extraSize,
      },
    };
    const result = await inspectArm(value);
    expect(result.ok).toBe(accepted);
    if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
  },
);
