import { expect, it, vi } from "vitest";
import { inspectAndroidJniLibrary } from "../../../src/domain/android/androidJniLibrary.js";
import {
  androidJniLibraryFactsSchema,
  type AndroidJniLibraryFacts,
} from "../../../src/domain/android/androidJniLibraryFacts.js";
import { projectAndroidJniBindings } from "../../../src/domain/android/androidJniBindings.js";
import { jniElfFixture } from "../../fixtures/android/jniElf.js";
import { elfAliasedVersionImage } from "../../fixtures/binaryDiagnostics/nativeExports.js";
import * as nativeExportNames from "../../../src/domain/native/nativeExports.js";
import * as nativeExportParser from "../../../src/domain/native/nativeExportParser.js";

const projectSingleMethod = (
  facts: AndroidJniLibraryFacts,
  name: string,
  descriptor: string,
) =>
  projectAndroidJniBindings({
    apk: { path: "/selected/large-native.apk", sha256: "a".repeat(64) },
    selection: {},
    inventory: {
      scope: "apk-root-dex-declarations",
      methods: [
        {
          source_index: 0,
          class_name: "fixture.Owner",
          method_name: name,
          descriptor,
          dex_entry: "classes.dex",
          dex_entry_index: 0,
          class_index: 0,
          method_index: 0,
        },
      ],
      coverage: {
        status: "complete",
        dex_entries: 1,
        examined_dex_entries: 1,
        examined_classes: 1,
        examined_methods: 1,
      },
      unknowns: [],
      jna_registrations: [],
      manifest_splits: {
        status: "observed",
        required_split_types: [],
        split_required: false,
      },
    },
    libraries: [
      {
        library_id: "selected-library",
        source_index: 0,
        source_key: "zip-entry:0",
        path: "lib/arm64-v8a/libfixture.so",
        source_path: "lib/arm64-v8a/libfixture.so",
        abi: "arm64-v8a",
        sha256: "b".repeat(64),
        size: 4096,
        declared_size: 4096,
        compressed_size: 4096,
        facts,
        failure: null,
      },
    ],
    libraryInventory: {
      status: "complete",
      examined_entries: 1,
      selected_libraries: 1,
      unknowns: [],
    },
  });

it.each(["name", "descriptor"] as const)(
  "keeps a %s beyond the string read allowance unknown and preserves later valid entries",
  async (facet) => {
    const original = jniElfFixture();
    const name = facet === "name" ? "m".repeat(65_536) : "call_猫";
    const descriptor =
      facet === "descriptor" ? `(L${"a".repeat(65_536)};)V` : "()V";
    const text = facet === "name" ? name : descriptor;
    const bytes = Buffer.concat([original.bytes, Buffer.from(text + "\0")]);
    bytes.writeBigUInt64LE(BigInt(bytes.length - 0x400), 152);
    bytes.writeBigUInt64LE(BigInt(bytes.length - 0x400), 160);
    bytes.writeBigUInt64LE(
      original.base + BigInt(original.bytes.length),
      0x800 + (facet === "name" ? 0 : 24) + 16,
    );
    const parsed = await inspectAndroidJniLibrary(bytes);
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(parsed.value.coverage.tables_status).toBe("partial");
    expect(parsed.value.unknowns.join("\n")).toContain(
      "NUL-termination read allowance",
    );
    expect(
      parsed.value.tables
        .flatMap((table) => table.entries)
        .map((entry) => entry.name),
    ).toEqual(["overload", "𐐀"]);
    const report = projectSingleMethod(parsed.value, name, descriptor);
    if (!report.ok) throw new Error(report.error.kind);
    expect(report.value.bindings[0]).toMatchObject({
      status: "unknown",
      coverage: "partial",
      candidate_ids: [],
    });
  },
);

it.each([
  [64, 183, "rela", false],
  [64, 62, "rela", false],
  [32, 40, "rel", false],
  [32, 3, "rel", false],
  [64, 183, "relr", false],
  [64, 62, "relr", false],
  [32, 40, "relr", false],
  [32, 3, "relr", false],
  [64, 183, "rela", true],
  [64, 62, "rela", true],
  [32, 40, "rel", true],
  [32, 3, "rel", true],
  [64, 183, "relr", false, "android"],
  [64, 62, "relr", false, "android"],
  [32, 40, "relr", false, "android"],
  [32, 3, "relr", false, "android"],
] as const)(
  "decodes %s-bit machine %s %s static tables (APS2: %s) with complete slot provenance",
  async (bits, machine, encoding, packed, relrTags?: "android") => {
    const fixture = jniElfFixture({
      bits,
      machine,
      encoding,
      ...(relrTags ? { relrTags } : {}),
      ...(packed ? { packing: "aps2" } : {}),
    });
    const original = Buffer.from(fixture.bytes);
    const result = await inspectAndroidJniLibrary(fixture.bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(androidJniLibraryFactsSchema.safeParse(result.value).success).toBe(
      true,
    );
    expect(result.value.exports.map((row) => row.name)).toEqual([
      "JNI_OnLoad",
      "Java_fixture_Owner_exported",
    ]);
    expect(result.value.coverage).toMatchObject({
      status: "complete",
      relocations_status: "complete",
      tables_status: "complete",
    });
    expect(result.value.tables.map((table) => table.section_name)).toEqual([
      ".data",
      ".data.rel.ro",
    ]);
    expect(
      result.value.tables
        .flatMap((table) => table.entries)
        .map((row) => [
          row.name,
          row.descriptor,
          row.function_address,
          row.code_address,
          row.function_file_offset,
        ]),
    ).toEqual([
      [
        "call_猫",
        "()V",
        machine === 40 ? "0x10101" : "0x10100",
        "0x10100",
        0x100,
      ],
      [
        "overload",
        "(I)I",
        machine === 40 ? "0x10111" : "0x10110",
        "0x10110",
        0x110,
      ],
      [
        "𐐀",
        "([Ljava/lang/String;)J",
        machine === 40 ? "0x10121" : "0x10120",
        "0x10120",
        0x120,
      ],
    ]);
    const first = result.value.tables[0]?.entries[0];
    if (packed)
      expect(first?.slots.map((slot) => slot.relocation)).toEqual(
        [0, 1, 2].map((index) => ({
          encoding,
          record_file_offset: 0x806,
          kind: machine === 183 ? 1027 : machine === 40 ? 23 : 8,
          packing: { format: "aps2", group_entry_index: index },
        })),
      );
    expect(
      first?.slots.map((slot) => [
        slot.role,
        slot.address,
        slot.file_offset,
        slot.value,
        slot.relocation?.encoding,
      ]),
    ).toEqual([
      ["name", "0x10500", 0x500, "0x10400", encoding],
      [
        "signature",
        `0x${(0x10500 + fixture.word).toString(16)}`,
        0x500 + fixture.word,
        "0x10420",
        encoding,
      ],
      [
        "function",
        `0x${(0x10500 + 2 * fixture.word).toString(16)}`,
        0x500 + fixture.word * 2,
        machine === 40 ? "0x10101" : "0x10100",
        encoding,
      ],
    ]);
    expect(fixture.bytes.equals(original)).toBe(true);
  },
);

it("does not limit the writable scan to named or read-only relocation data", async () => {
  const result = await inspectAndroidJniLibrary(
    jniElfFixture({ unnamedData: true }).bytes,
  );
  expect(result.ok && result.value.tables[0]).toMatchObject({
    section_index: 3,
    section_name: "",
    table_address: "0x10500",
  });
});

it.each([
  [32, undefined],
  [64, undefined],
  [32, "aps2"],
  [64, "aps2"],
] as const)(
  "keeps later valid entries after a %s-bit unresolved function relocation (packing: %s)",
  async (bits, packing) => {
    const result = await inspectAndroidJniLibrary(
      jniElfFixture({
        bits,
        symbolicFirstFunction: true,
        ...(packing === undefined ? {} : { packing }),
      }).bytes,
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.coverage).toMatchObject({
      status: "partial",
      relocations_status: "partial",
      tables_status: "partial",
    });
    expect(
      result.value.tables
        .flatMap((table) => table.entries)
        .map((row) => row.name),
    ).toEqual(["overload", "𐐀"]);
  },
);

it("keeps exports and explicit unknown table coverage for unsupported APS1 relocations", async () => {
  const result = await inspectAndroidJniLibrary(
    jniElfFixture({ packing: "aps1" }).bytes,
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.exports).toHaveLength(2);
  expect(result.value.tables).toEqual([]);
  expect(result.value.coverage).toMatchObject({
    exports_status: "complete",
    relocations_status: "unknown",
    tables_status: "unknown",
  });
  expect(result.value.unknowns.join("\n")).toContain("APS1");
});

it.each(["standard", "android"] as const)(
  "rejects a leading RELR bitmap with %s tags rather than interpreting it as an address",
  async (relrTags) => {
    const { bytes } = jniElfFixture({ encoding: "relr", relrTags });
    bytes.writeBigUInt64LE(7n, 0x800);
    expect(await inspectAndroidJniLibrary(bytes)).toMatchObject({
      ok: false,
      error: {
        kind: "malformed",
        message: "RELR bitmap has no preceding address",
      },
    });
  },
);

it("preserves later candidates after malformed Modified UTF-8 and a malformed JNI descriptor", async () => {
  const { bytes } = jniElfFixture();
  bytes.set([0xf0, 0x90, 0x90, 0x80, 0], 0x400);
  bytes.write("(Lbad.name;)V\0", 0x460, "utf8");
  const result = await inspectAndroidJniLibrary(bytes);
  if (!result.ok) throw new Error(result.error.message);
  expect(
    result.value.tables
      .flatMap((table) => table.entries)
      .map((row) => row.name),
  ).toEqual(["𐐀"]);
});

it.each([
  [64, 183],
  [64, 62],
  [32, 40],
  [32, 3],
] as const)(
  "decodes %s-bit machine %s table entries registered with the fast-JNI prefix",
  async (bits, machine) => {
    const { bytes, word } = jniElfFixture({ bits, machine });
    bytes.write("!(I)I\0", 0x460, "latin1");
    bytes.write("!([Ljava/lang/String;)J\0", 0x4a0, "latin1");
    const result = await inspectAndroidJniLibrary(bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(androidJniLibraryFactsSchema.parse(result.value)).toEqual(
      result.value,
    );
    expect(result.value.coverage.tables_status).toBe("complete");
    expect(
      result.value.tables.map((table) =>
        table.entries.map((entry) => [
          entry.name,
          entry.descriptor,
          entry.signature_prefix,
        ]),
      ),
    ).toEqual([
      [
        ["call_猫", "()V", undefined],
        ["overload", "(I)I", "!"],
      ],
      [["𐐀", "([Ljava/lang/String;)J", "!"]],
    ]);
    expect(result.value.tables[0]?.entries[1]?.slots[1]).toMatchObject({
      role: "signature",
      address: `0x${(0x10500 + 4 * word).toString(16)}`,
      value: "0x10460",
    });
  },
);

it("binds a fast-JNI table entry to its Java declaration and keeps the prefix", async () => {
  const { bytes } = jniElfFixture();
  bytes.write("!(I)I\0", 0x460, "latin1");
  const parsed = await inspectAndroidJniLibrary(bytes);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const report = projectSingleMethod(parsed.value, "overload", "(I)I");
  if (!report.ok) throw new Error(report.error.kind);
  const candidate = report.value.candidates.find(
    ({ name }) => name === "overload",
  );
  expect(candidate).toMatchObject({
    descriptor: "(I)I",
    class_attribution: "unique-native-pair",
    table: { entry: { descriptor: "(I)I", signature_prefix: "!" } },
  });
  expect(report.value.bindings).toMatchObject([
    {
      status: "matched",
      coverage: "complete",
      candidate_ids: [candidate?.candidate_id],
    },
  ]);
});

it.each(["!!(I)I", "!", " !(I)I", "(!I)I", "(I)I!"])(
  "rejects the signature %o and preserves its neighbors",
  async (signature) => {
    const { bytes } = jniElfFixture();
    bytes.write(`${signature}\0`, 0x460, "latin1");
    const result = await inspectAndroidJniLibrary(bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(
      result.value.tables
        .flatMap((table) => table.entries)
        .map((entry) => entry.name),
    ).toEqual(["call_猫", "𐐀"]);
  },
);

it.each([
  [[], "X"],
  [[0xc0, 0x80], undefined],
  [[0xed, 0xa0, 0x81, 0xed, 0xb0, 0x80], "X𐐀"],
  [[0xed, 0xa0, 0x80], "X\ud800"],
  [[0xc0, 0x81], undefined],
  [[0xc1, 0xbf], undefined],
  [[0xe0, 0x80, 0x80], undefined],
  [[0xf0, 0x90, 0x90, 0x80], undefined],
  [[0xe7, 0x8c], undefined],
  [[0x80], undefined],
] as const)(
  "admits JNI names with Modified UTF-8 bytes %o",
  async (encoded, name) => {
    const { bytes } = jniElfFixture();
    bytes.fill(0, 0x400, 0x420);
    bytes.set([0x58, ...encoded, 0], 0x400);
    const result = await inspectAndroidJniLibrary(bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(
      result.value.tables
        .flatMap((table) => table.entries)
        .map((entry) => entry.name),
    ).toEqual([...(name === undefined ? [] : [name]), "overload", "𐐀"]);
  },
);

it("rejects an empty JNI method name while preserving later candidates", async () => {
  const { bytes } = jniElfFixture();
  bytes[0x400] = 0;
  const result = await inspectAndroidJniLibrary(bytes);
  if (!result.ok) throw new Error(result.error.message);
  expect(
    result.value.tables
      .flatMap((table) => table.entries)
      .map((entry) => entry.name),
  ).toEqual(["overload", "𐐀"]);
});

it("returns explicit cancellation before decoding and never runs a target", async () => {
  const control = new AbortController();
  control.abort(new Error("selected cancellation"));
  expect(
    await inspectAndroidJniLibrary(jniElfFixture().bytes, {
      signal: control.signal,
    }),
  ).toMatchObject({ ok: false, error: { kind: "cancelled" } });
});

it.each([32, 64] as const)(
  "preserves an observed %s-bit big-endian ELF rather than assigning an Android ABI",
  async (bits) => {
    const result = await inspectAndroidJniLibrary(
      jniElfFixture({ bits, little: false }).bytes,
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.byte_order).toBe("big");
    expect(result.value.tables.flatMap((table) => table.entries)).toHaveLength(
      3,
    );
    expect(androidJniLibraryFactsSchema.safeParse(result.value).success).toBe(
      true,
    );
  },
);

it("cooperatively preserves cancellation at the first parser checkpoint", async () => {
  const controller = new AbortController();
  const operation = inspectAndroidJniLibrary(jniElfFixture().bytes, {
    signal: controller.signal,
  });
  controller.abort(new Error("cancel at the first scheduled yield"));
  expect(await operation).toMatchObject({
    ok: false,
    error: { kind: "cancelled" },
  });
});

it("observes cancellation during GNU version work before decoding export symbols", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel after version-name decoding began");
  const originalDecode = nativeExportNames.decodeElfExportName;
  let enteredVersionWork = false;
  const decode = vi
    .spyOn(nativeExportNames, "decodeElfExportName")
    .mockImplementation((bytes) => {
      if (bytes.length === 65_535 && !enteredVersionWork) {
        enteredVersionWork = true;
        queueMicrotask(() => controller.abort(reason));
      }
      return originalDecode(bytes);
    });
  try {
    const result = await inspectAndroidJniLibrary(
      elfAliasedVersionImage("requirements", 65_535),
      { signal: controller.signal },
    );
    expect(enteredVersionWork).toBe(true);
    expect(controller.signal.reason).toBe(reason);
    expect(result).toMatchObject({ ok: false, error: { kind: "cancelled" } });
    expect(
      decode.mock.calls.filter(([bytes]) => bytes.length === 65_535),
    ).toHaveLength(1);
    expect(
      decode.mock.calls.some(
        ([bytes]) => bytes.toString("utf8") === "versioned_export",
      ),
    ).toBe(false);
  } finally {
    decode.mockRestore();
  }
});

const appendRelative = (
  bytes: Buffer,
  destination: bigint,
  value: bigint,
  kind = 1027,
) => {
  const at = 0x800 + 9 * 24;
  bytes.writeBigUInt64LE(destination, at);
  bytes.writeBigUInt64LE(BigInt(kind), at + 8);
  bytes.writeBigUInt64LE(value, at + 16);
  bytes.writeBigUInt64LE(10n * 24n, 0xc18);
};

it("keeps conflicting and partially overwritten pointers unknown while retaining later entries", async () => {
  for (const conflict of [
    "different-relative-value",
    "partial-symbolic-write",
  ] as const) {
    const { bytes } = jniElfFixture();
    appendRelative(
      bytes,
      conflict === "different-relative-value" ? 0x10510n : 0x10511n,
      0x10110n,
      conflict === "different-relative-value" ? 1027 : 258,
    );
    const result = await inspectAndroidJniLibrary(bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(
      result.value.tables
        .flatMap((table) => table.entries)
        .map((entry) => entry.name),
    ).toEqual(["overload", "𐐀"]);
    expect(result.value.coverage.relocations_status).toBe("partial");
  }
});

it("does not recover a method name from stored bytes changed by loader relocations", async () => {
  const { bytes } = jniElfFixture();
  appendRelative(bytes, 0x10400n, 0n);
  const result = await inspectAndroidJniLibrary(bytes);
  if (!result.ok) throw new Error(result.error.message);
  expect(
    result.value.tables
      .flatMap((table) => table.entries)
      .map((entry) => entry.name),
  ).toEqual(["overload", "𐐀"]);
  expect(result.value.coverage.tables_status).toBe("partial");
  expect(result.value.unknowns.join("\n")).toContain(
    "candidate strings overlap relocation writes",
  );
});

it("reports unavailable section load mappings without hiding later writable sections", async () => {
  const { bytes } = jniElfFixture();
  bytes.writeBigUInt64LE(0x900000n, 0x1400 + 3 * 64 + 16);
  const result = await inspectAndroidJniLibrary(bytes);
  if (!result.ok) throw new Error(result.error.message);
  expect(
    result.value.tables
      .flatMap((table) => table.entries)
      .map((entry) => entry.name),
  ).toEqual(["𐐀"]);
  expect(result.value.coverage.tables_status).toBe("partial");
  expect(result.value.unknowns.join("\n")).toContain(
    "not file-backed in PT_LOAD",
  );
});

it.each(["rel", "rela", "relr"] as const)(
  "accepts empty %s tables without demanding a mapping for an empty span",
  async (encoding) => {
    const { bytes } = jniElfFixture({ encoding });
    bytes.writeBigUInt64LE(0n, 0xc08);
    bytes.writeBigUInt64LE(0n, 0xc18);
    const result = await inspectAndroidJniLibrary(bytes);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.coverage.relocations_status).toBe("complete");
  },
);

it("keeps exports and earlier tables when the table scan reaches its limit", async () => {
  const original = jniElfFixture().bytes;
  const bytes = Buffer.alloc(original.length + 65 * 1024 * 1024);
  original.copy(bytes);
  bytes.writeBigUInt64LE(BigInt(bytes.length - 0x400), 152);
  bytes.writeBigUInt64LE(BigInt(bytes.length - 0x400), 160);
  bytes.writeBigUInt64LE(BigInt(bytes.length - 0x600), 0x1400 + 4 * 64 + 32);
  const parsed = await inspectAndroidJniLibrary(bytes);
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.coverage).toMatchObject({
    status: "partial",
    exports_status: "complete",
    tables_status: "partial",
  });
  expect(parsed.value.exports.map(({ name }) => name)).toContain(
    "Java_fixture_Owner_exported",
  );
  expect(parsed.value.tables.map(({ section_name }) => section_name)).toEqual([
    ".data",
  ]);
  expect(parsed.value.unknowns.join("\n")).toContain("64 MiB");
});

it("lists a requested JNA export and leaves other names out", async () => {
  const { bytes } = jniElfFixture();
  const renamed = Buffer.from(bytes);
  renamed.write("uniffi_fixture_fn_exported\0", 0x1100 + 12);
  const names = async (jnaSymbols?: ReadonlySet<string>) => {
    const parsed = await inspectAndroidJniLibrary(
      renamed,
      jnaSymbols === undefined ? {} : { jnaSymbols },
    );
    if (!parsed.ok) throw new Error(parsed.error.message);
    return parsed.value.exports.map(({ name }) => name);
  };
  expect(await names()).toEqual(["JNI_OnLoad"]);
  expect(await names(new Set(["uniffi_fixture_fn_exported"]))).toEqual([
    "JNI_OnLoad",
    "uniffi_fixture_fn_exported",
  ]);
});

it("keeps exports_status unknown when unsupported export inventory also skips a non-function symbol", async () => {
  const original = nativeExportParser.parseElfExportsFromDirectorySteps;
  const spy = vi
    .spyOn(nativeExportParser, "parseElfExportsFromDirectorySteps")
    .mockImplementation(function* (...args) {
      const result = yield* original(...args);
      return {
        ...result,
        exports: result.exports.map((entry) =>
          entry.name === "JNI_OnLoad"
            ? { ...entry, type: "object" as const }
            : entry,
        ),
        coverage: {
          ...result.coverage,
          status: "unsupported" as const,
          reason: "Unsupported dynamic symbol table",
        },
      };
    });
  try {
    const parsed = await inspectAndroidJniLibrary(jniElfFixture().bytes);
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(parsed.value.coverage.exports_status).toBe("unknown");
  } finally {
    spy.mockRestore();
  }
});
