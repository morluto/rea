import { describe, expect, it } from "vitest";
import {
  androidJniReportSchema,
  expectedJniNames,
  projectAndroidJniBindings,
  type AndroidJniLibraryObservation,
  type AndroidJniSelection,
} from "./androidJniBindings.js";
import type { AndroidNativeDeclarations } from "./androidNativeDeclarations.js";
import type { AndroidJniLibraryFacts } from "./androidJniLibraryFacts.js";

type AndroidNativeDeclaration = AndroidNativeDeclarations["methods"][number];

const declaration = (
  changes: Partial<AndroidNativeDeclaration> = {},
): AndroidNativeDeclaration => ({
  source_index: 0,
  class_name: "fixture.Native",
  method_name: "readNative",
  descriptor: "(I)I",
  dex_entry: "classes.dex",
  dex_entry_index: 0,
  class_index: 0,
  method_index: 1,
  ...changes,
});

const inventory = (methods = [declaration()]): AndroidNativeDeclarations => ({
  scope: "apk-root-dex-declarations",
  methods,
  coverage: {
    status: "complete",
    dex_entries: 1,
    examined_dex_entries: 1,
    examined_classes: methods.length,
    examined_methods: methods.length,
  },
  unknowns: [],
  jna_registrations: [],
  manifest_splits: {
    status: "observed",
    required_split_types: [],
    split_required: false,
  },
});

const exportRow = (
  source_index: number,
  name = "Java_fixture_Native_readNative",
  address = "0x1000",
) => ({
  source_index,
  name,
  address,
  file_offset: 512,
});
const table = (): AndroidJniLibraryFacts["tables"][number] => ({
  section_index: 12,
  section_name: ".data",
  table_address: "0x2000",
  entries: [
    {
      entry_index: 0,
      name: "readNative",
      descriptor: "(I)I",
      function_address: "0x1000",
      code_address: "0x1000",
      function_file_offset: 512,
      slots: [
        {
          role: "name",
          address: "0x2000",
          file_offset: 1536,
          value: "0x3000",
          relocation: { encoding: "rela", record_file_offset: 256, kind: 1027 },
        },
        {
          role: "signature",
          address: "0x2008",
          file_offset: 1544,
          value: "0x3010",
          relocation: { encoding: "rela", record_file_offset: 280, kind: 1027 },
        },
        {
          role: "function",
          address: "0x2010",
          file_offset: 1552,
          value: "0x1000",
          relocation: { encoding: "rela", record_file_offset: 304, kind: 1027 },
        },
      ],
    },
  ],
});
const facts = (
  changes: Partial<AndroidJniLibraryFacts> = {},
): AndroidJniLibraryFacts => ({
  architecture: "arm64",
  bits: 64,
  byte_order: "little",
  exports: [],
  jni_on_load: false,
  tables: [],
  coverage: {
    status: "complete",
    exports_status: "complete",
    tables_status: "complete",
    relocations_status: "complete",
    examined_sections: 1,
    examined_pointer_slots: 3,
  },
  unknowns: [],
  ...changes,
});
const library = (
  source_index: number,
  abi = "arm64-v8a",
  observed = facts(),
): AndroidJniLibraryObservation => ({
  library_id: `library-${source_index}`,
  source_index,
  source_key: `zip-entry-${source_index}`,
  path: `lib/${abi}/lib${source_index}.so`,
  source_path: `lib/${abi}/lib${source_index}.so`,
  abi,
  sha256: "b".repeat(64),
  size: 8192,
  declared_size: 8192,
  compressed_size: 4096,
  facts: observed,
  failure: null,
});
const project = (
  observed = [library(0)],
  declarations = inventory(),
  selection: AndroidJniSelection = {},
) => {
  const result = projectAndroidJniBindings({
    apk: { path: "/selected/app.apk", sha256: "a".repeat(64) },
    selection,
    inventory: declarations,
    libraries: observed,
    libraryInventory: {
      status: "complete",
      examined_entries: observed.length,
      selected_libraries: observed.length,
      unknowns: [],
    },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(androidJniReportSchema.safeParse(result.value).success).toBe(true);
  return result.value;
};

it("preserves APS2 group/member provenance through binding projection and JSON delivery", () => {
  const observed = table();
  const entry = observed.entries[0];
  if (entry === undefined) throw new Error("fixture");
  entry.slots.forEach((slot, index) => {
    if (slot.relocation !== null)
      slot.relocation = {
        ...slot.relocation,
        record_file_offset: 256,
        packing: { format: "aps2", group_entry_index: index },
      };
  });
  const report = androidJniReportSchema.parse(
    JSON.parse(
      JSON.stringify(
        project([library(0, "arm64-v8a", facts({ tables: [observed] }))]),
      ),
    ),
  );
  expect(report.bindings[0]?.status).toBe("matched");
  expect(
    report.candidates[0]?.table?.entry.slots.map((slot) => slot.relocation),
  ).toEqual(entry.slots.map((slot) => slot.relocation));
});

it.each([
  [
    "p.q.Native",
    "read",
    "(I)V",
    "Java_p_q_Native_read",
    "Java_p_q_Native_read__I",
  ],
  [
    "p.Native",
    "read_buffer",
    "([Ljava/lang/String;[I)J",
    "Java_p_Native_read_1buffer",
    "Java_p_Native_read_1buffer___3Ljava_lang_String_2_3I",
  ],
  [
    "fixture.Native_原",
    "read_原",
    "([B)J",
    "Java_fixture_Native_1_0539f_read_1_0539f",
    "Java_fixture_Native_1_0539f_read_1_0539f___3B",
  ],
  [
    "p.𐐀$Inner",
    "method",
    "()V",
    "Java_p__0d801_0dc00_00024Inner_method",
    "Java_p__0d801_0dc00_00024Inner_method__",
  ],
  [
    "p.Native",
    "f_é",
    "(Lp/原;)V",
    "Java_p_Native_f_1_000e9",
    "Java_p_Native_f_1_000e9__Lp__0539f_2",
  ],
])(
  "projects exact UTF-16 JNI names for %s.%s",
  (className, method, descriptor, short, long) => {
    expect(expectedJniNames(className, method, descriptor)).toEqual({
      ok: true,
      value: { short, long },
    });
  },
);

it.each(["0", "1", "2", "3"])(
  "reports source-digit %s escape failure at every JNI precursor boundary",
  (digit) => {
    for (const [className, method, descriptor] of [
      [`${digit}Native`, "read", "()V"],
      [`p.${digit}Native`, "read", "()V"],
      ["p.Native", `${digit}read`, "()V"],
      ["p.Native", "read", `(Lp/${digit}Argument;)V`],
    ])
      expect(expectedJniNames(className!, method!, descriptor!)).toEqual({
        ok: false,
        error: { kind: "escape-failure" },
      });
  },
);

it("does not confuse literal underscores with package separators or digits 4–9", () => {
  expect(expectedJniNames("p.Native_1", "_3read", "()V")).toMatchObject({
    ok: true,
    value: { short: "Java_p_Native_11__13read" },
  });
  expect(expectedJniNames("p.4Native", "4read", "()V")).toMatchObject({
    ok: true,
  });
});

it("uses the global native pair inventory before narrowing to a class", () => {
  const global = inventory([
    declaration(),
    declaration({
      source_index: 1,
      class_name: "fixture.Other",
      class_index: 1,
      method_index: 2,
    }),
  ]);
  const report = project(
    [library(0, "arm64-v8a", facts({ tables: [table()] }))],
    global,
    { class_name: "fixture.Native" },
  );
  expect(report.declarations).toHaveLength(2);
  expect(report.bindings).toHaveLength(1);
  expect(report.bindings[0]?.status).toBe("ambiguous");
  expect(report.candidates[0]).toMatchObject({
    class_attribution: "ambiguous-native-pair",
    declaration_ids: report.declarations.map((row) => row.declaration_id),
  });
});

it("keeps duplicate encoded method occurrences independently identifiable", () => {
  const duplicate = inventory([
    declaration(),
    declaration({ source_index: 1 }),
  ]);
  const report = project(
    [library(0, "arm64-v8a", facts({ tables: [table()] }))],
    duplicate,
  );
  expect(
    new Set(report.declarations.map((method) => method.declaration_id)).size,
  ).toBe(2);
  expect(report.candidates[0]?.declaration_ids).toEqual(
    report.declarations.map((method) => method.declaration_id),
  );
  expect(report.bindings.map((binding) => binding.status)).toEqual([
    "ambiguous",
    "ambiguous",
  ]);
});

it("keeps libraries within their ABI and preserves same-ABI alternatives", () => {
  const report = project([
    library(0, "arm64-v8a", facts({ exports: [exportRow(0)] })),
    library(1, "arm64-v8a", facts({ exports: [exportRow(0)] })),
    library(
      2,
      "x86_64",
      facts({ architecture: "amd64", exports: [exportRow(0)] }),
    ),
    library(3, "x86", facts({ architecture: "386", bits: 32 })),
  ]);
  expect(report.bindings.map(({ abi, status }) => ({ abi, status }))).toEqual([
    { abi: "arm64-v8a", status: "ambiguous" },
    { abi: "x86_64", status: "matched" },
    { abi: "x86", status: "unmatched" },
  ]);
  expect(report.bindings[0]?.candidate_ids).toHaveLength(2);
});

it("preserves physical export rows without inventing ambiguity at one target address", () => {
  const report = project([
    library(0, "arm64-v8a", facts({ exports: [exportRow(1), exportRow(2)] })),
  ]);
  expect(report.candidates).toHaveLength(2);
  expect(
    new Set(report.candidates.map((candidate) => candidate.candidate_id)).size,
  ).toBe(2);
  expect(report.bindings[0]).toMatchObject({
    status: "matched",
    candidate_ids: report.candidates.map((candidate) => candidate.candidate_id),
  });
});

it("retains the long export while respecting the VM's short-name-first lookup", () => {
  const report = project([
    library(
      0,
      "arm64-v8a",
      facts({
        exports: [
          exportRow(0),
          exportRow(1, "Java_fixture_Native_readNative__I", "0x1100"),
        ],
      }),
    ),
  ]);
  expect(report.candidates).toHaveLength(2);
  expect(report.candidates[1]?.declaration_ids).toEqual([]);
  expect(report.bindings[0]).toMatchObject({
    status: "matched",
    candidate_ids: [report.candidates[0]?.candidate_id],
  });
});

it("looks up the long name when no short export exists", () => {
  const report = project([
    library(
      0,
      "arm64-v8a",
      facts({ exports: [exportRow(0, "Java_fixture_Native_readNative__I")] }),
    ),
  ]);
  expect(report.bindings[0]?.status).toBe("matched");
});

it.each([{ method_names: [] }, { descriptors: [] }, { abis: [] }])(
  "honors an explicitly empty selection %j",
  (selection) => {
    const report = project(
      [library(0, "arm64-v8a", facts({ tables: [table()] }))],
      inventory(),
      selection,
    );
    expect(report.bindings).toEqual([]);
    expect(report.declarations).toHaveLength(1);
  },
);

it("keeps an explicit empty library selection without introducing ABI candidates", () => {
  const report = project([], inventory(), {
    library_paths: [],
    abis: ["arm64-v8a"],
  });
  expect(report.libraries).toEqual([]);
  expect(report.candidates).toEqual([]);
  expect(report.bindings[0]).toMatchObject({
    abi: "arm64-v8a",
    status: "unmatched",
    candidate_ids: [],
  });
});

describe("split APK requirements", () => {
  const withSplits = (
    manifest_splits: AndroidNativeDeclarations["manifest_splits"],
  ) =>
    projectAndroidJniBindings({
      apk: { path: "/selected/base.apk", sha256: "a".repeat(64) },
      selection: { abis: ["arm64-v8a"] },
      inventory: { ...inventory(), manifest_splits },
      libraries: [],
      libraryInventory: {
        status: "complete",
        examined_entries: 2776,
        selected_libraries: 0,
        unknowns: [],
      },
    });

  it("qualifies the library inventory when the manifest requires splits", () => {
    const splits: AndroidNativeDeclarations["manifest_splits"] = {
      status: "observed",
      required_split_types: ["base__abi", "base__density"],
      split_required: true,
    };
    const result = withSplits(splits);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(androidJniReportSchema.safeParse(result.value).success).toBe(true);
    expect(result.value.native_inventory.manifest_splits).toEqual(splits);
    expect(result.value.library_inventory).toMatchObject({
      status: "partial",
      examined_entries: 2776,
      unknowns: [expect.stringContaining("base__abi, base__density")],
    });
    expect(result.value.bindings[0]).toMatchObject({
      abi: "arm64-v8a",
      status: "unknown",
      coverage: "partial",
    });
  });

  it("keeps the library inventory unknown-qualified when split requirements are unknown", () => {
    const result = withSplits({
      status: "unknown",
      reason: "Root AndroidManifest.xml is absent",
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.library_inventory).toMatchObject({
      status: "partial",
      unknowns: [expect.stringContaining("Root AndroidManifest.xml is absent")],
    });
  });

  it("still reads a saved report from before split facts were recorded", () => {
    const result = withSplits({
      status: "observed",
      required_split_types: [],
      split_required: false,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const { manifest_splits: _omitted, ...native_inventory } =
      result.value.native_inventory;
    expect(
      androidJniReportSchema.safeParse({ ...result.value, native_inventory })
        .success,
    ).toBe(true);
  });

  it("leaves an APK without required splits complete", () => {
    const result = withSplits({
      status: "observed",
      required_split_types: [],
      split_required: false,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.library_inventory).toMatchObject({
      status: "complete",
      unknowns: [],
    });
    expect(result.value.bindings[0]).toMatchObject({
      status: "unmatched",
      coverage: "complete",
    });
  });
});

it("preserves selected native declarations when no library establishes an ABI", () => {
  const report = project([], inventory());
  expect(report.bindings).toEqual([]);
  expect(report.libraries).toEqual([]);
  expect(report.declarations).toHaveLength(1);
  expect(report.selected_declaration_ids).toEqual([
    report.declarations[0]?.declaration_id,
  ]);
  expect(report.native_inventory.coverage.status).toBe("complete");
});

it("applies exact library-path selection at the shared join boundary", () => {
  const first = library(0, "arm64-v8a", facts({ exports: [exportRow(0)] }));
  const selected = library(1, "arm64-v8a", facts({ exports: [exportRow(0)] }));
  const report = project([first, selected], inventory(), {
    library_paths: [selected.path],
  });
  expect(report.libraries.map((observation) => observation.library_id)).toEqual(
    [selected.library_id],
  );
  expect(report.library_inventory.selected_libraries).toBe(1);
  expect(report.bindings[0]?.status).toBe("matched");
  expect(report.candidates.map((candidate) => candidate.library_id)).toEqual([
    selected.library_id,
  ]);
});

it("keeps table attribution unknown for an incomplete global native inventory", () => {
  const partial = inventory();
  partial.coverage.status = "partial";
  partial.coverage.dex_entries = 2;
  partial.unknowns.push("classes2.dex is unreadable");
  const report = project(
    [library(0, "arm64-v8a", facts({ tables: [table()] }))],
    partial,
  );
  expect(report.candidates[0]?.class_attribution).toBe(
    "unknown-native-inventory",
  );
  expect(report.bindings[0]?.status).toBe("unknown");
  expect(report.native_inventory.unknowns).toEqual(partial.unknowns);
});

it("preserves every table slot and raw Thumb pointer separately from its code lookup", () => {
  const observed = table();
  observed.entries[0]!.function_address = "0x1001";
  observed.entries[0]!.slots[2]!.value = "0x1001";
  const report = project([
    library(
      0,
      "armeabi-v7a",
      facts({ architecture: "arm", bits: 32, tables: [observed] }),
    ),
  ]);
  expect(report.candidates[0]).toMatchObject({
    address: "0x1001",
    file_offset: 512,
    table: {
      section_index: 12,
      section_name: ".data",
      table_address: "0x2000",
      entry: observed.entries[0],
    },
  });
  expect(report.candidates[0]?.table?.entry.code_address).toBe("0x1000");
});

it("does not turn a library failure into an unmatched result", () => {
  const failed = library(0);
  const report = project([
    {
      ...failed,
      facts: null,
      failure: { kind: "malformed", message: "selected ELF is truncated" },
    },
  ]);
  expect(report.bindings[0]?.status).toBe("unknown");
  expect(report.libraries[0]?.failure).toEqual({
    kind: "malformed",
    message: "selected ELF is truncated",
  });
});

it("preserves a candidate in a mismatched ABI directory with an unknown binding", () => {
  const report = project([
    library(
      0,
      "x86_64",
      facts({ architecture: "arm64", exports: [exportRow(0)] }),
    ),
  ]);
  expect(report.candidates).toHaveLength(1);
  expect(report.libraries[0]).toMatchObject({
    abi: "x86_64",
    architecture: "arm64",
    abi_compatibility: "mismatch",
  });
  expect(report.bindings[0]).toMatchObject({
    status: "unknown",
    candidate_ids: [],
  });
});

it("preserves an observed export with explicit incomplete uniqueness coverage", () => {
  const observed = facts({ exports: [exportRow(0)] });
  observed.coverage.status = "partial";
  observed.coverage.relocations_status = "unknown";
  observed.coverage.tables_status = "unknown";
  observed.unknowns.push(
    "Android packed APS2 relocation encoding is unsupported",
  );
  const report = project([library(0, "arm64-v8a", observed)]);
  expect(report.candidates[0]?.basis).toBe("jni-export");
  expect(report.bindings[0]).toMatchObject({
    status: "matched",
    coverage: "partial",
    candidate_ids: [report.candidates[0]?.candidate_id],
  });
  expect(report.libraries[0]?.unknowns).toEqual(observed.unknowns);
});

describe("JNA bindings", () => {
  type Registration = AndroidNativeDeclarations["jna_registrations"][number];
  const registration = (changes: Partial<Registration> = {}): Registration => ({
    class_names: ["fixture.Native"],
    other_class_sources: [],
    mapping: "direct",
    call_site: {
      class_name: "fixture.Native",
      method_name: "<clinit>",
      descriptor: "()V",
      dex_entry: "classes.dex",
      code_unit_offset: 4,
    },
    library_names: ["0"],
    other_name_sources: [],
    custom_options: false,
    ...changes,
  });
  const registered = (
    changes: Partial<Registration> = {},
    methods = [declaration()],
  ): AndroidNativeDeclarations => ({
    ...inventory(methods),
    jna_registrations: [registration(changes)],
  });
  const exporting = (index: number, name = "readNative") =>
    library(index, "arm64-v8a", facts({ exports: [exportRow(7, name)] }));

  it("matches the method name in the library that the class registers", () => {
    const report = project([exporting(0), exporting(1)], registered());
    expect(report.candidates).toMatchObject([
      {
        library_id: "library-0",
        basis: "jna-export",
        name: "readNative",
        class_attribution: "jna-library-name",
        export_source_index: 7,
      },
    ]);
    expect(report.bindings).toMatchObject([
      {
        status: "matched",
        coverage: "complete",
        jna: { mapping: "direct", library_names: ["0"] },
        unknowns: [],
      },
    ]);
    expect(report.jna_registrations).toHaveLength(1);
  });

  it("does not look up a JNI name for a class that JNA registers", () => {
    const report = project(
      [exporting(0, "Java_fixture_Native_readNative")],
      registered(),
    );
    expect(report.bindings).toMatchObject([
      { status: "unmatched", candidate_ids: [] },
    ]);
  });

  it("keeps a match and names the other source of the library name", () => {
    const report = project(
      [exporting(0)],
      registered({ other_name_sources: ["The result of getProperty"] }),
    );
    expect(report.bindings).toMatchObject([
      {
        status: "matched",
        coverage: "partial",
        unknowns: [expect.stringContaining("The result of getProperty")],
      },
    ]);
  });

  it.each([
    [[exporting(0)], "unknown", 1],
    [[exporting(0), exporting(1)], "ambiguous", 2],
  ] as const)(
    "lists symbol-only candidates when the library name is unknown",
    (libraries, status, count) => {
      const report = project(
        [...libraries],
        registered({
          library_names: [],
          other_name_sources: ["A parameter of the method"],
        }),
      );
      expect(report.bindings).toMatchObject([{ status }]);
      expect(report.candidates).toHaveLength(count);
      expect(
        report.candidates.every(
          ({ class_attribution }) => class_attribution === "jna-symbol-only",
        ),
      ).toBe(true);
    },
  );

  it("is ambiguous when two registered libraries export the name", () => {
    const report = project(
      [exporting(0), exporting(1)],
      registered({ library_names: ["0", "1"] }),
    );
    expect(report.bindings).toMatchObject([{ status: "ambiguous" }]);
  });

  it.each([
    ["is not in the APK", registered({ library_names: ["c"] }), library(0)],
    [
      "has an incomplete export list",
      registered(),
      library(
        0,
        "arm64-v8a",
        facts({
          coverage: { ...facts().coverage, exports_status: "partial" },
        }),
      ),
    ],
    ["could not be read", registered(), { ...library(0), facts: null }],
    [
      "is loaded with options",
      registered({ custom_options: true }),
      library(0),
    ],
  ] as const)(
    "does not call a method unmatched when the library %s",
    (_name, declarations, observed) => {
      const [binding] = project([observed], declarations).bindings;
      expect(binding).toMatchObject({ status: "unknown", coverage: "partial" });
      expect(binding?.unknowns).toHaveLength(1);
    },
  );

  it("binds interface methods only through JNA", () => {
    const mapped = declaration({ declared_as: "jna-interface" });
    const linked = project(
      [exporting(0)],
      registered({ mapping: "interface" }, [mapped]),
    );
    expect(linked.bindings).toMatchObject([
      { status: "matched", jna: { mapping: "interface" } },
    ]);
    const unregistered = project([exporting(0)], inventory([mapped]));
    expect(unregistered.bindings).toMatchObject([
      {
        status: "unknown",
        coverage: "partial",
        unknowns: ["No JNA load call for this interface was found."],
      },
    ]);
  });

  it("matches explicit .so JNA library names without double-wrapping", () => {
    const report = project(
      [exporting(0)],
      registered({ library_names: ["lib0.so"] }),
    );
    expect(report.candidates).toMatchObject([
      {
        library_id: "library-0",
        basis: "jna-export",
        name: "readNative",
        class_attribution: "jna-library-name",
      },
    ]);
    expect(report.bindings).toMatchObject([
      { status: "matched", coverage: "complete", unknowns: [] },
    ]);
  });

  it.each(["libssl.so.3", "/vendor/lib64/lib0.so"])(
    "keeps %s intact without falsely matching APK libraries",
    (libraryName) => {
      const report = project(
        [exporting(0)],
        registered({ library_names: [libraryName] }),
      );
      expect(report.candidates).toEqual([]);
      expect(report.bindings).toMatchObject([
        {
          status: "unknown",
          coverage: "partial",
          unknowns: [expect.stringContaining(`${libraryName} is not among`)],
        },
      ]);
    },
  );

  it("marks non-JNA native methods unknown when a Native.register class target is unresolved", () => {
    const report = project(
      [exporting(0)],
      registered({
        class_names: [],
        other_class_sources: ["A parameter of the method"],
      }),
    );
    expect(report.bindings).toMatchObject([
      {
        status: "unknown",
        coverage: "partial",
        candidate_ids: [],
        unknowns: [
          "A JNA Native.register call could bind this class from: A parameter of the method.",
        ],
      },
    ]);
  });

  it("reports an unresolved interface load without claiming the load is missing", () => {
    const mapped = declaration({ declared_as: "jna-interface" });
    const report = project(
      [exporting(0)],
      registered(
        {
          mapping: "interface",
          class_names: [],
          other_class_sources: ["The result of Class.forName"],
        },
        [mapped],
      ),
    );
    expect(report.bindings).toMatchObject([
      {
        status: "unknown",
        coverage: "partial",
        unknowns: [
          "A JNA load call could bind this interface from: The result of Class.forName.",
        ],
      },
    ]);
  });

  it("marks matched JNA interface bindings partial when another load target is unresolved", () => {
    const mapped = declaration({ declared_as: "jna-interface" });
    const report = project([exporting(0)], {
      ...inventory([mapped]),
      jna_registrations: [
        registration({ mapping: "interface" }),
        registration({
          mapping: "interface",
          class_names: [],
          other_class_sources: ["The result of Class.forName"],
        }),
      ],
    });
    expect(report.bindings).toMatchObject([
      {
        status: "matched",
        coverage: "partial",
        unknowns: [
          "A JNA load call could bind this interface from: The result of Class.forName.",
        ],
      },
    ]);
  });
});
