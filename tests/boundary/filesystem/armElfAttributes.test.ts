import { expect, it, vi } from "vitest";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ghidraArmLanguageOverride,
  ghidraArmProfileParameters,
  ghidraArmUnsupportedReason,
} from "../../../src/ghidra/GhidraArmProfile.js";
import { readArmElfCpuArch } from "../../../src/application/ArmElfAttributes.js";
import { BinaryReader } from "../../../src/domain/binaryContainer.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const V7_ATTRIBUTES = Buffer.from([
  0x41, 0x1b, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01,
]);
const V8_ATTRIBUTES = Buffer.from([
  0x41, 0x23, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x19,
  0x00, 0x00, 0x00, 0x06, 0x0e, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x07,
  0x0c, 0x03, 0x22, 0x01, 0x24, 0x01, 0x2a, 0x01, 0x44, 0x03,
]);
const V6_ATTRIBUTES = Buffer.from([
  0x41, 0x21, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x17,
  0x00, 0x00, 0x00, 0x05, 0x6d, 0x70, 0x63, 0x6f, 0x72, 0x65, 0x00, 0x06, 0x06,
  0x08, 0x01, 0x09, 0x01, 0x0a, 0x02, 0x22, 0x00,
]);
const R5_ATTRIBUTES = Buffer.from([
  0x41, 0x28, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x1e,
  0x00, 0x00, 0x00, 0x05, 0x63, 0x6f, 0x72, 0x74, 0x65, 0x78, 0x2d, 0x72, 0x35,
  0x00, 0x06, 0x0a, 0x07, 0x52, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04, 0x22, 0x01,
  0x2c, 0x02,
]);
const SYMBOL_SCOPE_ATTRIBUTES = Buffer.from([
  0x41, 0x18, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x05,
  0x00, 0x00, 0x00, 0x03, 0x09, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x0a,
]);
const FILE_THEN_SYMBOL_ATTRIBUTES = Buffer.from([
  0x41, 0x24, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01, 0x03, 0x09, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x0a,
]);
const DUPLICATE_FILE_SCOPES_ATTRIBUTES = Buffer.from([
  0x41, 0x22, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01, 0x01, 0x07, 0x00, 0x00, 0x00, 0x06, 0x0e,
]);
const TAG_ZERO_ATTRIBUTES = Buffer.from([
  0x41, 0x18, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x0e,
  0x00, 0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02,
]);
const NOT_APPLICABLE_PROFILE_ATTRIBUTES = Buffer.from([
  0x41, 0x1b, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x00, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01,
]);
const NODEFAULTS_ATTRIBUTES = Buffer.from([
  0x41, 0x1b, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x40, 0x00, 0x08, 0x01, 0x09, 0x02,
  0x0a, 0x04,
]);
const DIV_ATTRIBUTES = Buffer.from([
  0x41, 0x1d, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x13,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01, 0x2c, 0x02,
]);
const STRING_TAG_ATTRIBUTES = Buffer.concat([
  Buffer.from([
    0x41, 0x1f, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01,
    0x15, 0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02,
    0x41,
  ]),
  Buffer.from("v6\u0000", "ascii"),
  Buffer.from([0x0a, 0x04, 0x22, 0x01]),
]);
const CONFLICTING_FILE_ATTRIBUTES = Buffer.from([
  0x41, 0x19, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x0f,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x06, 0x0e, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02,
]);
const SCOPED_CONFLICT_ATTRIBUTES = Buffer.from([
  0x41, 0x24, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01, 0x03, 0x09, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x0e,
]);
const DUAL_SUBSECTION_AGREEING_ATTRIBUTES = Buffer.from([
  0x41, 0x11, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x07,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62,
  0x69, 0x00, 0x01, 0x07, 0x00, 0x00, 0x00, 0x06, 0x0a,
]);
const DUAL_SUBSECTION_CONFLICT_ATTRIBUTES = Buffer.from([
  0x41, 0x11, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x07,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x61, 0x65, 0x61, 0x62,
  0x69, 0x00, 0x01, 0x07, 0x00, 0x00, 0x00, 0x06, 0x0e,
]);
const MALFORMED_ATTRIBUTES = Buffer.from([
  0x41, 0xff, 0xff, 0xff, 0x0f, 0x61, 0x65, 0x61, 0x62, 0x69, 0x00, 0x01, 0x11,
  0x00, 0x00, 0x00, 0x06, 0x0a, 0x07, 0x41, 0x08, 0x01, 0x09, 0x02, 0x0a, 0x04,
  0x22, 0x01,
]);

const SECTION_TABLE_OFFSET = 128;
const ATTRIBUTES_OFFSET = 8192;

const armFixture = (
  attributes: Buffer | null,
  options: {
    headerSize?: number;
    truncatedTable?: boolean;
    stride?: number;
    attributesSection?: number;
    attributesOffset?: number;
  } = {},
): Buffer => {
  const sectionCount = attributes === null ? 1 : 2;
  const truncated = options.truncatedTable === true;
  const stride = options.stride ?? 40;
  const attributeOffset = options.attributesOffset ?? ATTRIBUTES_OFFSET;
  const bytes = Buffer.alloc(
    truncated
      ? SECTION_TABLE_OFFSET + 64
      : Math.max(
          attributeOffset + (attributes === null ? 0 : attributes.length),
          ATTRIBUTES_OFFSET + 64,
        ),
  );
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  bytes.writeUInt16LE(2, 16); // ET_EXEC
  bytes.writeUInt16LE(40, 18); // EM_ARM
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt32LE(SECTION_TABLE_OFFSET, 32);
  bytes.writeUInt32LE(0x05000400, 36);
  bytes.writeUInt16LE(options.headerSize ?? 52, 40);
  bytes.writeUInt16LE(stride, 46);
  bytes.writeUInt16LE(sectionCount, 48);
  if (attributes !== null) {
    const header =
      SECTION_TABLE_OFFSET + stride * (options.attributesSection ?? 1);
    const offset = options.attributesOffset ?? ATTRIBUTES_OFFSET;
    if (header + 24 <= bytes.length) {
      bytes.writeUInt32LE(0x70000003, header + 4); // SHT_ARM_ATTRIBUTES
      bytes.writeUInt32LE(offset, header + 16);
      bytes.writeUInt32LE(attributes.length, header + 20);
    }
    if (!truncated) bytes.set(attributes, offset);
  }
  return bytes;
};

const writeArm = async (bytes: Buffer): Promise<string> => {
  const directory = await createTestTempDirectory("rea-arm-attrs-");
  const path = join(directory, "fixture.elf");
  await writeFile(path, bytes);
  return path;
};

const inspectArm = async (bytes: Buffer) => {
  const path = await writeArm(bytes);
  const header = new BinaryReader(bytes, true, "elf");
  const handle = await open(path, "r");
  try {
    return await readArmElfCpuArch(
      handle,
      {
        elfClass: 32,
        byteOrder: "little",
        headerSize: header.u16(40),
        type: header.u16(16),
        flags: header.u32(36),
      },
      () => undefined,
    );
  } finally {
    await handle.close();
  }
};

const refusedAtAdmission = async (bytes: Buffer): Promise<string> => {
  const result = await parseBinaryTarget(await writeArm(bytes));
  expect(result.ok).toBe(false);
  return String((result as { error?: unknown }).error);
};

const resolveArm = async (bytes: Buffer) => {
  const result = await parseBinaryTarget(await writeArm(bytes));
  if (!result.ok) throw result.error;
  if (result.value.kind !== "executable" || result.value.architecture !== "arm")
    throw new Error("Expected a resolved ARM executable");
  return result.value;
};

it("preserves a valid extended ELF32 header during ARM attribute inspection", async () => {
  const target = await resolveArm(
    armFixture(V7_ATTRIBUTES, { headerSize: 56 }),
  );
  if (target.format !== "elf" || target.architecture !== "arm")
    throw new Error("Expected an ARM ELF target");
  expect(target.arm).toMatchObject({ headerSize: 56, cpuArch: 10 });
});

it("reads Tag_CPU_arch v7 from a real attributes payload beyond the probe", async () => {
  const target = await resolveArm(armFixture(V7_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
});

it("reads Tag_CPU_arch v8-A from a real attributes payload", async () => {
  const target = await resolveArm(armFixture(V8_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(14);
});

it("reads Tag_CPU_arch v6 from a payload with a CPU_name string tag", async () => {
  const target = await resolveArm(armFixture(V6_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(6);
});

it("reports no declaration when no attributes section exists", async () => {
  const target = await resolveArm(armFixture(null));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
  expect(target.arm.limitations).toBeUndefined();
});

it("reports no declaration for a malformed attributes payload", async () => {
  const target = await resolveArm(armFixture(MALFORMED_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
});

it("reads the Realtime profile from a real cortex-r5 payload", async () => {
  const target = await resolveArm(armFixture(R5_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBe("R");
});

it("never reads Symbol-scope bytes as a CPU_arch declaration", async () => {
  const target = await resolveArm(armFixture(SYMBOL_SCOPE_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
  expect(target.arm.cpuArchProfile).toBeNull();
});

it("reads the File scope declaration with a Symbol scope following it", async () => {
  const target = await resolveArm(armFixture(FILE_THEN_SYMBOL_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBe("A");
});

it("reads conflicting File-scope declarations as no declaration", async () => {
  const target = await resolveArm(armFixture(DUPLICATE_FILE_SCOPES_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
  expect(target.arm.cpuArchProfile).toBeNull();
});

it("merges two agreeing aeabi subsections into one declaration", async () => {
  const target = await resolveArm(
    armFixture(DUAL_SUBSECTION_AGREEING_ATTRIBUTES),
  );
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBeNull();
});

it("reads a second aeabi subsection disagreeing with the first as no declaration", async () => {
  const target = await resolveArm(
    armFixture(DUAL_SUBSECTION_CONFLICT_ATTRIBUTES),
  );
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
});

it("records a limitation when the section table extends beyond the file", async () => {
  const bytes = armFixture(V7_ATTRIBUTES, { truncatedTable: true });
  expect(await refusedAtAdmission(bytes)).toContain(
    "truncated ELF section header table",
  );
  const inspection = await inspectArm(bytes);
  if (!inspection.ok) throw new Error(inspection.error);
  expect(inspection.value.cpuArch).toBeNull();
  expect(inspection.value.limitations.join(" ")).toContain(
    "extends beyond the captured file",
  );
});

it("rejects a File block whose declarations follow Tag_NULL", async () => {
  const target = await resolveArm(armFixture(TAG_ZERO_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
  expect(target.arm.cpuArchProfile).toBeNull();
});

it("preserves the declared Not Applicable profile with the arch enum", async () => {
  const target = await resolveArm(
    armFixture(NOT_APPLICABLE_PROFILE_ATTRIBUTES),
  );
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBe("\u0000");
});

it("accepts a File block ending with Tag_nodefaults", async () => {
  const target = await resolveArm(armFixture(NODEFAULTS_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBe("A");
});

it("skips string-valued odd tags without consuming the declarations", async () => {
  const target = await resolveArm(armFixture(STRING_TAG_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBe("A");
});

it("reads conflicting ISA tags inside one File scope as no declaration", async () => {
  const target = await resolveArm(armFixture(CONFLICTING_FILE_ATTRIBUTES));
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBeNull();
});

it.each([
  SCOPED_CONFLICT_ATTRIBUTES,
  Buffer.concat([
    SCOPED_CONFLICT_ATTRIBUTES.subarray(0, 11),
    SCOPED_CONFLICT_ATTRIBUTES.subarray(28),
    SCOPED_CONFLICT_ATTRIBUTES.subarray(11, 28),
  ]),
])(
  "reconciles scoped declarations regardless of File-scope order",
  async (attributes) => {
    const target = await resolveArm(armFixture(attributes));
    if (target.format !== "elf") throw new Error("Expected an ELF target");
    expect(target.arm.cpuArch).toBeNull();
  },
);

it("rejects malformed extended section numbering at the shared owner", async () => {
  const bytes = armFixture(V7_ATTRIBUTES);
  bytes.writeUInt16LE(0, 48);
  bytes.writeUInt32LE(2, SECTION_TABLE_OFFSET + 20);
  expect(await refusedAtAdmission(bytes)).toContain(
    "invalid ELF extended section count",
  );
  const inspection = await inspectArm(bytes);
  expect(inspection).toMatchObject({
    ok: false,
    error: "invalid ELF extended section count",
  });
});

it("reads valid extended section numbering through the shared owner", async () => {
  const count = 0xff00;
  const bytes = armFixture(V7_ATTRIBUTES, {
    attributesOffset: SECTION_TABLE_OFFSET + count * 40,
  });
  bytes.writeUInt16LE(0, 48);
  bytes.writeUInt32LE(count, SECTION_TABLE_OFFSET + 20);
  const target = await resolveArm(bytes);
  if (target.format !== "elf") throw new Error("Expected an ELF target");
  expect(target.arm.cpuArch).toBe(10);
  expect(target.arm.cpuArchProfile).toBe("A");
});

it.each([40, 44])(
  "reads ARM attributes through a valid %i-byte section stride",
  async (stride) => {
    const target = await resolveArm(armFixture(V7_ATTRIBUTES, { stride }));
    if (target.format !== "elf") throw new Error("Expected an ELF target");
    expect(target.arm.cpuArch).toBe(10);
    expect(target.arm.cpuArchProfile).toBe("A");
  },
);

it("records unavailable padded headers without refusing attribute inspection", async () => {
  const bytes = armFixture(V7_ATTRIBUTES, { stride: 0x2000 });
  expect(await refusedAtAdmission(bytes)).toContain(
    "truncated ELF section header table",
  );
  const inspection = await inspectArm(bytes);
  if (!inspection.ok) throw new Error(inspection.error);
  expect(inspection.value.cpuArch).toBeNull();
  expect(inspection.value.limitations.join(" ")).toContain(
    "extends beyond the captured file",
  );
});

it("bounds descriptor reads for the maximum padded section stride", async () => {
  const stride = 0xffff;
  const bytes = armFixture(V7_ATTRIBUTES, {
    stride,
    attributesOffset: SECTION_TABLE_OFFSET + stride * 2,
  });
  const handle = await open(await writeArm(bytes), "r");
  const reads = vi.spyOn(handle, "read");
  try {
    const inspected = await readArmElfCpuArch(
      handle,
      {
        elfClass: 32,
        byteOrder: "little",
        headerSize: 52,
        type: 2,
        flags: 0x05000400,
      },
      () => undefined,
    );
    if (!inspected.ok) throw new Error(inspected.error);
    expect(inspected.value.cpuArch).toBe(10);
    expect(
      reads.mock.calls.map((args) => (args as readonly unknown[]).slice(2, 4)),
    ).toEqual([
      [52, 0],
      [40, SECTION_TABLE_OFFSET + stride],
      [V7_ATTRIBUTES.length, SECTION_TABLE_OFFSET + stride * 2],
    ]);
  } finally {
    reads.mockRestore();
    await handle.close();
  }
});

it("rejects duplicate attribute headers in different read windows", async () => {
  const stride = 0xffff;
  const bytes = armFixture(V7_ATTRIBUTES, {
    stride,
    attributesOffset: SECTION_TABLE_OFFSET + stride * 3,
  });
  bytes.writeUInt16LE(3, 48);
  bytes.copy(
    bytes,
    SECTION_TABLE_OFFSET + stride * 2,
    SECTION_TABLE_OFFSET + stride,
    SECTION_TABLE_OFFSET + stride + 40,
  );
  expect(await inspectArm(bytes)).toMatchObject({
    ok: false,
    error: "duplicate ARM attribute sections in the section table",
  });
});

it("preserves cancellation after a physical table read without reading attributes", async () => {
  const handle = await open(await writeArm(armFixture(V7_ATTRIBUTES)), "r");
  const reads = vi.spyOn(handle, "read");
  const cancelled = new Error("caller cancelled ARM inspection");
  try {
    await expect(
      readArmElfCpuArch(
        handle,
        {
          elfClass: 32,
          byteOrder: "little",
          headerSize: 52,
          type: 2,
          flags: 0x05000400,
        },
        () => {
          if (
            reads.mock.calls.some(
              (args) =>
                (args as readonly unknown[])[3] === SECTION_TABLE_OFFSET + 40,
            )
          )
            throw cancelled;
        },
      ),
    ).rejects.toBe(cancelled);
    expect(
      reads.mock.calls.map((args) => (args as readonly unknown[])[3]),
    ).toEqual([0, SECTION_TABLE_OFFSET + 40]);
  } finally {
    reads.mockRestore();
    await handle.close();
  }
});

it("retains scoped constraints across aeabi vendor subsections", async () => {
  const scoped = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from("aeabi\0"),
    SCOPED_CONFLICT_ATTRIBUTES.subarray(28),
  ]);
  scoped.writeUInt32LE(scoped.length, 0);
  const attributes = Buffer.concat([
    Buffer.from("A"),
    scoped,
    V7_ATTRIBUTES.subarray(1),
  ]);
  const target = await resolveArm(armFixture(attributes));
  expect(target).toMatchObject({
    arm: { cpuArch: null, cpuArchProfile: null },
  });
});

it("preserves an ARM target above the attribute inspection capacity", async () => {
  const target = await resolveArm(armFixture(Buffer.alloc(65537)));
  expect(target).toMatchObject({
    architecture: "arm",
    format: "elf",
    arm: {
      cpuArch: null,
      cpuArchProfile: null,
      limitations: [expect.stringContaining("inspection bound")],
    },
  });
});

it("declares nothing from an attributes header in reserved section zero", async () => {
  const target = await resolveArm(
    armFixture(V7_ATTRIBUTES, { attributesSection: 0 }),
  );
  expect(target).toMatchObject({
    arm: { cpuArch: null, cpuArchProfile: null },
  });
});

it.each([0, 1])(
  "retains the ThumbEE declaration %i before provider admission",
  async (value) => {
    const attributes = Buffer.concat([V7_ATTRIBUTES, Buffer.from([66, value])]);
    attributes.writeUInt32LE(attributes.length - 1, 1);
    attributes.writeUInt32LE(attributes.length - 11, 12);
    const target = await resolveArm(armFixture(attributes));
    expect(target).toMatchObject({
      arm: {
        cpuArch: 10,
        cpuArchProfile: "A",
        extensions: [{ tag: 66, value }],
      },
    });
  },
);

it("retains declared hardware-divide extensions with the v7 declaration", async () => {
  const target = await resolveArm(armFixture(DIV_ATTRIBUTES));
  expect(target).toMatchObject({
    arm: {
      cpuArch: 10,
      cpuArchProfile: "A",
      extensions: [{ tag: 44, value: 2 }],
    },
  });
});

it("refuses a section table inside the declared ELF header extent", async () => {
  const bytes = armFixture(V7_ATTRIBUTES, { headerSize: 160 });
  expect(await refusedAtAdmission(bytes)).toContain(
    "section header table overlaps the fixed header",
  );
  const inspection = await inspectArm(bytes);
  expect(inspection.ok).toBe(false);
  expect((inspection as { error?: string }).error).toContain(
    "ELF section header table overlaps the fixed header",
  );
});

it.each([
  ["the declared ELF header", { headerSize: 128, attributesOffset: 60 }, {}],
  [
    "the section header table",
    { attributesOffset: SECTION_TABLE_OFFSET + 8 },
    {},
  ],
  ["the program header table", { attributesOffset: 56 }, { programs: true }],
] as const)(
  "refuses attributes that overlap %s",
  async (_label, layout, extra) => {
    const bytes = armFixture(V7_ATTRIBUTES, layout);
    if ("programs" in extra) {
      bytes.writeUInt32LE(52, 28);
      bytes.writeUInt16LE(32, 42);
      bytes.writeUInt16LE(1, 44);
    }
    expect(await refusedAtAdmission(bytes)).toContain(
      "ARM attribute section overlaps the ELF header or a header table",
    );
  },
);

// File-scope CPU_arch=v7 and CPU_arch_profile=M. A local use tag cannot
// complete an otherwise incomplete file declaration.
const microcontroller = (file: number[], local: number[] = []) => {
  const declaration = [6, 10, 7, 77, ...file];
  const attributes = Buffer.from([
    0x41,
    0,
    0,
    0,
    0,
    ...Buffer.from("aeabi\0"),
    1,
    5 + declaration.length,
    0,
    0,
    0,
    ...declaration,
    ...(local.length ? [3, 7 + local.length, 0, 0, 0, 1, 0, ...local] : []),
  ]);
  attributes.writeUInt32LE(attributes.length - 1, 1);
  const image = armFixture(attributes);
  image.writeUInt32LE(0x08000049, 24);
  image.writeUInt32LE(0x05000200, 36);
  return image;
};

it.each([
  { mode: "explicit", attributes: [8, 0, 9, 2] },
  { mode: "default", attributes: [9, 2] },
])(
  "pins Cortex with $mode absence of ARM instruction use",
  async ({ attributes }) => {
    const target = await resolveArm(microcontroller(attributes));
    expect(ghidraArmUnsupportedReason(target)).toBeNull();
    expect(ghidraArmLanguageOverride(target)).toEqual({
      languageId: "ARM:LE:32:Cortex",
      compilerSpecId: "default",
    });
    expect(ghidraArmProfileParameters(target)).toMatchObject({
      arm_elf: { declared_entry: "0x8000049", cpu_arch_profile: "M" },
    });
  },
);

it.each([
  { reason: "no defaults", file: [64, 0, 9, 2], local: [] },
  {
    reason: "disabled defaults and explicit ARM use",
    file: [64, 0, 8, 0, 9, 2],
    local: [],
  },
  { reason: "symbol-only ARM use", file: [9, 2], local: [8, 0] },
  { reason: "conflicting Thumb declarations", file: [9, 2, 9, 0], local: [] },
  { reason: "no Thumb use", file: [8, 0, 9, 0], local: [] },
  { reason: "symbol-only Thumb use", file: [8, 0], local: [9, 2] },
  { reason: "symbol ARM conflict", file: [8, 0, 9, 2], local: [8, 1] },
  { reason: "floating point instructions", file: [9, 2, 10, 2], local: [] },
  { reason: "symbol SIMD use", file: [9, 2], local: [12, 1] },
  { reason: "VFP arguments", file: [9, 2, 28, 1], local: [] },
])("refuses an M-profile file with $reason", async ({ file, local }) => {
  const target = await resolveArm(microcontroller(file, local));
  expect(ghidraArmUnsupportedReason(target)).toBeTruthy();
  expect(ghidraArmLanguageOverride(target)).toBeUndefined();
});

it("leaves an M-profile EABI4 import under the existing header policy", async () => {
  const bytes = microcontroller([9, 2]);
  bytes.writeUInt32LE(0x04000000, 36);
  const target = await resolveArm(bytes);
  expect(ghidraArmUnsupportedReason(target)).toBeNull();
  expect(ghidraArmLanguageOverride(target)).toBeUndefined();
  expect(ghidraArmProfileParameters(target)).not.toHaveProperty(
    "arm_elf.declared_entry",
  );
});
