import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { readMachoFileUuidEntries } from "./DebugCompanionAdmission.js";

type Cpu = readonly [type: number, subtype: number];
const X86_64: Cpu = [0x01000007, 3];
const ARM64: Cpu = [0x0100000c, 0];
const FIRST = "11111111-1111-1111-1111-111111111111";
const SECOND = "A1B2C3D4-E5F6-0789-ABCD-EF0123456789";

const words = (values: readonly number[], littleEndian = true) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) =>
    littleEndian
      ? bytes.writeUInt32LE(value >>> 0, index * 4)
      : bytes.writeUInt32BE(value >>> 0, index * 4),
  );
  return bytes;
};
const uuidCommand = (uuid: string, littleEndian = true) =>
  Buffer.concat([
    words([0x1b, 24], littleEndian),
    Buffer.from(uuid.replaceAll("-", ""), "hex"),
  ]);
const opaqueCommand = (size: number) =>
  Buffer.concat([words([0x29, size]), Buffer.alloc(size - 8)]);

const thin = (
  commands: readonly Buffer[],
  { cpu = X86_64, wide = true, littleEndian = true } = {},
) => {
  const body = Buffer.concat(commands);
  const header = [
    wide ? 0xfeedfacf : 0xfeedface,
    ...cpu,
    2,
    commands.length,
    body.length,
    0,
    ...(wide ? [0] : []),
  ];
  return Buffer.concat([words(header, littleEndian), body]);
};

interface Slice {
  readonly bytes: Buffer;
  readonly cpu?: Cpu;
  readonly offset?: number;
  readonly size?: number;
  readonly alignment?: number;
}
const fat = (
  slices: readonly Slice[],
  { littleEndian = false, wide = false } = {},
) => {
  let end = 8 + slices.length * (wide ? 32 : 20);
  const placed = slices.map(({ offset = end, ...slice }) => {
    end = offset + slice.bytes.length;
    return {
      cpu: X86_64,
      size: slice.bytes.length,
      alignment: 0,
      ...slice,
      offset,
    };
  });
  const long = (value: number) => (littleEndian ? [value, 0] : [0, value]);
  const table = placed.flatMap(({ cpu, offset, size, alignment }) =>
    wide
      ? [...cpu, ...long(offset), ...long(size), alignment, 0]
      : [...cpu, offset, size, alignment],
  );
  const header = words(
    [wide ? 0xcafebabf : 0xcafebabe, slices.length, ...table],
    littleEndian,
  );
  const container = Buffer.alloc(Math.max(header.length, end));
  for (const { bytes, offset } of placed) bytes.copy(container, offset);
  header.copy(container);
  return container;
};

const readUuids = async (bytes: Buffer) => {
  const path = join(await createTestTempDirectory("rea-macho-uuid-"), "image");
  await writeFile(path, bytes);
  const handle = await open(path, "r");
  try {
    return await readMachoFileUuidEntries(handle, bytes.length);
  } finally {
    await handle.close();
  }
};
const thinUuid = (uuid: string) => ({ bytes: thin([uuidCommand(uuid)]) });
const entry = ([cpuType, cpuSubtypeBase]: Cpu, uuid: string | null) => ({
  cpuType,
  cpuSubtypeBase,
  uuid,
});

it.each([
  [
    "a thin image",
    thin([uuidCommand(SECOND)], { cpu: ARM64 }),
    [ARM64, SECOND],
  ],
  [
    "a big-endian thin image",
    thin([uuidCommand(SECOND, false)], { littleEndian: false }),
    [X86_64, SECOND],
  ],
  [
    "a UUID after a 64 KiB command table",
    thin([
      ...Array.from({ length: 5121 }, () => opaqueCommand(16)),
      uuidCommand(SECOND),
    ]),
    [X86_64, SECOND],
  ],
  [
    "a 32-bit image with no commands",
    thin([], { wide: false }),
    [X86_64, null],
  ],
  [
    "a UUID command past the declared table",
    Buffer.concat([thin([opaqueCommand(8)]), uuidCommand(SECOND)]),
    [X86_64, null],
  ],
] as const)("reads %s", async (_name, bytes, [cpu, uuid]) => {
  expect(await readUuids(bytes)).toEqual({
    ok: true,
    value: [entry(cpu, uuid)],
  });
});

it.each([
  [{ littleEndian: false, wide: false }, 48],
  [{ littleEndian: true, wide: false }, 48],
  [{ littleEndian: true, wide: true }, 72],
])("reads universal slices in table order: %o", async (layout, offset) => {
  const slices = [thinUuid(SECOND), thinUuid(FIRST)];
  expect(await readUuids(fat(slices, layout))).toEqual({
    ok: true,
    value: [
      { ...entry(X86_64, SECOND), slice: { offset, size: 56 } },
      { ...entry(X86_64, FIRST), slice: { offset: offset + 56, size: 56 } },
    ],
  });
});

const twice = thin([uuidCommand(FIRST), uuidCommand(FIRST)]);
it.each([
  ["a short magic", Buffer.alloc(4), "malformed", "magic", 0, "not a Mach-O"],
  [
    "a short header",
    Buffer.concat([words([0xfeedfacf]), Buffer.alloc(8)]),
    "truncated",
    "mach_header",
    0,
    "truncated",
  ],
  ["two UUIDs", twice, "malformed", "LC_UUID", 56, "more than one LC_UUID"],
  [
    "two UUIDs in a slice",
    fat([{ bytes: twice }]),
    "malformed",
    "LC_UUID",
    84,
    "more than one LC_UUID",
  ],
  [
    "a UUID command too short to hold a UUID",
    thin([Buffer.concat([words([0x1b, 16]), Buffer.alloc(8)])]),
    "malformed",
    "LC_UUID",
    32,
    "LC_UUID load command is truncated",
  ],
  [
    "a command table past the end of the file",
    thin([uuidCommand(FIRST)]).subarray(0, 48),
    "truncated",
    "sizeofcmds",
    32,
    "",
  ],
  [
    "an unaligned 64-bit command",
    thin([opaqueCommand(12), uuidCommand(FIRST)]),
    "malformed",
    "load_command",
    32,
    "invalid cmdsize",
  ],
  [
    "an unaligned 32-bit command",
    thin([opaqueCommand(10), uuidCommand(FIRST)], { wide: false }),
    "malformed",
    "load_command",
    28,
    "invalid cmdsize",
  ],
  [
    "a one-byte slice",
    fat([{ bytes: Buffer.alloc(1) }]),
    "truncated",
    "magic",
    28,
    "truncated",
  ],
  [
    "a slice past the end of the file",
    fat([{ bytes: Buffer.alloc(0), offset: 28, size: 0x1000 }]),
    "truncated",
    "fat_arch",
    28,
    "",
  ],
  [
    "a slice over the universal table",
    fat([{ ...thinUuid(FIRST), offset: 8 }]),
    "malformed",
    "fat_arch",
    8,
    "invalid slice range",
  ],
  [
    "overlapping slices",
    fat([
      { ...thinUuid(FIRST), offset: 48 },
      { ...thinUuid(FIRST), cpu: ARM64, offset: 64 },
    ]),
    "malformed",
    "fat_arch",
    64,
    "overlapping slice ranges",
  ],
  [
    "a slice over both the table and the end of the file",
    fat([{ bytes: Buffer.alloc(0), offset: 8, size: 4096 }]),
    "malformed",
    "fat_arch",
    8,
    "invalid slice range",
  ],
  [
    "an unsupported alignment",
    fat([{ ...thinUuid(FIRST), alignment: 53 }]),
    "unsupported",
    "fat_arch",
    28,
    "alignment exponent 53 is unsupported",
  ],
  [
    "a misaligned slice",
    fat([{ ...thinUuid(FIRST), offset: 33, alignment: 4 }]),
    "malformed",
    "fat_arch",
    33,
    "not aligned",
  ],
  [
    "a slice with another CPU type",
    fat([{ ...thinUuid(FIRST), cpu: ARM64 }]),
    "malformed",
    "fat_arch",
    28,
    "CPU type/subtype disagrees",
  ],
  [
    "a slice with another CPU subtype",
    fat([{ ...thinUuid(FIRST), cpu: [X86_64[0], 8] }]),
    "malformed",
    "fat_arch",
    28,
    "CPU type/subtype disagrees",
  ],
  [
    "a 4-byte universal header",
    Buffer.from("cafebabe", "hex"),
    "truncated",
    "fat_header",
    null,
    "FAT header is truncated",
  ],
  [
    "a 6-byte universal header",
    Buffer.from("cafebabe0001", "hex"),
    "truncated",
    "fat_header",
    null,
    "FAT header is truncated",
  ],
] as const)(
  "refuses %s with its location",
  async (_name, bytes, kind, field, offset, reason) => {
    const failed = await readUuids(bytes);
    expect(failed).toMatchObject({
      ok: false,
      error: {
        kind: "invalid-image",
        reason: expect.stringContaining(reason),
        diagnostics: {
          parse_failure: {
            format: "mach-o",
            kind,
            field,
            ...(offset === null ? {} : { offset }),
          },
        },
        cause: expect.any(ParseFailureError),
      },
    });
    if (!failed.ok) expect(failed.error.parseFailure).toBe(failed.error.cause);
    if (!failed.ok && kind !== "truncated") {
      expect(failed.error.parseFailure?.failure).not.toHaveProperty("extent");
      expect(failed.error.diagnostics?.parse_failure).not.toHaveProperty(
        "available_bytes",
      );
    }
  },
);

it.each([
  ["thin header", thin([]).subarray(0, 12), "mach_header", 0, 12, 32],
  ["slice magic", fat([{ bytes: Buffer.alloc(1) }]), "magic", 28, 1, 4],
  [
    "slice header",
    fat([{ bytes: thin([]).subarray(0, 31) }]),
    "mach_header",
    28,
    31,
    32,
  ],
  [
    "slice table",
    fat([
      { bytes: thin([uuidCommand(FIRST)]).subarray(0, 48) },
      thinUuid(SECOND),
    ]),
    "sizeofcmds",
    80,
    16,
    24,
  ],
  [
    "slice range",
    fat([{ bytes: Buffer.alloc(8), size: 56 }]),
    "fat_arch",
    28,
    8,
    56,
  ],
] as const)(
  "reports byte bounds for a truncated %s in UUID admission",
  async (_label, bytes, field, offset, availableBytes, requiredBytes) => {
    expect(await readUuids(bytes)).toMatchObject({
      ok: false,
      error: {
        parseFailure: {
          failure: {
            kind: "truncated",
            field,
            offset,
            extent: { availableBytes, requiredBytes },
          },
        },
        diagnostics: {
          parse_failure: {
            field,
            offset,
            available_bytes: availableBytes,
            required_bytes: requiredBytes,
          },
        },
      },
    });
  },
);
