import { expect, it } from "vitest";

import {
  createElfFixture,
  createIl2cppBinaryFixture,
  FIXTURE_BINARY_BASE,
  FIXTURE_METHOD_ADDRESSES,
} from "../../fixtures/il2cpp/binary.js";
import { createLinkedIl2cppMetadataFixture } from "../../fixtures/il2cpp/metadata.js";
import {
  linkIl2cppBinary,
  readIl2cppMetadataForLinking,
} from "../../fixtures/il2cpp/readers.js";

const { metadata, link: facts } = readIl2cppMetadataForLinking(
  createLinkedIl2cppMetadataFixture().bytes,
);
const link = (bytes: Buffer) => linkIl2cppBinary(bytes, metadata, facts);
const DEFINED = FIXTURE_BINARY_BASE + 0xe00n;
const IMPORTED = { value: 0n, section: 0 };

it.each([
  [183, "defined", { value: DEFINED }],
  [62, "defined", { value: DEFINED }],
  [183, "imported", IMPORTED],
  [62, "imported", IMPORTED],
] as const)(
  "links past ABS64, GLOB_DAT and JUMP_SLOT records on machine %d (%s symbol)",
  (machine, _symbol, symbolDefinition) => {
    const kinds = machine === 183 ? [257, 1025, 1026] : [1, 6, 7];
    const bytes = createElfFixture(createIl2cppBinaryFixture(), {
      machine,
      symbolDefinition,
      unresolvedRelocations: kinds.flatMap((kind, group) =>
        [0, 8, 16].map((slot) => ({
          offset: 0xe00 + group * 0x20 + slot,
          kind,
        })),
      ),
    });
    expect(link(bytes).method_addresses.map(({ address }) => address)).toEqual(
      FIXTURE_METHOD_ADDRESSES.map((value) =>
        typeof value === "bigint" ? `0x${value.toString(16)}` : null,
      ),
    );
  },
);

const linkWithSymbol = (
  image: Buffer,
  value: bigint,
  kind: number,
  offsets: readonly number[],
) =>
  link(
    createElfFixture(image, {
      symbolDefinition: { value, section: 0 },
      unresolvedRelocations: offsets.map((offset) => ({ offset, kind })),
    }),
  );

it.each([
  {
    name: "CodeRegistration module array",
    fixture: { duplicateCodeRegistration: true },
    pointerOffset: 0x688,
    ambiguity: "A possible CodeRegistration has an unresolved module array",
  },
  {
    name: "MetadataRegistration type table",
    fixture: { duplicateMetadataRegistration: true },
    pointerOffset: 0x8b8,
    ambiguity:
      "A possible MetadataRegistration has unresolved candidate fields",
  },
])(
  "rules out a competing $name only when its pointer is imported",
  ({ fixture, pointerOffset, ambiguity }) => {
    const image = createIl2cppBinaryFixture(fixture);
    image.writeBigUInt64LE(0n, pointerOffset);
    expect(linkWithSymbol(image, 0n, 1025, [pointerOffset])).toMatchObject({
      code_gen_modules_field: FIXTURE_BINARY_BASE + 0x600n,
      types_field: FIXTURE_BINARY_BASE + 0x830n,
    });
    expect(() => linkWithSymbol(image, DEFINED, 1025, [pointerOffset])).toThrow(
      ambiguity,
    );
  },
);

it("discards a MetadataRegistration candidate whose count fields are imported relocations", () => {
  const image = createIl2cppBinaryFixture({
    duplicateMetadataRegistration: true,
  });
  const counts = [0x8d0, 0x8e0];
  expect(linkWithSymbol(image, 0n, 257, counts).types_field).toBe(
    FIXTURE_BINARY_BASE + 0x830n,
  );
  const ambiguity =
    "A possible MetadataRegistration has unresolved candidate fields";
  expect(() => linkWithSymbol(image, 0n, 257, counts.slice(0, 1))).toThrow(
    ambiguity,
  );
  expect(() => linkWithSymbol(image, DEFINED, 257, counts)).toThrow(ambiguity);
});
