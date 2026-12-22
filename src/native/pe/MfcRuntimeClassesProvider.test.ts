import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import {
  MFC_CODE_RVA as CODE,
  MFC_DATA_RVA as DATA,
  mfcFixtureBase,
  mfcFixtureOffset,
  mfcImportSlot,
  mfcRuntimeClassImage,
  type MfcFixtureCode,
  type MfcFixtureRecord,
} from "../../../tests/fixtures/binaryDiagnostics/mfcRuntimeClasses.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { createMfcRuntimeClassesService } from "../../composition/binaryDiagnostics/mfcRuntimeClasses.js";
import {
  inspectMfcRuntimeClassesInputSchema,
  MFC_RUNTIME_CLASS_LIMITATIONS,
  mfcRuntimeClassesSchema,
} from "../../domain/native/mfcRuntimeClasses.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import { parseMfcRuntimeClasses } from "./MfcRuntimeClassesParser.js";

const inspectBytes = async (
  bytes: Buffer,
  input: object = {},
  options?: ExecutionOptions,
) => {
  const path = join(await createTestTempDirectory("rea-mfc-"), "app.exe");
  await writeFile(path, bytes);
  const service = createMfcRuntimeClassesService();
  try {
    return await service.inspect({ path, ...input }, options);
  } finally {
    await service.close();
  }
};

const report = async (bytes: Buffer, input: object = {}) => {
  const result = await inspectBytes(bytes, input);
  if (!result.ok) throw result.error;
  return mfcRuntimeClassesSchema.parse(result.value.normalized_result);
};

const refusal = async (...request: Parameters<typeof inspectBytes>) => {
  const result = await inspectBytes(...request);
  if (result.ok) throw new Error("Expected a refusal");
  return result.error;
};

const CREATE = CODE + 0x800;
const GETTER = CODE + 0x900;
const HOP = CODE + 0xa00;
const RETURN = [0xc3];

describe.each([32, 64] as const)("MFC runtime classes in PE%i", (bits) => {
  const pointer = bits / 8;
  const va = (rva: number) =>
    `0x${(mfcFixtureBase(bits) + BigInt(rva)).toString(16)}`;
  const mfcOrdinal = mfcImportSlot(bits, "MFC42.DLL", 0);
  const shapes = (entry: number) => mfcImportSlot(bits, "SHAPES.dll", entry);
  const getThisClass = shapes(bits === 64 ? 1 : 0);
  const [loadAddress, loadValue] =
    bits === 64
      ? [
          [0x48, 0x8d, 0x05],
          [0x48, 0x8b, 0x05],
        ]
      : [[0xb8], [0xa1]];
  const returns = (at: number, record: number): MfcFixtureCode => [
    at,
    loadAddress,
    record,
    RETURN,
  ];
  const jumps = (at: number, target: number): MfcFixtureCode => [
    at,
    [0xff, 0x25],
    target,
  ];
  const root: MfcFixtureRecord = { at: DATA, name: "CObject", size: pointer };
  const child: MfcFixtureRecord = {
    at: DATA + 0x40,
    name: "CChild",
    size: 32,
    base: GETTER,
  };

  const application = () =>
    mfcRuntimeClassImage(bits, [
      root,
      { ...child, base: DATA },
      {
        at: DATA + 0x80,
        name: "CPolygon",
        size: 64,
        schema: 0x80000002,
        create: CREATE,
        base: DATA + 0xc0,
      },
      {
        at: DATA + 0xc0,
        name: "CShape",
        size: 48,
        schema: 0,
        create: CREATE,
        base: DATA,
      },
      {
        at: DATA + 0x100,
        name: "CLine",
        size: 64,
        schema: 7,
        create: CREATE,
        base: DATA + 0xc0,
      },
    ]);

  it("decodes the facts that each record stores", async () => {
    const value = await report(application());
    expect(value).toMatchObject({
      format: bits === 64 ? "pe32-plus" : "pe32",
      image_base: va(0),
      coverage: {
        status: "complete",
        classes: 5,
        serializable_classes: 3,
        unresolved_records: 0,
      },
      limitations: [MFC_RUNTIME_CLASS_LIMITATIONS.scope],
    });
    expect(value.classes).toEqual([
      {
        address: va(DATA),
        file_offset: mfcFixtureOffset(DATA),
        name: "CObject",
        name_address: va(DATA + 0x800),
        object_size: pointer,
        schema: null,
        create_object: null,
        base: null,
      },
      expect.objectContaining({ name: "CChild", create_object: null }),
      {
        address: va(DATA + 0x80),
        file_offset: mfcFixtureOffset(DATA + 0x80),
        name: "CPolygon",
        name_address: va(DATA + 0x80f),
        object_size: 64,
        schema: { number: 2, versionable: true },
        create_object: va(CREATE),
        base: { link: "direct", name: "CShape", address: va(DATA + 0xc0) },
      },
      expect.objectContaining({
        name: "CShape",
        schema: { number: 0, versionable: false },
      }),
      expect.objectContaining({ name: "CLine" }),
    ]);
  });

  it("pages the selected classes and counts every class", async () => {
    const value = await report(application(), {
      kind: "serializable",
      offset: 1,
      limit: 1,
    });
    expect(value.classes.map(({ name }) => name)).toEqual(["CShape"]);
    expect(value.page).toEqual({
      kind: "serializable",
      offset: 1,
      limit: 1,
      returned: 1,
      total: 3,
      next_offset: 2,
    });
    expect(value.coverage.classes).toBe(5);
  });

  it("finds records that share a section with code", async () => {
    const at = CODE + 0xc00;
    const value = await report(
      mfcRuntimeClassImage(bits, [
        { ...root, at },
        { ...child, base: at },
      ]),
    );
    expect(value.classes).toMatchObject([
      { name: "CObject", address: va(at) },
      { name: "CChild", base: { link: "direct", address: va(at) } },
    ]);
  });

  const inImage = { link: "getter", name: "CObject", address: va(DATA) };
  const byOrdinal = {
    link: "import",
    name: null,
    dll: "MFC42.DLL",
    symbol: null,
    ordinal: 815,
  };
  const byName = {
    link: "import",
    name: "CShapeView",
    dll: "SHAPES.dll",
    symbol: expect.stringContaining("CShapeView"),
    ordinal: null,
  };

  it.each<[string, object, ...MfcFixtureCode[]]>([
    ["a function that returns a record", inImage, returns(GETTER, DATA)],
    [
      "a jump to a function that returns a record",
      inImage,
      [GETTER, [0xe9], HOP],
      returns(HOP, DATA),
    ],
    [
      "jumps to an import thunk",
      byOrdinal,
      [GETTER, [0xe9], HOP],
      [HOP, [0xe9], CODE + 0xb00],
      jumps(CODE + 0xb00, mfcOrdinal),
    ],
    ["an imported getter", byName, jumps(GETTER, getThisClass)],
    ["an imported record", byName, [GETTER, loadValue, shapes(2), RETURN]],
    [
      "an imported record without a name",
      byOrdinal,
      [GETTER, loadValue, mfcOrdinal, RETURN],
    ],
    ...(bits === 64
      ? [
          [
            "an imported getter through a wide jump",
            byName,
            [GETTER, [0x48, 0xff, 0x25], getThisClass],
          ] as [string, object, MfcFixtureCode],
        ]
      : []),
  ])("follows %s to the base class", async (_label, base, ...code) => {
    const value = await report(mfcRuntimeClassImage(bits, [root, child], code));
    expect(value.coverage.status).toBe("complete");
    expect(value.classes[1]).toMatchObject({ name: "CChild", base });
  });

  const direct = { ...child, base: DATA };
  const rowWithAddress: MfcFixtureRecord = {
    ...direct,
    size: Number(mfcFixtureBase(bits) & 0xffffffffn) + DATA,
    schema: Number(mfcFixtureBase(bits) >> 32n),
    create: CREATE,
  };

  it.each<[string, MfcFixtureRecord]>([
    ["a name that is not an identifier", { ...direct, name: "C-Child" }],
    ["an object smaller than a pointer", { ...direct, size: pointer - 1 }],
    ["a negative object size", { ...direct, size: 0x80000010 }],
    ["undefined schema bits", { ...direct, schema: 0x10001, create: CREATE }],
    ["a schema number without a create function", { ...direct, schema: 1 }],
    ["a create function outside code", { ...direct, create: DATA }],
    ["a create function outside the image", { ...direct, create: 0x9000 }],
    ["a linked next record", { ...direct, next: DATA }],
    ["a base outside the image", { ...direct, base: 0x9000 }],
    ["a root that is not CObject", { ...root, at: child.at, name: "CChild" }],
    ["a root that can be created", { ...root, at: child.at, create: CREATE }],
    ["a root larger than CObject", { ...root, at: child.at, size: 16 }],
    ["an address as size and no base", { ...rowWithAddress, base: CREATE }],
  ])("ignores data with %s", async (_label, record) => {
    const { classes, coverage } = await report(
      mfcRuntimeClassImage(bits, [root, record]),
    );
    expect(classes.map(({ address }) => address)).toEqual([va(DATA)]);
    expect(coverage).toMatchObject({ status: "complete", classes: 1 });
  });

  it.each<[string, MfcFixtureRecord, ...MfcFixtureCode[]]>([
    ["an address where the size belongs", rowWithAddress],
    ["a base larger than itself", { ...direct, size: 32, base: DATA + 0x80 }],
    ["itself as base", child, returns(GETTER, child.at)],
    ["an ordinary function as base", child, [GETTER, [0x33, 0xc0, 0xc3]]],
    [
      "a base function that uses a record and goes on",
      child,
      [GETTER, loadAddress, DATA, [0x90]],
    ],
    ["a base function for other data", child, returns(GETTER, DATA + 8)],
    ["a base function that loops", child, [GETTER, [0xe9], GETTER]],
    [
      "a base function cut by its section end",
      { ...child, base: DATA - 5 },
      jumps(DATA - 5, mfcOrdinal),
    ],
    ["a base function outside code", { ...child, base: DATA + 0x700 }],
    ["an import that is no class getter", child, jumps(GETTER, shapes(3))],
    ["an import slot that is not filled", child, jumps(GETTER, DATA)],
    ["a jump to imported data", child, jumps(GETTER, shapes(2))],
    [
      "the address of an imported getter",
      child,
      [GETTER, loadValue, getThisClass, RETURN],
    ],
    [
      "an ordinal of another DLL",
      child,
      jumps(GETTER, mfcImportSlot(bits, "mfcshapes.dll", 0)),
    ],
  ])(
    "counts a record with %s as unresolved",
    async (_label, record, ...code) => {
      const { classes, coverage, limitations } = await report(
        mfcRuntimeClassImage(
          bits,
          [
            root,
            record,
            { ...direct, at: DATA + 0x80, name: "CBig", size: 40 },
          ],
          code,
        ),
      );
      expect(classes.map(({ name }) => name)).toEqual(["CObject", "CBig"]);
      expect(coverage).toMatchObject({
        status: "partial",
        unresolved_records: 1,
      });
      expect(limitations).toContain(MFC_RUNTIME_CLASS_LIMITATIONS.unresolved);
    },
  );

  it("keeps the other classes when the import table is above its ceiling", async () => {
    const bytes = mfcRuntimeClassImage(
      bits,
      [root, direct, { ...child, at: DATA + 0x80 }],
      [jumps(GETTER, mfcOrdinal)],
      Buffer.alloc(4097 * 20, 1),
    );
    bytes.writeUInt32LE(DATA + 0x1000, bits === 64 ? 272 : 256);
    const { classes, coverage } = await report(bytes);
    expect(classes.map(({ name }) => name)).toEqual(["CObject", "CChild"]);
    expect(coverage).toMatchObject({ unresolved_records: 1 });
  });

  it("ignores a record cut by its section end and refuses a cut file", async () => {
    const bytes = mfcRuntimeClassImage(bits, [root]);
    bytes.copy(
      bytes,
      mfcFixtureOffset(DATA + 0x1000 - 2 * pointer),
      mfcFixtureOffset(DATA),
      mfcFixtureOffset(DATA + 2 * pointer),
    );
    expect((await report(bytes)).coverage).toMatchObject({
      status: "complete",
      classes: 1,
    });
    expect(await refusal(bytes.subarray(0, -1))).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "truncated" },
    });
  });
});

describe("MFC runtime-class refusals", () => {
  const image = () =>
    mfcRuntimeClassImage(64, [
      { at: DATA, name: "CObject", size: 8 },
      { at: DATA + 0x40, name: "CShape", size: 16, base: DATA },
    ]);

  it("refuses a machine whose getter code it does not decode", async () => {
    const bytes = image();
    bytes.writeUInt16LE(0xaa64, 132);
    expect(await refusal(bytes)).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "unsupported" },
    });
  });

  it("stops a long scan as soon as it is cancelled", async () => {
    const bytes = mfcRuntimeClassImage(64, [], [], Buffer.alloc(0x100000));
    const path = "/app.exe";
    const controller = new AbortController();
    let stopped = false;
    const scan = parseMfcRuntimeClasses(
      bytes,
      { path, sha256: "0".repeat(64), bytes: bytes.length },
      inspectMfcRuntimeClassesInputSchema.parse({ path }),
      controller.signal,
    ).catch(() => {
      stopped = true;
    });
    controller.abort();
    await setImmediate();
    expect(stopped).toBe(true);
    await scan;
  });

  it("returns typed resource and cancellation failures", async () => {
    const shared = image();
    const dataSection = 272 + 15 * 8 + 40;
    shared.writeUInt32LE(0x3200, dataSection + 8);
    shared.writeUInt32LE(0x3200, dataSection + 16);
    shared.writeUInt32LE(0x400, dataSection + 20);
    for (const [bytes, input, limit] of [
      [image(), { max_file_bytes: 64 }, { required_value: image().length }],
      [shared, { max_file_bytes: 0x3600 }, { required_value: 0x4200 }],
      [image(), { max_records: 1 }, {}],
    ] as const)
      expect(await refusal(bytes, input)).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        limit: { ...limit, parameter: Object.keys(input)[0] },
      });
    expect(
      await refusal(image(), {}, { signal: AbortSignal.abort() }),
    ).toMatchObject({ _tag: "AnalysisCancelledError" });
  });
});
