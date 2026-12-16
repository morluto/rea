import { expect, it } from "vitest";
import { ParseFailureError } from "../parseFailure.js";
import { peExportImage } from "../../../tests/fixtures/binaryDiagnostics/nativeExports.js";
import {
  x86Return16,
  x86Return32,
} from "../../../tests/fixtures/uniffiLibrary.js";
import {
  decodeUniffiLibrary,
  readUniffiLibrary,
  type UniffiByteRead,
  type UniffiExport,
} from "./uniffiLibraryDecoder.js";

/** Lay out each export's bytes at its own address and serve reads from them. */
const library = (
  rows: readonly { readonly name: string; readonly bytes?: Buffer }[],
) => {
  const memory = new Map<bigint, Buffer>();
  const exports: UniffiExport[] = rows.map(({ name, bytes }, index) => {
    const address = 0x1000n + BigInt(index) * 0x100n;
    if (bytes !== undefined) memory.set(address, bytes);
    return { name, address };
  });
  const read: UniffiByteRead = (address, length) =>
    memory.get(address)?.subarray(0, length) ?? null;
  return { exports, read };
};

/** `movz w0, #imm16; ret`. */
const arm64Return = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE((0x52800000 | (value << 5)) >>> 0, 0);
  bytes.writeUInt32LE(0xd65f03c0, 4);
  return bytes;
};
/** A uniffi_meta buffer: kind code, then one-byte-length strings. */
const metadata = (code: number, ...fields: string[]) =>
  Buffer.concat([
    Buffer.of(code),
    ...fields.flatMap((field) => [
      Buffer.of(Buffer.byteLength(field)),
      Buffer.from(field),
    ]),
  ]);

const engineRows = (
  contract: (value: number) => Buffer,
  checksum: (value: number) => Buffer,
) => [
  {
    name: "UNIFFI_META_NAMESPACE_ENGINE",
    bytes: metadata(6, "engine", "engine"),
  },
  {
    name: "UNIFFI_META_UDL_ENGINE",
    bytes: metadata(8, "engine", "engine", "engine"),
  },
  { name: "ffi_engine_uniffi_contract_version", bytes: contract(26) },
  { name: "ffi_engine_rustbuffer_alloc" },
  { name: "ffi_engine_rust_future_poll_u8" },
  { name: "uniffi_engine_checksum_func_get_version", bytes: checksum(0x422e) },
  { name: "uniffi_engine_checksum_constructor_engine_new", bytes: checksum(1) },
  { name: "uniffi_engine_checksum_method_engine_search", bytes: checksum(2) },
  {
    name: "uniffi_engine_checksum_method_session_open",
    bytes: checksum(3),
  },
  { name: "uniffi_engine_fn_func_get_version" },
  { name: "uniffi_engine_fn_constructor_engine_new" },
  { name: "uniffi_engine_fn_method_engine_search" },
  { name: "uniffi_engine_fn_method_session_open" },
  { name: "uniffi_engine_fn_method_session_close" },
  { name: "uniffi_engine_fn_free_engine" },
  { name: "uniffi_engine_fn_clone_engine" },
  { name: "uniffi_engine_fn_free_session" },
  { name: "uniffi_engine_fn_init_callback_vtable_progress" },
  { name: "unrelated_export" },
];

it("groups x86-64 scaffolding by namespace and reads constants from bodies", () => {
  const { exports, read } = library(engineRows(x86Return32, x86Return16));
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.coverage).toEqual({
    status: "complete",
    exports: 19,
    uniffi_exports: 18,
  });
  expect(decoded.limitations).toEqual([]);
  const [namespace] = decoded.namespaces;
  expect(namespace).toMatchObject({
    name: "engine",
    contract_version: 26,
    runtime_symbols: 2,
    unclassified_symbols: [],
    functions: [
      {
        name: "get_version",
        symbol: "uniffi_engine_fn_func_get_version",
        checksum: 0x422e,
      },
    ],
    callback_interfaces: [
      {
        name: "progress",
        symbol: "uniffi_engine_fn_init_callback_vtable_progress",
      },
    ],
  });
  expect(namespace?.metadata).toEqual([
    {
      symbol: "UNIFFI_META_NAMESPACE_ENGINE",
      kind_code: 6,
      kind: "namespace",
      fields: { crate_name: "engine", name: "engine" },
    },
    {
      symbol: "UNIFFI_META_UDL_ENGINE",
      kind_code: 8,
      kind: "udl_file",
      fields: {
        module_path: "engine",
        namespace: "engine",
        file_stub: "engine",
      },
    },
  ]);
  // Free and clone functions name the objects; each method finds its owner.
  expect(
    namespace?.objects.map(({ name, constructors, methods, free, clone }) => ({
      name,
      constructors: constructors.map(({ name: member, checksum }) => [
        member,
        checksum,
      ]),
      methods: methods.map(({ name: member, checksum }) => [member, checksum]),
      free,
      clone,
    })),
  ).toEqual([
    {
      name: "engine",
      constructors: [["new", 1]],
      methods: [["search", 2]],
      free: true,
      clone: true,
    },
    {
      name: "session",
      constructors: [],
      methods: [
        ["open", 3],
        ["close", null],
      ],
      free: true,
      clone: false,
    },
  ]);
});

it("reads arm64 and CET-prefixed x86 constants", () => {
  const arm = library(engineRows(arm64Return, arm64Return));
  const decodedArm = decodeUniffiLibrary(
    arm.exports,
    arm.read,
    "arm64",
    1 << 20,
  );
  expect(decodedArm.namespaces[0]).toMatchObject({
    contract_version: 26,
    functions: [{ checksum: 0x422e }],
  });
  const endbr = (body: Buffer) =>
    Buffer.concat([Buffer.of(0xf3, 0x0f, 0x1e, 0xfa), body]);
  const cet = library(
    engineRows(
      (value) => endbr(x86Return32(value)),
      (value) => endbr(x86Return16(value)),
    ),
  );
  expect(
    decodeUniffiLibrary(cet.exports, cet.read, "x86_64", 1 << 20).namespaces[0],
  ).toMatchObject({ contract_version: 26, functions: [{ checksum: 0x422e }] });
});

it("keeps constants it cannot read null and says so", () => {
  const { exports, read } = library(
    engineRows(
      () => Buffer.of(0x31, 0xc0, 0xc3),
      () => Buffer.of(0x90),
    ),
  );
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces[0]).toMatchObject({
    contract_version: null,
    functions: [{ checksum: null }],
  });
  expect(decoded.coverage.status).toBe("partial");
  expect(decoded.limitations[0]).toMatch(/^5 contract version or checksum/u);
  expect(decoded.namespaces[0]?.metadata).toMatchObject([
    {
      kind: "namespace",
      fields: { crate_name: "engine", name: "engine" },
    },
    {
      kind: "udl_file",
      fields: {
        module_path: "engine",
        namespace: "engine",
        file_stub: "engine",
      },
    },
  ]);
  expect(decoded.limitations).not.toContainEqual(
    expect.stringMatching(/UNIFFI_META symbol/u),
  );
});

it("files NAMESPACE and UDL_FILE buffers under their crate when the UDL namespace differs", () => {
  // UniFFI's arithmetic example: crate `arithmetical`, UDL namespace
  // `arithmetic`. Scaffolding symbols carry the crate name.
  const { exports, read } = library([
    {
      name: "UNIFFI_META_NAMESPACE_ARITHMETIC",
      bytes: metadata(6, "arithmetical", "arithmetic"),
    },
    {
      name: "UNIFFI_META_ARITHMETICAL_UDL_ARITHMETIC",
      bytes: metadata(8, "arithmetical", "arithmetic", "arithmetic"),
    },
    {
      name: "ffi_arithmetical_uniffi_contract_version",
      bytes: x86Return32(26),
    },
    { name: "uniffi_arithmetical_fn_func_add" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces.map(({ name }) => name)).toEqual(["arithmetical"]);
  expect(decoded.namespaces[0]?.metadata).toEqual([
    {
      symbol: "UNIFFI_META_NAMESPACE_ARITHMETIC",
      kind_code: 6,
      kind: "namespace",
      fields: { crate_name: "arithmetical", name: "arithmetic" },
    },
    {
      symbol: "UNIFFI_META_ARITHMETICAL_UDL_ARITHMETIC",
      kind_code: 8,
      kind: "udl_file",
      fields: {
        module_path: "arithmetical",
        namespace: "arithmetic",
        file_stub: "arithmetic",
      },
    },
  ]);
  expect(decoded.coverage.status).toBe("complete");
  expect(decoded.limitations).toEqual([]);
});

it.each([
  [22, false, "arithmetic"],
  [22, true, "arithmetic"],
  [24, true, "arithmetical"],
] as const)(
  "resolves a legacy UDL name with crate contract %i and scaffold present %s",
  (crateContract, hasCrate, expectedOwner) => {
    const { exports, read } = library([
      {
        name: "UNIFFI_META_NAMESPACE_ARITHMETIC",
        bytes: metadata(6, "arithmetical", "arithmetic"),
      },
      {
        name: "ffi_arithmetic_uniffi_contract_version",
        bytes: x86Return32(22),
      },
      ...(hasCrate
        ? [
            {
              name: "ffi_arithmetical_uniffi_contract_version",
              bytes: x86Return32(crateContract),
            },
          ]
        : []),
    ]);
    const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
    const owners = decoded.namespaces.filter(
      (namespace) => namespace.metadata.length > 0,
    );
    expect(owners.map(({ name }) => name)).toEqual([expectedOwner]);
    expect(owners[0]?.metadata[0]?.fields).toEqual({
      crate_name: "arithmetical",
      name: "arithmetic",
    });
    expect(decoded.coverage.status).toBe("complete");
  },
);

it("leaves metadata unassigned when a competing crate contract is unreadable", () => {
  const { exports, read } = library([
    {
      name: "UNIFFI_META_NAMESPACE_ARITHMETIC",
      bytes: metadata(6, "arithmetical", "arithmetic"),
    },
    {
      name: "UNIFFI_META_ARITHMETICAL_UDL_ARITHMETIC",
      bytes: metadata(8, "arithmetical", "arithmetic", "arithmetic_file"),
    },
    { name: "ffi_arithmetic_uniffi_contract_version", bytes: x86Return32(22) },
    { name: "ffi_arithmetical_uniffi_contract_version" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces).toMatchObject([
    { name: "arithmetic", contract_version: 22, metadata: [] },
    { name: "arithmetical", contract_version: null, metadata: [] },
  ]);
  expect(decoded.coverage.status).toBe("partial");
  expect(decoded.limitations).toContainEqual(
    expect.stringContaining(
      "2 UNIFFI_META symbol(s) could belong to either of two namespaces",
    ),
  );
});

it("keeps legacy metadata under its namespace when that contract is unreadable and no crate competes", () => {
  const { exports, read } = library([
    {
      name: "UNIFFI_META_NAMESPACE_ARITHMETIC",
      bytes: metadata(6, "arithmetical", "arithmetic"),
    },
    {
      name: "UNIFFI_META_ARITHMETICAL_UDL_ARITHMETIC",
      bytes: metadata(8, "arithmetical", "arithmetic"),
    },
    { name: "ffi_arithmetic_uniffi_contract_version" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces).toMatchObject([
    {
      name: "arithmetic",
      contract_version: null,
      metadata: [
        {
          kind: "namespace",
          fields: { crate_name: "arithmetical", name: "arithmetic" },
        },
        {
          kind: "udl_file",
          fields: { module_path: "arithmetical", file_stub: "arithmetic" },
        },
      ],
    },
  ]);
  expect(decoded.limitations).not.toContainEqual(
    expect.stringMatching(/UNIFFI_META symbol/u),
  );
});

it.each([
  ["unreadable", undefined],
  ["legacy", x86Return32(22)],
] as const)(
  "withholds metadata from a namespace with a %s contract when a crate appears only in scaffolding",
  (_label, namespaceContract) => {
    const { exports, read } = library([
      {
        name: "UNIFFI_META_NAMESPACE_ARITHMETIC",
        bytes: metadata(6, "arithmetical", "arithmetic"),
      },
      {
        name: "UNIFFI_META_ARITHMETICAL_UDL_ARITHMETIC",
        bytes: metadata(8, "arithmetical", "arithmetic", "arithmetic_file"),
      },
      {
        name: "ffi_arithmetic_uniffi_contract_version",
        ...(namespaceContract === undefined
          ? {}
          : { bytes: namespaceContract }),
      },
      { name: "uniffi_arithmetical_fn_func_add" },
    ]);
    const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
    expect(decoded.namespaces).toMatchObject([
      { name: "arithmetic", metadata: [] },
      { name: "arithmetical", metadata: [] },
    ]);
    expect(decoded.limitations).toContainEqual(
      expect.stringContaining(
        "2 UNIFFI_META symbol(s) could belong to either of two namespaces",
      ),
    );
  },
);

it("retains an older two-field UDL file under its verified namespace", () => {
  const { exports, read } = library([
    {
      name: "UNIFFI_META_ARITHMETICAL_UDL_ARITHMETIC",
      bytes: metadata(8, "arithmetical", "arithmetic"),
    },
    {
      name: "UNIFFI_META_NAMESPACE_ARITHMETIC",
      bytes: metadata(6, "arithmetical", "arithmetic"),
    },
    { name: "ffi_arithmetic_uniffi_contract_version", bytes: x86Return32(22) },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces[0]?.metadata).toMatchObject([
    {
      kind: "udl_file",
      fields: { module_path: "arithmetical", file_stub: "arithmetic" },
    },
    { kind: "namespace" },
  ]);
  expect(decoded.namespaces[0]?.metadata[0]?.fields).not.toHaveProperty(
    "namespace",
  );
  expect(decoded.coverage.status).toBe("complete");
});

it("retains an older two-field UDL file when the crate shares its verified namespace's name", () => {
  const { exports, read } = library([
    {
      name: "UNIFFI_META_NAMESPACE_ENGINE",
      bytes: metadata(6, "engine", "engine"),
    },
    {
      name: "UNIFFI_META_ENGINE_UDL_ENGINE",
      bytes: metadata(8, "engine", "engine"),
    },
    { name: "ffi_engine_uniffi_contract_version", bytes: x86Return32(22) },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces).toMatchObject([
    {
      name: "engine",
      contract_version: 22,
      metadata: [
        {
          kind: "namespace",
          fields: { crate_name: "engine", name: "engine" },
        },
        {
          kind: "udl_file",
          fields: { module_path: "engine", file_stub: "engine" },
        },
      ],
    },
  ]);
  expect(decoded.namespaces[0]?.metadata[1]?.fields).not.toHaveProperty(
    "namespace",
  );
  expect(decoded.coverage.status).toBe("complete");
  expect(decoded.limitations).toEqual([]);
});

it("lists unknown shapes and other metadata kinds without guessing", () => {
  const { exports, read } = library([
    { name: "ffi_tool_uniffi_contract_version", bytes: x86Return32(29) },
    { name: "uniffi_tool_fn_method_widget_spin" },
    { name: "uniffi_tool_fn_future_thing" },
    { name: "UNIFFI_META_TOOL_FUNC_SPIN", bytes: metadata(0, "tool", "spin") },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(decoded.namespaces[0]).toMatchObject({
    name: "tool",
    contract_version: 29,
    objects: [],
    unclassified_symbols: [
      "uniffi_tool_fn_future_thing",
      "uniffi_tool_fn_method_widget_spin",
    ],
    metadata: [
      {
        symbol: "UNIFFI_META_TOOL_FUNC_SPIN",
        kind_code: 0,
        kind: null,
        fields: {},
      },
    ],
  });
  expect(decoded.coverage.status).toBe("partial");
});

it("reports a library without UniFFI exports and bounds its text", () => {
  const plain = library([{ name: "deflate" }]);
  expect(
    decodeUniffiLibrary(plain.exports, plain.read, "amd64", 1 << 20),
  ).toEqual({
    namespaces: [],
    coverage: { status: "complete", exports: 1, uniffi_exports: 0 },
    limitations: [
      "No UniFFI scaffolding exports were found; the library may not use UniFFI or may hide its symbols.",
    ],
  });
  const { exports, read } = library(engineRows(x86Return32, x86Return16));
  try {
    decodeUniffiLibrary(exports, read, "amd64", 64);
    throw new Error("decoded");
  } catch (cause) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    expect(cause.failure).toMatchObject({
      kind: "limit",
      limit: { name: "max_text_bytes", maximum: 64 },
    });
  }
});

it("lists a method that two object names could own under the longer one", () => {
  const { exports, read } = library([
    { name: "ffi_app_uniffi_contract_version", bytes: x86Return32(26) },
    { name: "uniffi_app_fn_free_engine" },
    { name: "uniffi_app_fn_free_engine_session" },
    { name: "uniffi_app_fn_method_engine_session_open" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(
    decoded.namespaces[0]?.objects.map(({ name, methods }) => [
      name,
      methods.map(({ name: method }) => method),
    ]),
  ).toEqual([
    ["engine", []],
    ["engine_session", ["open"]],
  ]);
  expect(decoded.coverage.status).toBe("partial");
  expect(decoded.limitations).toEqual([
    "1 method(s) or constructor(s) start with more than one object name; each is listed under the longest, which the symbol names alone cannot confirm.",
  ]);
});

it("marks unreadable metadata and a partial export table as partial", () => {
  const { exports, read } = library([
    { name: "ffi_app_uniffi_contract_version", bytes: x86Return32(26) },
    // A NAMESPACE symbol whose bytes are not mapped.
    { name: "UNIFFI_META_NAMESPACE_APP" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20, [
    "1 export name could not be read.",
  ]);
  expect(decoded.coverage.status).toBe("partial");
  expect(decoded.limitations).toEqual([
    "1 UNIFFI_META buffer(s) could not be read or decoded where their symbols point.",
    "The export table was read in part: 1 export name could not be read.",
  ]);
});

it("reads a constant whose body ends at its mapping's end", () => {
  // SizeOfHeaders is 0x400: a six-byte body at 0x3fa ends with the mapping.
  const image = peExportImage({
    functions: [{ rva: 0x3fa }],
    names: [{ name: "ffi_app_uniffi_contract_version", index: 0 }],
  });
  x86Return32(26).copy(image, 0x3fa);
  const decoded = readUniffiLibrary(
    image,
    { path: "/x/app.dll", sha256: "0".repeat(64), bytes: image.length },
    {
      max_entries: 16,
      max_structure_bytes: 1 << 20,
      max_text_bytes: 1 << 20,
    },
  );
  expect(decoded.namespaces).toMatchObject([
    { name: "app", contract_version: 26 },
  ]);
});

it("groups many namespaces and objects in linear time", () => {
  const rows = Array.from({ length: 20_000 }, (_, index) => [
    { name: `ffi_n${String(index)}_uniffi_contract_version` },
    { name: `uniffi_n${String(index)}_fn_free_o` },
    { name: `uniffi_n${String(index)}_fn_method_o_run` },
  ]).flat();
  const { exports, read } = library(rows);
  const started = performance.now();
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 64 << 20);
  expect(decoded.namespaces).toHaveLength(20_000);
  expect(decoded.namespaces[0]?.objects[0]?.methods[0]?.name).toBe("run");
  expect(performance.now() - started).toBeLessThan(10_000);
});

it("matches long underscore-heavy names in time linear in their length", () => {
  const long = "A_".repeat(2_000);
  const rows = [
    { name: "ffi_app_uniffi_contract_version", bytes: x86Return32(26) },
    ...Array.from({ length: 1_000 }, (_, index) => ({
      name: `UNIFFI_META_${long}${String(index)}`,
    })),
    ...Array.from({ length: 1_000 }, (_, index) => ({
      name: `uniffi_app_fn_method_${"o_".repeat(2_000)}${String(index)}`,
    })),
  ];
  const { exports, read } = library(rows);
  const started = performance.now();
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 64 << 20);
  expect(decoded.namespaces[0]?.unclassified_symbols).toHaveLength(1_000);
  expect(performance.now() - started).toBeLessThan(10_000);
});

it("reads constants from a 32-bit x86 library", () => {
  const image = peExportImage({
    bits: 32,
    functions: [{ rva: 0x3fa }],
    names: [{ name: "ffi_app_uniffi_contract_version", index: 0 }],
  });
  x86Return32(26).copy(image, 0x3fa);
  const decoded = readUniffiLibrary(
    image,
    { path: "/x/app.dll", sha256: "0".repeat(64), bytes: image.length },
    { max_entries: 16, max_structure_bytes: 1 << 20, max_text_bytes: 1 << 20 },
  );
  expect(decoded.architecture).toBe("386");
  expect(decoded.namespaces[0]?.contract_version).toBe(26);
});

it("keeps a namespace's functions when another namespace ends in _fn", () => {
  const { exports, read } = library([
    { name: "ffi_app_uniffi_contract_version", bytes: x86Return32(26) },
    { name: "ffi_app_fn_uniffi_contract_version", bytes: x86Return32(26) },
    { name: "uniffi_app_fn_func_version" },
    { name: "uniffi_app_fn_fn_func_build" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(
    decoded.namespaces.map(({ name, functions, unclassified_symbols }) => [
      name,
      functions.map(({ name: function_ }) => function_),
      unclassified_symbols,
    ]),
  ).toEqual([
    ["app", ["version"], []],
    ["app_fn", ["build"], []],
  ]);
});

it("carries the export reader's issues when its table is partial", () => {
  const image = peExportImage({
    functions: [{ rva: 0x3fa }, { rva: 0x3f0 }],
    names: [
      { name: "ffi_app_uniffi_contract_version", index: 0 },
      { name: "uniffi_app_fn_func_version", index: 1 },
    ],
    nameRvaOverride: { position: 1, rva: 0x7fff_0000 },
  });
  x86Return32(26).copy(image, 0x3fa);
  const decoded = readUniffiLibrary(
    image,
    { path: "/x/app.dll", sha256: "0".repeat(64), bytes: image.length },
    { max_entries: 16, max_structure_bytes: 1 << 20, max_text_bytes: 1 << 20 },
  );
  expect(decoded.coverage.status).toBe("partial");
  expect(decoded.limitations).toEqual([
    expect.stringMatching(
      /^The export table was read in part: name_unreadable: /u,
    ),
  ]);
});

it("finds the shaped namespace among any number of longer matches", () => {
  // `app` plus five longer namespaces that also prefix `uniffi_app_fn_...`.
  const longer = [
    "app_fn",
    "app_fn_func",
    "app_fn_func_a",
    "app_fn_func_a_b",
    "app_fn_func_a_b_c",
  ];
  const { exports, read } = library([
    { name: "ffi_app_uniffi_contract_version", bytes: x86Return32(26) },
    ...longer.map((name) => ({
      name: `ffi_${name}_uniffi_contract_version`,
      bytes: x86Return32(26),
    })),
    { name: "uniffi_app_fn_func_a_b_c_d" },
  ]);
  const decoded = decodeUniffiLibrary(exports, read, "amd64", 1 << 20);
  expect(
    decoded.namespaces.find(({ name }) => name === "app")?.functions,
  ).toMatchObject([{ name: "a_b_c_d" }]);
});
