import { expect, it } from "vitest";
import { createEvidence, type EvidenceSubjectTarget } from "../evidence.js";
import {
  admitFormatSymbolObservation,
  extractFormatSymbolFacts,
} from "./formatSymbolEvidence.js";
import type { InspectMacho } from "./nativeInspection.js";
import type { MachoFunctionStarts } from "./machoFunctionStarts.js";
import type { BinaryLayout } from "./binaryLayout.js";
import { parseNativeExports } from "./nativeExportParser.js";
import {
  elfExportImage,
  peExportImage,
} from "../../../tests/fixtures/binaryDiagnostics/nativeExports.js";

const noopCheckpoint = async () => {};

const provider = {
  id: "format-test",
  name: "Format Symbol Test Provider",
  version: "1",
};

const machoTarget = (
  sha256: string,
  overrides: Partial<EvidenceSubjectTarget> = {},
): EvidenceSubjectTarget => ({
  path: "/tmp/sample.macho",
  sha256,
  format: "mach-o",
  architecture: "arm64",
  ...overrides,
});

const elfTarget = (
  sha256: string,
  overrides: Partial<EvidenceSubjectTarget> = {},
): EvidenceSubjectTarget => ({
  path: "/tmp/sample.elf",
  sha256,
  format: "elf",
  architecture: "x86_64",
  ...overrides,
});

const inventoryFor = (
  target: EvidenceSubjectTarget,
  rows: readonly { address: string; value: string }[],
) =>
  createEvidence(target, provider, {
    operation: "list_procedures",
    parameters: {},
    result: rows,
  });

const makeInspectMachoReport = (
  overrides: Partial<InspectMacho> = {},
): InspectMacho => ({
  format: "mach-o",
  selected_architecture: { name: "arm64", container_file_offset: 0 },
  endian: "little",
  word_size: 64,
  file_type: "MH_EXECUTE",
  flags: ["MH_PIE"],
  uuid: null,
  entrypoints: { items: [], total: 0, exhaustive: true, limitations: [] },
  architectures: { items: [], total: 0, exhaustive: true, limitations: [] },
  build_metadata: { items: [], total: 0, exhaustive: true, limitations: [] },
  load_commands: { items: [], total: 0, exhaustive: true, limitations: [] },
  dependencies: { items: [], total: 0, exhaustive: true, limitations: [] },
  imports: { items: [], total: 0, exhaustive: false, limitations: [] },
  exports: {
    items: [
      {
        name: "_adjust",
        runtime_name: "adjust",
        address: "0x100000410",
        weak: null,
        reexport: false,
        source: null,
      },
      {
        name: "_global_count",
        runtime_name: "global_count",
        address: "0x100008000",
        weak: null,
        reexport: false,
        source: null,
      },
      {
        name: "_message",
        runtime_name: "message",
        address: "0x100000f00",
        weak: null,
        reexport: false,
        source: null,
      },
      {
        name: "__mh_execute_header",
        runtime_name: "_mh_execute_header",
        address: "0x100000000",
        weak: null,
        reexport: false,
        source: null,
      },
      {
        name: "_stub_helper",
        runtime_name: "stub_helper",
        address: "0x100000600",
        weak: null,
        reexport: false,
        source: null,
      },
      {
        name: "_reexported",
        runtime_name: "reexported",
        address: null,
        weak: null,
        reexport: true,
        source: "/usr/lib/libSystem.B.dylib",
      },
    ],
    total: null,
    exhaustive: false,
    limitations: [],
  },
  segments: {
    items: [
      {
        name: "__TEXT",
        vm_address: "0x100000000",
        vm_size: 0x4000,
        file_offset: 0,
        file_size: 0x4000,
        maximum_permissions: {
          read: true,
          write: false,
          execute: true,
          raw: "5",
        },
        initial_permissions: {
          read: true,
          write: false,
          execute: true,
          raw: "5",
        },
        sections: {
          items: [
            {
              segment: "__TEXT",
              name: "__text",
              address: "0x100000400",
              size: 0x200,
              file_offset: 0x400,
              alignment: 4,
              flags: ["0x80000400"],
            },
            {
              segment: "__TEXT",
              name: "__stubs",
              address: "0x100000600",
              size: 0x40,
              file_offset: 0x600,
              alignment: 4,
              flags: ["0x80000408"],
            },
            {
              segment: "__TEXT",
              name: "__cstring",
              address: "0x100000f00",
              size: 0x80,
              file_offset: 0xf00,
              alignment: 1,
              flags: ["0x2"],
            },
          ],
          total: 3,
          exhaustive: true,
          limitations: [],
        },
      },
      {
        name: "__DATA",
        vm_address: "0x100008000",
        vm_size: 0x4000,
        file_offset: 0x4000,
        file_size: 0x4000,
        maximum_permissions: {
          read: true,
          write: true,
          execute: false,
          raw: "3",
        },
        initial_permissions: {
          read: true,
          write: true,
          execute: false,
          raw: "3",
        },
        sections: {
          items: [
            {
              segment: "__DATA",
              name: "__data",
              address: "0x100008000",
              size: 0x100,
              file_offset: 0x4000,
              alignment: 4,
              flags: ["0x0"],
            },
          ],
          total: 1,
          exhaustive: true,
          limitations: [],
        },
      },
    ],
    total: 2,
    exhaustive: true,
    limitations: [],
  },
  encryption: { items: [], total: 0, exhaustive: true, limitations: [] },
  provenance: [],
  limitations: [],
  ...overrides,
});

const makeMachoFunctionStartsReport = (
  sha256: string,
  overrides: Partial<MachoFunctionStarts> = {},
): MachoFunctionStarts => ({
  artifact: { path: "/tmp/sample.macho", sha256, bytes: 0x8000 },
  format: "macho",
  architecture: "arm64",
  bits: 64,
  byte_order: "little",
  function_starts: {
    status: "present",
    dataoff: 0x5000,
    datasize: 16,
    file_offset: 0x5000,
    in_linkedit: true,
  },
  data_in_code: {
    status: "absent",
    dataoff: null,
    datasize: null,
    file_offset: null,
    in_linkedit: null,
  },
  coverage: {
    status: "complete",
    total_starts: 1,
    total_data_in_code: 0,
    duplicate_commands: 0,
    mis_sized_commands: 0,
    outside_linkedit: 0,
    truncated_commands: 0,
    uleb_truncated: 0,
    uleb_overflow: 0,
    non_monotonic: 0,
    out_of_text: 0,
    missing_text_anchor: 0,
    text_not_at_header: 0,
    unterminated_starts: 0,
    trailing_nonzero: 0,
    data_trailing_bytes: 0,
    section_crossings: 0,
    unsorted_data: 0,
    unmapped_data: 0,
    zero_length_data: 0,
  },
  page: {
    kind: "all",
    offset: 0,
    limit: 64,
    returned_starts: 1,
    total_starts: 1,
    next_starts_offset: null,
    returned_data: 0,
    total_data: 0,
    next_data_offset: null,
  },
  starts: [
    {
      index: 0,
      vmaddr: "0x100000410",
      section: "__text",
      issues: [],
    },
  ],
  data_in_code_entries: [],
  limitations: [],
  ...overrides,
});

const makeElfLayoutReport = (
  sha256: string,
  symbols: BinaryLayout["symbols"],
): BinaryLayout => ({
  artifact: { path: "/tmp/sample.elf", sha256, bytes: 0x4000 },
  format: "elf",
  architecture: { machine: "EM_X86_64", bits: 64, byte_order: "little" },
  image_type: "ET_EXEC",
  entry_point: {
    reported_value: "0x401000",
    meaning: "linked-virtual-address",
    execution_status: "unknown",
  },
  runtime_load_base: null,
  sections: [
    {
      index: 0,
      name: {
        display: "",
        bytes_base64: null,
        location: null,
        unknown_reason: null,
      },
      name_offset: "0x0",
      type: "SHT_NULL",
      header_location: { offset: "0x40", bytes: "0x40" },
      address: "0x0",
      offset: "0x0",
      size: "0x0",
      alignment: "0x0",
      flags: "0x0",
      link: 0,
      info: 0,
      entry_size: "0x0",
      file_backing: "none",
    },
    {
      index: 1,
      name: {
        display: ".text",
        bytes_base64: null,
        location: null,
        unknown_reason: null,
      },
      name_offset: "0x1",
      type: "SHT_PROGBITS",
      header_location: { offset: "0x80", bytes: "0x40" },
      address: "0x401000",
      offset: "0x1000",
      size: "0x200",
      alignment: "0x10",
      flags: "0x6",
      link: 0,
      info: 0,
      entry_size: "0x0",
      file_backing: "file",
    },
    {
      index: 2,
      name: {
        display: ".data",
        bytes_base64: null,
        location: null,
        unknown_reason: null,
      },
      name_offset: "0x7",
      type: "SHT_PROGBITS",
      header_location: { offset: "0xc0", bytes: "0x40" },
      address: "0x404000",
      offset: "0x2000",
      size: "0x100",
      alignment: "0x8",
      flags: "0x3",
      link: 0,
      info: 0,
      entry_size: "0x0",
      file_backing: "file",
    },
    {
      index: 3,
      name: {
        display: ".symtab",
        bytes_base64: null,
        location: null,
        unknown_reason: null,
      },
      name_offset: "0xd",
      type: "SHT_SYMTAB",
      header_location: { offset: "0x100", bytes: "0x40" },
      address: "0x0",
      offset: "0x2200",
      size: "0x90",
      alignment: "0x8",
      flags: "0x0",
      link: 4,
      info: 1,
      entry_size: "0x18",
      file_backing: "file",
    },
    {
      index: 4,
      name: {
        display: ".strtab",
        bytes_base64: null,
        location: null,
        unknown_reason: null,
      },
      name_offset: "0x15",
      type: "SHT_STRTAB",
      header_location: { offset: "0x140", bytes: "0x40" },
      address: "0x0",
      offset: "0x2300",
      size: "0x80",
      alignment: "0x1",
      flags: "0x0",
      link: 0,
      info: 0,
      entry_size: "0x0",
      file_backing: "file",
    },
  ],
  segments: [],
  symbols,
  relocations: [],
  packed_relative_relocations: [],
  relocation_inventory_completeness: "unknown",
  linkage: {
    needed_libraries: [],
    interpreters: [],
    got: [],
    plt: [],
    convenience_maps_completeness: "unknown",
    runtime_library_paths: null,
  },
  mitigations: {
    evidence_kind: "inferred",
    position_independent: false,
    nx_indicator: true,
    executable_stack_indicator: false,
    stack_canary_indicator: false,
    relro: null,
  },
  diagnostics: { stdout: "", stderr: "", truncated: false },
  limitations: [],
});

it("corroborates pure-instruction Mach-O exports and rejects data, cstring, header, stub and reexport entries", async () => {
  const sha = "a".repeat(64);
  const target = machoTarget(sha);
  const inventory = inventoryFor(target, [
    { address: "0x100000410", value: "_adjust" },
    { address: "0x100008000", value: "_global_count" },
    { address: "0x100000f00", value: "_message" },
    { address: "0x100000000", value: "__mh_execute_header" },
    { address: "0x100000600", value: "_stub_helper" },
  ]);
  const macho = createEvidence(target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: makeInspectMachoReport(),
  });
  const admitted = admitFormatSymbolObservation(macho, inventory);
  expect(admitted.ok).toBe(true);
  if (!admitted.ok) throw new Error("expected admission");

  const facts = await extractFormatSymbolFacts(
    [admitted.value],
    [
      { address: "0x100000410", value: "_adjust" },
      { address: "0x100008000", value: "_global_count" },
      { address: "0x100000f00", value: "_message" },
      { address: "0x100000000", value: "__mh_execute_header" },
      { address: "0x100000600", value: "_stub_helper" },
    ],
    noopCheckpoint,
  );
  expect(facts.lookup("0x100000410", "_adjust")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id],
  });
  for (const [address, name] of [
    ["0x100008000", "_global_count"],
    ["0x100000f00", "_message"],
    ["0x100000000", "__mh_execute_header"],
    ["0x100000600", "_stub_helper"],
  ] as const) {
    expect(facts.lookup(address, name)).toEqual({
      status: "non-function",
      links: [macho.evidence_id],
    });
  }
});

it("refines Mach-O exports with LC_FUNCTION_STARTS and LC_DATA_IN_CODE when supplied", async () => {
  const sha = "b".repeat(64);
  const target = machoTarget(sha);
  const inventory = inventoryFor(target, [
    { address: "0x100000410", value: "_adjust" },
    { address: "0x100000430", value: "_mid_label" },
    { address: "0x100000450", value: "_jump_table" },
  ]);
  const macho = createEvidence(target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: makeInspectMachoReport({
      exports: {
        items: [
          {
            name: "_adjust",
            runtime_name: "adjust",
            address: "0x100000410",
            weak: null,
            reexport: false,
            source: null,
          },
          {
            name: "_mid_label",
            runtime_name: "mid_label",
            address: "0x100000430",
            weak: null,
            reexport: false,
            source: null,
          },
          {
            name: "_jump_table",
            runtime_name: "jump_table",
            address: "0x100000450",
            weak: null,
            reexport: false,
            source: null,
          },
        ],
        total: null,
        exhaustive: false,
        limitations: [],
      },
    }),
  });
  const starts = createEvidence(target, provider, {
    operation: "inspect_macho_function_starts",
    parameters: { path: target.path },
    result: makeMachoFunctionStartsReport(sha, {
      data_in_code: {
        status: "present",
        dataoff: 0x5100,
        datasize: 8,
        file_offset: 0x5100,
        in_linkedit: true,
      },
      coverage: {
        ...makeMachoFunctionStartsReport(sha).coverage,
        total_starts: 2,
        total_data_in_code: 1,
      },
      page: {
        ...makeMachoFunctionStartsReport(sha).page,
        returned_starts: 2,
        total_starts: 2,
        returned_data: 1,
        total_data: 1,
      },
      starts: [
        { index: 0, vmaddr: "0x100000410", section: "__text", issues: [] },
        { index: 1, vmaddr: "0x100000450", section: "__text", issues: [] },
      ],
      data_in_code_entries: [
        {
          index: 0,
          offset: 0x450,
          vmaddr: "0x100000450",
          length: 16,
          kind: "DICE_KIND_DATA",
          section: "__text",
          owner: { index: 0, vmaddr: "0x100000410" },
          issues: [],
        },
      ],
    }),
  });
  const admittedMacho = admitFormatSymbolObservation(macho, inventory);
  const admittedStarts = admitFormatSymbolObservation(starts, inventory);
  expect(admittedMacho.ok && admittedStarts.ok).toBe(true);
  if (!admittedMacho.ok || !admittedStarts.ok)
    throw new Error("expected admission");

  const facts = await extractFormatSymbolFacts(
    [admittedMacho.value, admittedStarts.value],
    [
      { address: "0x100000410", value: "_adjust" },
      { address: "0x100000430", value: "_mid_label" },
      { address: "0x100000450", value: "_jump_table" },
    ],
    noopCheckpoint,
  );
  expect(facts.lookup("0x100000410", "_adjust")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id, starts.evidence_id].sort(),
  });
  // Not in LC_FUNCTION_STARTS
  expect(facts.lookup("0x100000430", "_mid_label")?.status).toBe(
    "non-function",
  );
  // Inside LC_DATA_IN_CODE
  expect(facts.lookup("0x100000450", "_jump_table")?.status).toBe(
    "non-function",
  );
});

it("enforces exact universal Mach-O slice identity for inspect_macho and inspect_macho_function_starts", () => {
  const sha = "c".repeat(64);
  const arm64Slice = {
    kind: "universal-slice" as const,
    offset: 0x4000,
    size: 0x8000,
    cpu_type: 0x0100000c,
    cpu_subtype: 0,
  };
  const x64Slice = {
    kind: "universal-slice" as const,
    offset: 0xc000,
    size: 0x8000,
    cpu_type: 0x01000007,
    cpu_subtype: 3,
  };
  const arm64Target = machoTarget(sha, {
    format: "mach-o-universal",
    architecture: "arm64",
    selection: arm64Slice,
  });
  const x64Target = machoTarget(sha, {
    format: "mach-o-universal",
    architecture: "x86_64",
    selection: x64Slice,
  });
  const inventory = inventoryFor(arm64Target, []);

  const wrongSliceMacho = createEvidence(x64Target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: makeInspectMachoReport({
      format: "mach-o-universal",
      selected_architecture: { name: "x86_64", container_file_offset: 0xc000 },
    }),
  });
  expect(
    admitFormatSymbolObservation(wrongSliceMacho, inventory),
  ).toMatchObject({
    ok: false,
    error: { kind: "input" },
  });

  const matchingStarts = createEvidence(
    {
      path: arm64Target.path,
      sha256: sha,
      format: "mach-o-universal",
      architecture: "arm64",
    },
    provider,
    {
      operation: "inspect_macho_function_starts",
      parameters: { path: arm64Target.path, architecture: "arm64" },
      result: makeMachoFunctionStartsReport(sha, {
        selected_slice: {
          kind: "macho-selected-image-v1",
          container: "fat",
          offset: 0x4000,
          byte_length: 0x8000,
          cpu_type: 0x0100000c,
          cpu_subtype: 0,
          container_table_sha256: "d".repeat(64),
        },
      }),
    },
  );
  expect(admitFormatSymbolObservation(matchingStarts, inventory).ok).toBe(true);

  const wrongOffsetStarts = createEvidence(
    {
      path: arm64Target.path,
      sha256: sha,
      format: "mach-o-universal",
      architecture: "arm64",
    },
    provider,
    {
      operation: "inspect_macho_function_starts",
      parameters: { path: arm64Target.path, architecture: "arm64" },
      result: makeMachoFunctionStartsReport(sha, {
        selected_slice: {
          kind: "macho-selected-image-v1",
          container: "fat",
          offset: 0x9000,
          byte_length: 0x8000,
          cpu_type: 0x0100000c,
          cpu_subtype: 0,
          container_table_sha256: "d".repeat(64),
        },
      }),
    },
  );
  expect(
    admitFormatSymbolObservation(wrongOffsetStarts, inventory),
  ).toMatchObject({
    ok: false,
    error: { kind: "input" },
  });
});

it("admits ELF inspect_native_exports and inspect_binary_layout while refusing PE exports and mismatched ELF architectures", async () => {
  const sha = "e".repeat(64);
  const target = elfTarget(sha);
  const inventory = inventoryFor(target, [
    { address: "0x401010", value: "adjust" },
    { address: "0x404000", value: "global_count" },
  ]);

  const elfReport = parseNativeExports(
    elfExportImage({
      symbols: [
        { name: "adjust", type: 2, value: 0x401010n, size: 16n },
        { name: "global_count", type: 1, value: 0x404000n, size: 4n },
        { name: "resolver_ifunc", type: 10, value: 0x401050n, size: 8n },
        { name: "unused_export", type: 2, value: 0x401090n, size: 8n },
      ],
    }),
    { path: target.path, sha256: sha, bytes: 4096 },
  );
  const elfExportsEvidence = createEvidence(
    { path: target.path, format: "elf", sha256: sha },
    provider,
    {
      operation: "inspect_native_exports",
      parameters: { path: target.path },
      result: elfReport,
    },
  );
  const admittedExports = admitFormatSymbolObservation(
    elfExportsEvidence,
    inventory,
  );
  expect(admittedExports.ok).toBe(true);
  if (!admittedExports.ok) throw new Error("expected ELF exports admission");

  const facts = await extractFormatSymbolFacts(
    [admittedExports.value],
    [
      { address: "0x401010", value: "adjust" },
      { address: "0x404000", value: "global_count" },
      { address: "0x401050", value: "resolver_ifunc" },
    ],
    noopCheckpoint,
  );
  expect(facts.lookup("0x401010", "adjust")?.status).toBe("corroborated");
  expect(facts.lookup("0x404000", "global_count")?.status).toBe("non-function");
  expect(facts.lookup("0x401050", "resolver_ifunc")?.status).toBe(
    "non-function",
  );
  // Exports absent from the supplied inventory are not retained.
  expect(facts.lookup("0x401090", "unused_export")).toBeUndefined();

  // Mismatched ELF architecture (arm64 inventory vs amd64 inspect_native_exports)
  const arm64Inventory = inventoryFor(
    elfTarget(sha, { architecture: "arm64" }),
    [],
  );
  expect(
    admitFormatSymbolObservation(elfExportsEvidence, arm64Inventory),
  ).toMatchObject({
    ok: false,
    error: { kind: "input" },
  });

  // PE inspect_native_exports is refused because PE export directories lack function-vs-data types
  const peReport = parseNativeExports(
    peExportImage({
      functions: [{ rva: 0x1010 }],
      names: [{ name: "adjust", index: 0 }],
    }),
    { path: "/tmp/sample.dll", sha256: sha, bytes: 2048 },
  );
  const peTarget: EvidenceSubjectTarget = {
    path: "/tmp/sample.dll",
    sha256: sha,
    format: "pe",
    architecture: "x86_64",
  };
  const peExportsEvidence = createEvidence(
    { path: peTarget.path, format: "pe", sha256: sha },
    provider,
    {
      operation: "inspect_native_exports",
      parameters: { path: peTarget.path },
      result: peReport,
    },
  );
  expect(
    admitFormatSymbolObservation(peExportsEvidence, inventoryFor(peTarget, [])),
  ).toMatchObject({ ok: false, error: { kind: "input" } });

  // ELF inspect_binary_layout corroborates .symtab STT_FUNC in .text and excludes STT_OBJECT and non-exec sections
  const layoutEvidence = createEvidence(target, provider, {
    operation: "inspect_binary_layout",
    parameters: { path: target.path },
    result: makeElfLayoutReport(sha, [
      {
        table_index: 3,
        entry_index: 1,
        name: {
          display: "local_helper",
          bytes_base64: null,
          location: null,
          unknown_reason: null,
        },
        name_offset: "0x1",
        location: { offset: "0x2218", bytes: "0x18" },
        value: "0x401020",
        value_meaning: "linked-virtual-address",
        size: "0x10",
        binding: "STB_LOCAL",
        type: "STT_FUNC",
        visibility: "STV_DEFAULT",
        section_index: 1,
      },
      {
        table_index: 3,
        entry_index: 2,
        name: {
          display: "global_count",
          bytes_base64: null,
          location: null,
          unknown_reason: null,
        },
        name_offset: "0xe",
        location: { offset: "0x2230", bytes: "0x18" },
        value: "0x404000",
        value_meaning: "linked-virtual-address",
        size: "0x4",
        binding: "STB_GLOBAL",
        type: "STT_OBJECT",
        visibility: "STV_DEFAULT",
        section_index: 2,
      },
      {
        table_index: 3,
        entry_index: 3,
        name: {
          display: "data_typed_func",
          bytes_base64: null,
          location: null,
          unknown_reason: null,
        },
        name_offset: "0x1b",
        location: { offset: "0x2248", bytes: "0x18" },
        value: "0x404010",
        value_meaning: "linked-virtual-address",
        size: "0x4",
        binding: "STB_GLOBAL",
        type: "STT_FUNC",
        visibility: "STV_DEFAULT",
        section_index: 2,
      },
    ]),
  });
  const admittedLayout = admitFormatSymbolObservation(
    layoutEvidence,
    inventory,
  );
  expect(admittedLayout.ok).toBe(true);
  if (!admittedLayout.ok) throw new Error("expected layout admission");
  const layoutFacts = await extractFormatSymbolFacts(
    [admittedLayout.value],
    [
      { address: "0x401020", value: "local_helper" },
      { address: "0x404000", value: "global_count" },
      { address: "0x404010", value: "data_typed_func" },
    ],
    noopCheckpoint,
  );
  expect(layoutFacts.lookup("0x401020", "local_helper")?.status).toBe(
    "corroborated",
  );
  expect(layoutFacts.lookup("0x404000", "global_count")?.status).toBe(
    "non-function",
  );
  expect(layoutFacts.lookup("0x404010", "data_typed_func")?.status).toBe(
    "non-function",
  );
});

it("reports internal contradictions in format payloads as integrity failures", () => {
  const sha = "f".repeat(64);
  const target = machoTarget(sha);
  const inventory = inventoryFor(target, []);
  const mismatchedArch = createEvidence(target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: makeInspectMachoReport({
      selected_architecture: { name: "x86_64", container_file_offset: 0 },
    }),
  });
  expect(admitFormatSymbolObservation(mismatchedArch, inventory)).toMatchObject(
    {
      ok: false,
      error: { kind: "integrity" },
    },
  );
});

it("combines multi-page inspect_macho_function_starts and never refutes from partial or truncated pages", async () => {
  const sha = "1".repeat(64);
  const target = machoTarget(sha);
  const rows = [
    { address: "0x100000410", value: "_first" },
    { address: "0x100000420", value: "_second" },
    { address: "0x100000430", value: "_mid_label" },
  ];
  const inventory = inventoryFor(target, rows);
  const macho = createEvidence(target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: makeInspectMachoReport({
      exports: {
        items: rows.map(({ address, value }) => ({
          name: value,
          runtime_name: value.slice(1),
          address,
          weak: null,
          reexport: false,
          source: null,
        })),
        total: null,
        exhaustive: false,
        limitations: [],
      },
    }),
  });
  const baseStarts = makeMachoFunctionStartsReport(sha);
  const page0 = createEvidence(target, provider, {
    operation: "inspect_macho_function_starts",
    parameters: { path: target.path, offset: 0, limit: 1 },
    result: {
      ...baseStarts,
      coverage: { ...baseStarts.coverage, total_starts: 2 },
      page: {
        ...baseStarts.page,
        offset: 0,
        limit: 1,
        returned_starts: 1,
        total_starts: 2,
        next_starts_offset: 1,
      },
      starts: [
        { index: 0, vmaddr: "0x100000410", section: "__text", issues: [] },
      ],
    },
  });
  const page1 = createEvidence(target, provider, {
    operation: "inspect_macho_function_starts",
    parameters: { path: target.path, offset: 1, limit: 1 },
    result: {
      ...baseStarts,
      coverage: { ...baseStarts.coverage, total_starts: 2 },
      page: {
        ...baseStarts.page,
        offset: 1,
        limit: 1,
        returned_starts: 1,
        total_starts: 2,
        next_starts_offset: null,
      },
      starts: [
        { index: 1, vmaddr: "0x100000420", section: "__text", issues: [] },
      ],
    },
  });
  const truncated = createEvidence(target, provider, {
    operation: "inspect_macho_function_starts",
    parameters: { path: target.path, offset: 0, limit: 64 },
    result: {
      ...baseStarts,
      coverage: {
        ...baseStarts.coverage,
        status: "partial",
        total_starts: 1,
        uleb_truncated: 1,
      },
      page: {
        ...baseStarts.page,
        returned_starts: 1,
        total_starts: 1,
        next_starts_offset: null,
      },
      starts: [
        { index: 0, vmaddr: "0x100000410", section: "__text", issues: [] },
      ],
    },
  });

  const admit = (record: typeof macho) => {
    const res = admitFormatSymbolObservation(record, inventory);
    if (!res.ok) throw new Error("expected admission");
    return res.value;
  };

  // Single partial page (page 0 of 2): _first links page0, _second is NOT refuted.
  const partialFacts = await extractFormatSymbolFacts(
    [admit(macho), admit(page0)],
    rows,
    noopCheckpoint,
  );
  expect(partialFacts.lookup("0x100000410", "_first")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id, page0.evidence_id].sort(),
  });
  expect(partialFacts.lookup("0x100000420", "_second")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id],
  });

  // Combined complete pages (page 0 + page 1): both functions corroborate without
  // refuting each other, and absent _mid_label is refuted as non-function.
  const combinedFacts = await extractFormatSymbolFacts(
    [admit(macho), admit(page0), admit(page1)],
    rows,
    noopCheckpoint,
  );
  expect(combinedFacts.lookup("0x100000410", "_first")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id, page0.evidence_id].sort(),
  });
  expect(combinedFacts.lookup("0x100000420", "_second")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id, page1.evidence_id].sort(),
  });
  expect(combinedFacts.lookup("0x100000430", "_mid_label")).toEqual({
    status: "non-function",
    links: [macho.evidence_id, page0.evidence_id, page1.evidence_id].sort(),
  });

  // Truncated decode (coverage.status: "partial"): never refutes missing addresses.
  const truncatedFacts = await extractFormatSymbolFacts(
    [admit(macho), admit(truncated)],
    rows,
    noopCheckpoint,
  );
  expect(truncatedFacts.lookup("0x100000420", "_second")).toEqual({
    status: "corroborated",
    links: [macho.evidence_id],
  });
});

it("leaves Mach-O applicability unknown when segment layout is non-exhaustive", async () => {
  const sha = "2".repeat(64);
  const target = machoTarget(sha);
  const rows = [{ address: "0x100000410", value: "_adjust" }];
  const inventory = inventoryFor(target, rows);
  const base = makeInspectMachoReport();
  const nonExhaustive = createEvidence(target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: {
      ...base,
      segments: {
        ...base.segments,
        exhaustive: false,
        limitations: ["Unrelated section name is not valid UTF-8."],
      },
    },
  });
  const admitted = admitFormatSymbolObservation(nonExhaustive, inventory);
  expect(admitted.ok).toBe(true);
  if (!admitted.ok) throw new Error("expected admission");
  const facts = await extractFormatSymbolFacts(
    [admitted.value],
    rows,
    noopCheckpoint,
  );
  expect(facts.lookup("0x100000410", "_adjust")).toBeUndefined();
});

it("charges retained link growth against checkpoint before allocation and ignores unused exports", async () => {
  const sha = "3".repeat(64);
  const target = machoTarget(sha);
  const rows = [{ address: "0x100000410", value: "_adjust" }];
  const inventory = inventoryFor(target, rows);
  const macho = createEvidence(target, provider, {
    operation: "inspect_macho",
    parameters: {},
    result: makeInspectMachoReport({
      exports: {
        items: [
          {
            name: "_adjust",
            runtime_name: "adjust",
            address: "0x100000410",
            weak: null,
            reexport: false,
            source: null,
          },
          ...Array.from({ length: 100 }, (_, i) => ({
            name: `_unused_${i}`,
            runtime_name: `unused_${i}`,
            address: `0x${(0x100000420 + i * 4).toString(16)}`,
            weak: null,
            reexport: false,
            source: null,
          })),
        ],
        total: null,
        exhaustive: false,
        limitations: [],
      },
    }),
  });
  const baseStarts = makeMachoFunctionStartsReport(sha);
  const startsPages = Array.from({ length: 20 }, (_, i) =>
    createEvidence(target, provider, {
      operation: "inspect_macho_function_starts",
      parameters: { path: target.path, offset: i, limit: 1 },
      result: {
        ...baseStarts,
        coverage: { ...baseStarts.coverage, total_starts: 20 },
        page: {
          ...baseStarts.page,
          offset: i,
          limit: 1,
          returned_starts: 1,
          total_starts: 20,
          next_starts_offset: i + 1 < 20 ? i + 1 : null,
        },
        starts: [
          {
            index: i,
            vmaddr: `0x${(0x100000420 + i * 4).toString(16)}`,
            section: "__text",
            issues: [],
          },
        ],
      },
    }),
  );
  const admitted = [macho, ...startsPages].map((record) => {
    const res = admitFormatSymbolObservation(record, inventory);
    if (!res.ok) throw new Error("expected admission");
    return res.value;
  });
  let charged = 0;
  const facts = await extractFormatSymbolFacts(
    admitted,
    rows,
    async (bytes = 0) => {
      charged += bytes;
    },
  );
  // _adjust is refuted by the complete 20-page starts table and links all 20 pages;
  // unused exports are not retained at all.
  expect(facts.lookup("0x100000410", "_adjust")?.status).toBe("non-function");
  expect(facts.lookup("0x100000420", "_unused_0")).toBeUndefined();
  expect(charged).toBeGreaterThan(20 * 128);
});

it("retains and charges sibling conflict and outside-duplicate source links on ambiguous-duplicate entries", async () => {
  const sha = "4".repeat(64);
  const target = elfTarget(sha);
  const rows = [
    { address: "0x401010", value: "dup" },
    { address: "0x401020", value: "dup" },
    { address: "0x401030", value: "outside_dup" },
  ];
  const inventory = inventoryFor(target, rows);
  const makeExports = (
    symbols: Parameters<typeof elfExportImage>[0]["symbols"],
    version: string,
  ) =>
    createEvidence(
      { path: target.path, format: "elf", sha256: sha },
      { ...provider, version },
      {
        operation: "inspect_native_exports",
        parameters: { path: target.path },
        result: parseNativeExports(elfExportImage({ symbols }), {
          path: target.path,
          sha256: sha,
          bytes: 4096,
        }),
      },
    );

  const primaryObs = makeExports(
    [
      { name: "dup", type: 2, value: 0x401010n, size: 8n },
      { name: "dup", type: 2, value: 0x401020n, size: 8n },
      { name: "outside_dup", type: 2, value: 0x401030n, size: 8n },
    ],
    "1",
  );
  const siblingConflictObs = makeExports(
    [{ name: "dup", type: 1, value: 0x401020n, size: 4n }],
    "2",
  );
  const outsideDuplicateObs = makeExports(
    [{ name: "outside_dup", type: 2, value: 0x401090n, size: 8n }],
    "3",
  );
  const providerGeneratedObsId = `ev_${"9".repeat(64)}`;

  const admitted = [primaryObs, siblingConflictObs, outsideDuplicateObs].map(
    (record) => {
      const res = admitFormatSymbolObservation(record, inventory);
      if (!res.ok) throw new Error("expected admission");
      return res.value;
    },
  );
  let charged = 0;
  const facts = await extractFormatSymbolFacts(
    admitted,
    rows,
    async (bytes = 0) => {
      charged += bytes;
    },
    (address, name) =>
      address === "0x401020" && name === "dup"
        ? new Set([providerGeneratedObsId])
        : undefined,
  );
  expect(facts.lookup("0x401010", "dup")).toEqual({
    status: "ambiguous-duplicate",
    links: [
      primaryObs.evidence_id,
      siblingConflictObs.evidence_id,
      providerGeneratedObsId,
    ].sort(),
  });
  expect(facts.lookup("0x401030", "outside_dup")).toEqual({
    status: "ambiguous-duplicate",
    links: [primaryObs.evidence_id, outsideDuplicateObs.evidence_id].sort(),
  });
  expect(charged).toBeGreaterThan(256 * 3);
});

it("precomputes sibling conflict summaries once per duplicate name instead of rescanning per row", async () => {
  const sha = "5".repeat(64);
  const target = elfTarget(sha);
  const count = 64;
  const rows = [
    ...Array.from({ length: count }, (_, i) => ({
      address: `0x${(0x401000 + i * 0x10).toString(16)}`,
      value: "local_helper",
    })),
    { address: "0x402000", value: "single_gen_dup" },
    { address: "0x402010", value: "single_gen_dup" },
  ];
  const inventory = inventoryFor(target, rows);
  const primaryObs = createEvidence(
    { path: target.path, format: "elf", sha256: sha },
    { ...provider, version: "1" },
    {
      operation: "inspect_native_exports",
      parameters: { path: target.path },
      result: parseNativeExports(
        elfExportImage({
          symbols: [
            ...Array.from({ length: count }, (_, i) => ({
              name: "local_helper",
              type: 2,
              value: BigInt(0x401000 + i * 0x10),
              size: 8n,
            })),
            { name: "single_gen_dup", type: 2, value: 0x402000n, size: 8n },
            { name: "single_gen_dup", type: 2, value: 0x402010n, size: 8n },
          ],
        }),
        { path: target.path, sha256: sha, bytes: 4096 },
      ),
    },
  );
  const outsideObs = createEvidence(
    { path: target.path, format: "elf", sha256: sha },
    { ...provider, version: "2" },
    {
      operation: "inspect_native_exports",
      parameters: { path: target.path },
      result: parseNativeExports(
        elfExportImage({
          symbols: [
            { name: "local_helper", type: 2, value: 0x409000n, size: 8n },
          ],
        }),
        { path: target.path, sha256: sha, bytes: 4096 },
      ),
    },
  );
  const admitted = [primaryObs, outsideObs].map((record) => {
    const res = admitFormatSymbolObservation(record, inventory);
    if (!res.ok) throw new Error("expected admission");
    return res.value;
  });

  const providerGenId = `ev_${"a".repeat(64)}`;
  let providerLookupCalls = 0;
  const facts = await extractFormatSymbolFacts(
    admitted,
    rows,
    noopCheckpoint,
    (address, name) => {
      providerLookupCalls += 1;
      return address === "0x402010" && name === "single_gen_dup"
        ? new Set([providerGenId])
        : undefined;
    },
  );

  // Each duplicate inventory address is inspected once during precomputation
  // (64 + 2 = 66) rather than N * (N - 1) times inside the per-row loop.
  expect(providerLookupCalls).toBe(count + 2);
  expect(facts.lookup("0x401000", "local_helper")).toEqual({
    status: "ambiguous-duplicate",
    links: [primaryObs.evidence_id, outsideObs.evidence_id].sort(),
  });
  expect(facts.lookup("0x402000", "single_gen_dup")).toEqual({
    status: "ambiguous-duplicate",
    links: [primaryObs.evidence_id, providerGenId].sort(),
  });
  // The sole provider-generated address does not treat itself as a conflicting sibling.
  expect(facts.lookup("0x402010", "single_gen_dup")).toEqual({
    status: "corroborated",
    links: [primaryObs.evidence_id],
  });
});
