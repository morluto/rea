import { expect, it, vi } from "vitest";
import { javaClassFileWithOverloads } from "../../../tests/fixtures/javaClassFile.js";
import { jvmDebugClass } from "../../../tests/fixtures/jvmDebugClass.js";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  parseJvmClassMetadata,
  readJvmClassDebugMetadataSteps,
} from "./jvmClassFile.js";
import { isLegalFieldDescriptor } from "./jvmDebugDescriptors.js";
import type { JvmDebugMetadataOptions } from "./jvmDebugMetadata.js";
import * as modifiedUtf8 from "./jvmModifiedUtf8.js";

const inspectSteps = (
  bytes: Uint8Array,
  overrides: Partial<JvmDebugMetadataOptions> = {},
) =>
  readJvmClassDebugMetadataSteps(bytes, {
    methodOffset: 0,
    methodLimit: 8,
    rowOffset: 0,
    rowLimit: 16,
    extensionOffset: 0,
    extensionLimit: 4,
    maxReportBytes: 4096,
    ...overrides,
  });

const inspect = (
  bytes: Uint8Array,
  overrides: Partial<JvmDebugMetadataOptions> = {},
) => {
  const result = completeSteps(inspectSteps(bytes, overrides));
  if (result === null) throw new Error("Fixture did not frame as a JVM class");
  return result;
};

it("yields during the instruction scan needed for the first local scope", () => {
  const steps = inspectSteps(
    jvmDebugClass({
      code: [...Array.from({ length: 520 }, () => 0), 0xb1],
      locals: [{ startPc: 0, length: 1, slot: 0, descriptor: "I" }],
    }),
  );
  expect(steps.next().done).toBe(false);
  const result = completeSteps(steps);
  expect(result?.methods[0]?.local_variable_table.rows).toMatchObject([
    { scope: "aligned", start_pc: 0, slot: 0 },
  ]);
});

it("keeps exact method identities, ambiguous lines and distinct locals sharing a slot", () => {
  const bytes = jvmDebugClass({
    code: [0x00, 0x00, 0xb1],
    additionalLines: [7, 8],
    locals: [
      { startPc: 0, length: 1, slot: 0, descriptor: "I" },
      { startPc: 1, length: 2, slot: 0, descriptor: "I", nameIndex: 17 },
    ],
  });
  const result = inspect(bytes);
  expect(result.class).toEqual(parseJvmClassMetadata(bytes));
  const method = result.methods[0]!;
  expect(method).toMatchObject({
    index: 0,
    name: "run",
    descriptor: "(J)V",
    state: "present",
    code_byte_length: 3,
    ambiguous_line_pcs: [0],
    reused_slots: [0],
    line_number_table: {
      declared_count: 3,
      rows: [1, 7, 8].map((line_number) => ({
        start_pc: 0,
        line_number,
        out_of_range: false,
      })),
    },
    local_variable_table: {
      coverage: "complete",
      rows: [
        { name: "x", start_pc: 0, length: 1, scope: "aligned", slot: 0 },
        { name: "next", start_pc: 1, length: 2, scope: "aligned", slot: 0 },
      ],
    },
  });
  expect(
    bytes
      .subarray(method.code_byte_offset!, method.code_byte_offset! + 3)
      .equals(Buffer.from([0x00, 0x00, 0xb1])),
  ).toBe(true);
});

it("repeats only the requested rows of an ambiguous line table", () => {
  const bytes = jvmDebugClass({ additionalLines: [7, 8] });
  const first = inspect(bytes, { rowLimit: 1 }).methods[0]!;
  expect(first.line_number_table).toMatchObject({
    coverage: "partial",
    next_row_offset: 1,
    rows: [{ line_number: 1 }],
  });
  const next = inspect(bytes, { rowOffset: 1 }).methods[0]!;
  expect(next.line_number_table).toMatchObject({
    coverage: "partial",
    row_offset: 1,
    next_row_offset: null,
    rows: [{ line_number: 7 }, { line_number: 8 }],
  });
});

it("distinguishes local scope alignment and the two-slot boundary", () => {
  const bytes = jvmDebugClass({
    code: [0x10, 0x00, 0x57, 0xb1],
    linePc: 1,
    locals: [
      { startPc: 1, length: 1, slot: 0, descriptor: "I" },
      { startPc: 2, length: 2, slot: 1, descriptor: "J" },
    ],
  });
  expect(inspect(bytes).methods[0]).toMatchObject({
    state: "malformed",
    line_number_table: { presence: "present", rows: [{ start_pc: 1 }] },
    local_variable_table: {
      presence: "malformed",
      coverage: "complete",
      rows: [
        { scope: "misaligned" },
        { scope: "aligned", descriptor: "J", slot: 1 },
      ],
    },
  });
});

it.each([
  { majorVersion: 48, nameIndex: 0, state: "present", presence: "absent" },
  { majorVersion: 48, nameIndex: 6, state: "present", presence: "absent" },
  { majorVersion: 49, nameIndex: 0, state: "malformed", presence: "malformed" },
  { majorVersion: 49, nameIndex: 6, state: "present", presence: "present" },
])(
  "interprets the type table name index $nameIndex at class version $majorVersion",
  ({ majorVersion, nameIndex, state, presence }) => {
    const bytes = jvmDebugClass({
      majorVersion,
      locals: [{ slot: 0, descriptor: "L" }],
      typedLocals: [{ slot: 0, descriptor: "L", nameIndex }],
    });
    expect(inspect(bytes).methods[0]).toMatchObject({
      state,
      local_variable_type_table: {
        presence,
        declared_count: majorVersion === 48 ? 0 : 1,
        report_budget_exhausted: false,
      },
    });
    if (majorVersion === 48) {
      expect(inspect(bytes, { maxReportBytes: 1200 }).methods[0]).toMatchObject(
        {
          state: "present",
          local_variable_type_table: {
            presence: "absent",
            report_budget_exhausted: false,
            coverage: "complete",
            rows: [],
          },
        },
      );
    }
  },
);

it("keeps a local scope aligned when a complete empty switch ends the bytecode", () => {
  const code = [
    0xa7, 0, 4, 0xb1, 0x03, 0xab, 0, 0, 0xff, 0xff, 0xff, 0xfe, 0, 0, 0, 0,
  ];
  const bytes = jvmDebugClass({
    code,
    linePc: 4,
    locals: [{ startPc: 4, length: 12, slot: 0, descriptor: "J" }],
  });
  expect(inspect(bytes).methods[0]).toMatchObject({
    state: "present",
    code_byte_length: 16,
    local_variable_table: {
      presence: "present",
      rows: [{ scope: "aligned" }],
    },
  });
});

it("decodes a shared custom attribute name once across class and code tables", () => {
  const decode = vi.spyOn(modifiedUtf8, "decodeJvmModifiedUtf8");
  try {
    const result = inspect(jvmDebugClass({ customAttribute: true }));
    expect(result.source_file.presence).toBe("present");
    expect(result.methods[0]?.state).toBe("present");
    expect(
      decode.mock.calls.filter(
        ([bytes]) => Buffer.from(bytes).toString("ascii") === "ExampleNote",
      ),
    ).toHaveLength(1);
  } finally {
    decode.mockRestore();
  }
});

it("reports exhausted row delivery without returning a nonadvancing cursor", () => {
  const bytes = jvmDebugClass({ additionalLines: [7, 8] });
  const first = inspect(bytes, { maxReportBytes: 1180 }).methods[0]!;
  expect(first.local_variable_table).toMatchObject({
    coverage: "partial",
    rows: [],
    next_row_offset: null,
    report_budget_exhausted: true,
  });
  const retry = inspect(bytes, {
    maxReportBytes: 1180,
    methodName: "run",
    descriptor: "(J)V",
    methodLimit: 1,
    rowLimit: 1,
  }).methods[0]!;
  expect(retry.local_variable_table).toMatchObject({
    coverage: "complete",
    rows: [{ slot: 0 }],
    report_budget_exhausted: false,
  });
});

it("matches a generic type row without replacing its declared local descriptor", () => {
  const row = { startPc: 0, length: 1, slot: 0, descriptor: "L" } as const;
  expect(
    inspect(jvmDebugClass({ locals: [row], typedLocals: [row] })).methods[0],
  ).toMatchObject({
    local_variable_table: {
      presence: "present",
      rows: [{ descriptor: "Ljava/util/List;" }],
    },
    local_variable_type_table: {
      presence: "present",
      rows: [{ signature: "Ljava/util/List<Ljava/lang/String;>;" }],
    },
  });
});

it.each([
  { startPc: 1, length: 1, scope: "misaligned", state: "malformed" },
  { startPc: 0, length: 1, scope: "misaligned", state: "malformed" },
  { startPc: 2, length: 2, scope: "aligned", state: "partial" },
])(
  "classifies a type row covering $length byte(s) from $startPc as $scope beside a paged local table",
  ({ startPc, length, scope, state }) => {
    const locals = [0, 2].map(
      (start) =>
        ({ startPc: start, length: 2, slot: 0, descriptor: "L" }) as const,
    );
    const bytes = jvmDebugClass({
      code: [0x10, 0x00, 0x57, 0xb1],
      locals,
      typedLocals: [{ startPc, length, slot: 0, descriptor: "L" }],
    });
    expect(inspect(bytes, { rowLimit: 1 }).methods[0]).toMatchObject({
      state,
      local_variable_table: {
        presence: "present",
        coverage: "partial",
        next_row_offset: 1,
      },
      local_variable_type_table: {
        presence: scope === "aligned" ? "present" : "malformed",
        rows: [{ start_pc: startPc, length, scope }],
      },
    });
  },
);

it.each([
  { localCount: 1, coverage: "complete", local: "present", type: "malformed" },
  { localCount: 2, coverage: "partial", local: "malformed", type: "present" },
])(
  "checks type rows against locals with $coverage local coverage",
  ({ localCount, coverage, local, type }) => {
    const bytes = jvmDebugClass({
      localCount,
      locals: [{ slot: 0, descriptor: "L" }],
      typedLocals: [{ slot: 1, descriptor: "L" }],
    });
    expect(inspect(bytes).methods[0]).toMatchObject({
      state: "malformed",
      local_variable_table: {
        declared_count: localCount,
        coverage,
        presence: local,
        next_row_offset: null,
        rows: [{ slot: 0 }],
      },
      local_variable_type_table: {
        presence: type,
        coverage: "complete",
        rows: [{ slot: 1 }],
      },
    });
  },
);

it("keeps the complete rows of a truncated table and the next framed sibling", () => {
  expect(inspect(jvmDebugClass({ lineCount: 5 })).methods[0]).toMatchObject({
    state: "malformed",
    line_number_table: {
      presence: "malformed",
      declared_count: 5,
      coverage: "partial",
      next_row_offset: null,
      rows: [{ line_number: 1 }],
    },
    local_variable_table: { presence: "present", rows: [{ slot: 0 }] },
  });
});

it("distinguishes a missing row count from a complete empty table", () => {
  expect(inspect(jvmDebugClass({ lineCount: null })).methods[0]).toMatchObject({
    line_number_table: {
      presence: "malformed",
      coverage: "partial",
      next_row_offset: null,
      rows: [],
    },
    local_variable_table: { presence: "present", coverage: "complete" },
  });
});

it("leaves debug attributes unread when an attribute name cannot be decoded", () => {
  const bytes = jvmDebugClass();
  for (const name of ["LineNumberTable", "SourceFile"]) {
    const at = bytes.indexOf(name);
    expect(at).toBeGreaterThan(0);
    bytes[at] = 0xff;
  }
  const result = inspect(bytes);
  expect(result.source_file.presence).toBe("unread");
  expect(result.source_debug_extension.presence).toBe("unread");
  expect(result.methods[0]).toMatchObject({
    state: "malformed",
    line_number_table: { presence: "unread", coverage: "partial" },
    local_variable_table: { presence: "present", rows: [{ slot: 0 }] },
  });
});

it("returns precise bounded ranges of an opaque debug extension", () => {
  const opaque = [0x53, 0x4d, 0x41, 0x50, 0x00, 0xfe];
  const bytes = jvmDebugClass({ sourceExtension: opaque });
  const first = inspect(bytes);
  expect(first.source_file).toEqual({
    presence: "present",
    name: "src/Example.java",
  });
  expect(first.source_debug_extension).toMatchObject({
    presence: "present",
    byte_length: 6,
    sha256: sha256Hex(Buffer.from(opaque)),
    range: { offset: 0, bytes_hex: "534d4150", next_offset: 4 },
  });
  expect(
    bytes
      .subarray(first.source_debug_extension.byte_offset!)
      .equals(Buffer.from(opaque)),
  ).toBe(true);
  expect(
    inspect(bytes, { extensionOffset: 4 }).source_debug_extension.range,
  ).toEqual({ offset: 4, bytes_hex: "00fe", next_offset: null });
});

it("rejects legacy descriptors whose class name begins or ends with a slash", () => {
  expect(isLegalFieldDescriptor("L/Example;", 48)).toBe(false);
  expect(isLegalFieldDescriptor("LExample/;", 48)).toBe(false);
  expect(isLegalFieldDescriptor("Lexample/Example;", 48)).toBe(true);
  const bytes = jvmDebugClass({
    majorVersion: 48,
    locals: [{ slot: 0, descriptor: "L" }],
  });
  const descriptor = "Ljava/util/List;";
  const at = bytes.indexOf(descriptor);
  expect(at).toBeGreaterThan(0);
  bytes.write("Ljava/util/Lis/;", at, "latin1");
  expect(inspect(bytes).methods[0]).toMatchObject({
    state: "malformed",
    local_variable_table: { presence: "malformed" },
  });
});

it("paginates matching method descriptors without conflating overloads", () => {
  const bytes = javaClassFileWithOverloads();
  const first = inspect(bytes, { methodName: "read", methodLimit: 1 });
  expect(first.methods.map(({ descriptor }) => descriptor)).toEqual(["()I"]);
  expect(first.coverage).toEqual({
    unreadable_class_attributes: 0,
    class_methods: 3,
    matching_methods: 2,
    unresolved_methods: 0,
    method_offset: 0,
    next_method_offset: 1,
  });
  expect(
    inspect(bytes, { methodName: "read", methodOffset: 1 }).methods,
  ).toMatchObject([{ index: 2, descriptor: "(I)I", state: "not-applicable" }]);
});
