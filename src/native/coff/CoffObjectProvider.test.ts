import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { CoffObjectService } from "../../application/binaryDiagnostics/CoffObjectService.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import { parseEvidence } from "../../domain/evidence.js";
import { err } from "../../domain/result.js";
import { decodePrimarySymbol } from "../../domain/coff/coffObject.js";
import {
  inspectCoffObjectInputSchema,
  type CoffObject,
} from "../../domain/native/coffObject.js";
import {
  coffFile,
  sectionDefinitionAux,
  type CoffFixtureOptions,
} from "./CoffObject.fixture.js";
import { CoffObjectProvider } from "./CoffObjectProvider.js";

const inspect = async (bytes: Buffer, input: Record<string, unknown> = {}) => {
  const root = await createTestTempDirectory("rea-coff-");
  const path = join(root, "a.obj");
  await writeFile(path, bytes);
  const provider = new CoffObjectProvider();
  try {
    return await provider.inspect(
      inspectCoffObjectInputSchema.parse({ path, ...input }),
    );
  } finally {
    await provider.close();
  }
};

const report = async (
  ...args: Parameters<typeof inspect>
): Promise<CoffObject> => {
  const result = await inspect(...args);
  if (!result.ok) throw result.error;
  return result.value;
};

const refusal = async (...args: Parameters<typeof inspect>) => {
  const result = await inspect(...args);
  if (result.ok) throw new Error("Expected a refusal");
  return result.error;
};

const COMDAT = 0x60501020;
const LONG = "a_symbol_name_longer_than_eight";

const linked: CoffFixtureOptions = {
  sections: [
    { name: ".text", data: Buffer.from([0x90, 0xc3]) },
    {
      name: ".text$mn_long_section_name",
      data: Buffer.from([0xc3]),
      characteristics: COMDAT,
      relocations: [
        { address: 4, symbol: 2, type: 4 },
        { address: 9, symbol: 1, type: 3 },
      ],
    },
  ],
  symbols: [
    {
      name: ".text",
      section: 1,
      storageClass: 3,
      aux: [sectionDefinitionAux({ length: 2 })],
    },
    {
      name: ".text$mn",
      section: 2,
      storageClass: 3,
      aux: [sectionDefinitionAux({ length: 1, relocations: 2, selection: 2 })],
    },
    { name: LONG, section: 2, type: 0x20 },
    { name: "ext", section: 0 },
  ],
};

describe("COFF object inspection", () => {
  it("reports the header and counts for every view", async () => {
    const value = await report(coffFile(linked), { limit: 0 });
    expect(value.header).toMatchObject({
      machine: { value: 0x8664, name: "amd64" },
      section_count: 2,
      symbol_count: 6,
    });
    expect(value.coverage).toEqual({
      sections: { status: "complete", total: 2 },
      symbols: { status: "complete", total: 4, slots: 6 },
      relocations: { status: "complete", total: 2 },
    });
    expect(value.sections).toEqual([]);
  });

  it("lists sections with long names and COMDAT selection", async () => {
    const value = await report(coffFile(linked));
    expect(value.sections.map((row) => row.name)).toEqual([
      { text: ".text" },
      { text: ".text$mn_long_section_name" },
    ]);
    expect(value.sections[1]?.comdat).toMatchObject({
      selection: 2,
      selection_name: "any",
    });
    expect(value.sections[1]?.relocation_count).toBe(2);
  });

  it("pages symbols across auxiliary records using primary ordinals", async () => {
    const first = await report(coffFile(linked), { view: "symbols", limit: 2 });
    expect(first.symbols.map((row) => row.index)).toEqual([0, 2]);
    expect(first.page).toMatchObject({ total: 4, returned: 2, next_offset: 2 });
    const second = await report(coffFile(linked), {
      view: "symbols",
      offset: 2,
      limit: 5,
    });
    expect(second.symbols.map((row) => [row.index, row.name])).toEqual([
      [4, { text: LONG }],
      [5, { text: "ext" }],
    ]);
    expect(second.page.next_offset).toBeNull();
  });

  it("names relocations for the object's machine", async () => {
    const value = await report(coffFile(linked), { view: "relocations" });
    expect(value.relocations).toEqual([
      expect.objectContaining({
        section_index: 2,
        address: 4,
        symbol_index: 2,
        type_name: "IMAGE_REL_AMD64_REL32",
      }),
      expect.objectContaining({ symbol_index: 1, type: 3 }),
    ]);
  });

  it("refuses a name budget smaller than the page needs", async () => {
    const error = await refusal(coffFile(linked), {
      view: "symbols",
      max_text_bytes: 4,
    });
    expect(error).toMatchObject({
      reportedLimits: { boundary: "max_text_bytes", maximum: 4, required: 5 },
    });
  });

  it("decodes a relocation overflow count", async () => {
    const relocations = Array.from({ length: 3 }, (_, at) => ({
      address: at,
      symbol: 0,
      type: 4,
    }));
    const bytes = coffFile({
      sections: [
        {
          name: ".text",
          characteristics: CODE_OVERFLOW,
          relocationCount: 0xffff,
          relocations: [{ address: 4, symbol: 0, type: 0 }, ...relocations],
        },
      ],
      symbols: [{ name: "s", section: 1 }],
    });
    bytes.writeUInt32LE(4, 20 + 40 + 0);
    const value = await report(bytes, { view: "relocations" });
    expect(value.coverage.relocations.total).toBe(3);
    expect(value.relocations).toHaveLength(3);
    expect((await report(bytes)).sections[0]?.relocation_count).toBe(3);
  });
});

const CODE_OVERFLOW = 0x60000020 | 0x01000000;

describe("COFF whole-object checks", () => {
  const badRelocation = coffFile({
    sections: [
      {
        data: Buffer.from([1]),
        relocations: [{ address: 0, symbol: 40, type: 4 }],
      },
    ],
    symbols: [{ name: "x", section: 1 }],
  });
  const badName = coffFile(linked);
  badName.writeUInt32LE(9999, badName.readUInt32LE(8) + 4 * 18 + 4);

  it.each([
    ["a relocation outside the returned page", badRelocation],
    ["a symbol name outside the returned page", badName],
  ])("refuses %s", async (_name, bytes) => {
    for (const input of [{ limit: 0 }, { view: "sections" }])
      expect(await refusal(bytes, input)).toMatchObject({
        failure: { kind: "malformed", format: "coff" },
      });
  });

  it("refuses a relocation count with no table pointer", async () => {
    const bytes = coffFile();
    bytes.writeUInt16LE(1, 20 + 32);
    expect(await refusal(bytes)).toMatchObject({
      failure: { kind: "malformed", field: "relocation pointer" },
    });
  });

  it("decodes a function symbol and its definition record", async () => {
    const aux = Buffer.alloc(18);
    aux.writeUInt32LE(7, 4);
    const value = await report(
      coffFile({
        symbols: [{ name: "f", section: 1, type: 0x20, aux: [aux] }],
      }),
      { view: "symbols" },
    );
    expect(value.symbols[0]).toMatchObject({
      base_type: 0,
      derived_type: 2,
      is_function: true,
      aux: [{ kind: "function_definition", total_size: 7 }],
    });
  });

  it("charges file-name records against the name allowance", async () => {
    const bytes = coffFile({
      symbols: [
        {
          name: ".file",
          section: -2,
          storageClass: 103,
          aux: [Buffer.from("a_long_file_name.c")],
        },
      ],
    });
    expect(
      await refusal(bytes, { view: "symbols", max_text_bytes: 6 }),
    ).toMatchObject({ reportedLimits: { boundary: "max_text_bytes" } });
  });
});

describe("COFF object refusals", () => {
  const cases: readonly [string, Buffer, string][] = [
    ["a truncated header", Buffer.alloc(10), "truncated"],
    [
      "an unknown machine",
      Object.assign(coffFile(), { 0: 0x34, 1: 0x12 }),
      "unsupported",
    ],
    [
      "a big object",
      Buffer.concat([
        Buffer.from([0, 0, 0xff, 0xff, 2, 0, 0x64, 0x86]),
        Buffer.alloc(4),
        Buffer.from(
          "c7a1baf70ecfb04d9f8d48a23c8bb0d6"
            .replace(/(..)/gu, "$1 ")
            .trim()
            .split(" ")
            .map((byte) => parseInt(byte, 16)),
        ),
        Buffer.alloc(16),
      ]),
      "unsupported",
    ],
    [
      "a section table past the file",
      Object.assign(coffFile(), { 2: 200 }),
      "truncated",
    ],
    [
      "a symbol table past the file",
      coffFile({ ...linked, symbolCount: 5000 }),
      "truncated",
    ],
    [
      "a string table size past the file",
      coffFile({ ...linked, stringTableSize: 5000 }),
      "truncated",
    ],
    [
      "a string table size under four",
      coffFile({ ...linked, stringTableSize: 2 }),
      "malformed",
    ],
    [
      "a symbol in a section that does not exist",
      coffFile({ symbols: [{ name: "x", section: 9 }] }),
      "malformed",
    ],
    [
      "a relocation naming a missing symbol",
      coffFile({
        sections: [
          {
            data: Buffer.from([1]),
            relocations: [{ address: 0, symbol: 40, type: 4 }],
          },
        ],
        symbols: [{ name: "x", section: 1 }],
      }),
      "malformed",
    ],
  ];

  it.each(cases)("refuses %s", async (_name, bytes, kind) => {
    const error = await refusal(bytes, { view: "relocations" });
    expect(error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind, format: "coff" },
    });
  });

  it("refuses section data that overlaps the symbol table", async () => {
    const bytes = coffFile(linked);
    bytes.writeUInt32LE(bytes.readUInt32LE(8) + 18, 20 + 20);
    const error = await refusal(bytes);
    expect(error).toMatchObject({
      failure: { kind: "malformed", format: "coff" },
    });
  });
});

describe("COFF edge encodings", () => {
  it("reads high section numbers unsigned and keeps the reserved values", () => {
    const slot = Buffer.alloc(18);
    slot.writeUInt16LE(0x8000, 12);
    expect(decodePrimarySymbol(slot).sectionNumber).toBe(0x8000);
    slot.writeUInt16LE(0xffff, 12);
    expect(decodePrimarySymbol(slot).sectionNumber).toBe(-1);
    slot.writeUInt16LE(0xfffe, 12);
    expect(decodePrimarySymbol(slot).sectionNumber).toBe(-2);
  });

  it("does not read a PAIR relocation's displacement as a symbol index", async () => {
    const value = await report(
      coffFile({
        sections: [
          {
            data: Buffer.alloc(8),
            relocations: [{ address: 0, symbol: 500, type: 0x0f }],
          },
        ],
      }),
      { view: "relocations" },
    );
    expect(value.relocations).toMatchObject([
      { symbol_index: 500, type_name: "IMAGE_REL_AMD64_PAIR" },
    ]);
  });

  it("refuses initialized section bytes with no raw data pointer", async () => {
    const bytes = coffFile();
    bytes.writeUInt32LE(0, 40);
    expect(await refusal(bytes)).toBeInstanceOf(Error);
  });
});

describe("COFF legacy alignment", () => {
  it("reads IMAGE_SCN_TYPE_NO_PAD as one-byte alignment", async () => {
    const value = await report(
      coffFile({
        sections: [{ data: Buffer.alloc(4), characteristics: 0x48 }],
      }),
    );
    expect(value.sections).toMatchObject([{ alignment: 1 }]);
  });
});

describe("COFF no-op relocations", () => {
  it("accepts an ABSOLUTE relocation in an object with no symbols", async () => {
    const value = await report(
      coffFile({
        sections: [
          {
            data: Buffer.alloc(8),
            relocations: [{ address: 0, symbol: 0, type: 0 }],
          },
        ],
      }),
      { view: "relocations" },
    );
    expect(value.relocations).toMatchObject([
      { type_name: "IMAGE_REL_AMD64_ABSOLUTE" },
    ]);
  });
});

describe("COFF no-op relocations on machines without relocation names", () => {
  const relocated = (machine: number, symbol: number, type: number) =>
    coffFile({
      machine,
      sections: [
        {
          data: Buffer.alloc(8),
          relocations: [{ address: 0, symbol, type }],
        },
      ],
    });

  it.each([
    ["r4000 absolute", 0x166, 0, 0x0],
    ["r4000 pair", 0x166, 500, 0x25],
    ["powerpc pair", 0x1f0, 500, 0x12],
    ["sh4 pair", 0x1a6, 500, 0x18],
    ["ia64 addend", 0x200, 500, 0x1f],
  ])("accepts %s without a symbol", async (_name, machine, symbol, type) => {
    const value = await report(relocated(machine, symbol, type), {
      view: "relocations",
    });
    expect(value.relocations).toMatchObject([{ symbol_index: symbol, type }]);
  });

  it.each([
    ["r4000", 0x166, 0x2],
    ["riscv64", 0x5064, 0x0],
  ])("still refuses a symbol reference on %s", async (_name, machine, type) => {
    expect(await refusal(relocated(machine, 500, type))).toBeInstanceOf(Error);
  });
});

describe("completed reports", () => {
  it("keeps Evidence for a report carried by a late failure", async () => {
    const completed = await report(coffFile());
    const controller = new AbortController();
    controller.abort("late cancellation");
    const service = new CoffObjectService({
      identity: new CoffObjectProvider().identity,
      inspect: () =>
        Promise.resolve(
          err(
            cancelledBy("inspect_coff_object", controller.signal, {
              partialObservation: completed,
            }),
          ),
        ),
    });
    const result = await service.inspect({ path: completed.artifact.path });
    if (result.ok) throw new Error("Expected the carried failure");
    expect(
      parseEvidence(result.error.partialObservation).normalized_result,
    ).toEqual(completed);
  });
});
