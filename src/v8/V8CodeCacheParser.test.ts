import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  inspectV8CodeCacheInputSchema,
  MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES,
  v8CodeCacheSchema,
  V8_CODE_CACHE_HEADER_BYTES,
  V8_CODE_CACHE_LEGACY_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES,
  V8_CODE_CACHE_TRUSTED_HEADER_BYTES,
  type V8CodeCache,
} from "../domain/v8/v8CodeCache.js";
import { parseV8CodeCacheFromHandle } from "./V8CodeCacheParser.js";
import {
  V8_CODE_CACHE_CAPTURED_SOURCE,
  v8CodeCacheElectronCapture,
  v8CodeCacheFixture,
  v8FunctionCodeCacheFixture,
  withHeaderWord,
  withSyntheticLegacyHeader,
  withSyntheticNarrowHeader,
} from "./V8CodeCache.fixture.js";

const defaults = inspectV8CodeCacheInputSchema.parse({
  path: "/artifacts/module.jsc",
});

const identity = (bytes: Buffer) => ({
  path: "/artifacts/module.jsc",
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.length,
});

const parse = async (bytes: Buffer): Promise<V8CodeCache> =>
  v8CodeCacheSchema.parse(
    await parseV8CodeCacheFromHandle(
      {
        size: bytes.length,
        prefix: bytes,
        readRange: async () => {
          throw new Error(
            "The admitted prefix already contains the test cache",
          );
        },
      },
      identity(bytes),
      defaults,
    ),
  );

const source = 'const label = "🦎"; label;';
const real = v8CodeCacheFixture(source);

it("reports real V8 words, their confidence and the UTF-16 source length", async () => {
  const report = await parse(real);
  expect(report.header).toMatchObject({
    magic: real.readUInt32LE(0),
    magic_build_stable: 0xc0de,
    header_bytes: 32,
    source_length: source.length,
    producer: "unknown",
  });
  const headerWords = [
    ["magic", "confirmed"],
    ["version_hash", "inferred"],
    ["source_length", "confirmed"],
    ["flag_hash", "inferred"],
    ["build_constant", "inferred"],
    ["payload_length", "confirmed"],
    ["reserved", "unconfirmed"],
    ["reserved", "unconfirmed"],
  ];
  expect(report.header.fields).toEqual(
    headerWords.map(([role, status], index) => {
      const offset = index * 4;
      return { offset, value: real.readUInt32LE(offset), role, status };
    }),
  );
  expect(report.payload).toMatchObject({
    offset: 32,
    bytes: real.readUInt32LE(20),
  });
  const limitations = report.limitations.join(" ");
  expect(limitations).toContain("byte-pattern observations");
  expect(limitations).toContain("not source");
  expect(limitations).toContain("View8");
});

it.each([
  [0x20000000, "compile_function"],
  [0x40000000, "module"],
  [0x80000000, "module"],
  [0x60000000, "module"],
] as const)(
  "interprets producer flags %i without changing source length",
  async (flags, producer) => {
    const sourceLength = 19;
    const cache = withHeaderWord(real, 2, flags | sourceLength);
    expect((await parse(cache)).header).toMatchObject({
      producer,
      source_length: sourceLength,
    });
  },
);

it("separates the compileFunction producer bit from the source length", async () => {
  const source = "return 7;";
  const cache = v8FunctionCodeCacheFixture(source);
  const word = cache.readUInt32LE(8);
  const report = await parse(cache);
  expect(report.header.producer).toBe(
    (word & 0x20000000) === 0 ? "unknown" : "compile_function",
  );
  expect(report.header.source_length).toBe(source.length);
});

it.each([8, real.length])(
  "fails closed on a foreign magic in %i bytes",
  async (length) => {
    const foreign = withHeaderWord(real, 0, 0xdeadbeef).subarray(0, length);
    await expect(parse(foreign)).rejects.toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "unsupported",
          format: "v8-code-cache",
        }),
        message: expect.stringContaining("not a V8 code cache"),
      }),
    );
  },
);

it("refuses a short narrow-layout header with an inconsistent extent", async () => {
  const length = V8_CODE_CACHE_NARROW_HEADER_BYTES - 1;
  await expect(parse(real.subarray(0, length))).rejects.toThrow(
    expect.objectContaining({ kind: "malformed" }),
  );
});

it.each([0, 2, 4, 8, 16, 20, 23])(
  "reports a file cut to %i bytes as a truncated V8 code cache header",
  async (length) => {
    await expect(parse(real.subarray(0, length))).rejects.toThrow(
      expect.objectContaining({
        kind: "truncated",
        failure: expect.objectContaining({
          kind: "truncated",
          format: "v8-code-cache",
          offset: 0,
          field: "header",
          extent: { availableBytes: length, requiredBytes: 24 },
        }),
      }),
    );
  },
);

it("treats the observed header as version-dependent rather than a fixed ABI", async () => {
  const otherBuild = withHeaderWord(
    withHeaderWord(real, 4, 0x4be86e94),
    1,
    0x11111111,
  );
  const report = await parse(otherBuild);
  expect(report.header.fields[1]?.value).toBe(0x11111111);
  expect(report.header.fields[4]?.value).toBe(0x4be86e94);
  expect(report.payload.bytes).toBe(real.readUInt32LE(20));
});

it("fails closed when the declared payload leaves no admitted header size", async () => {
  const oddHeader = Buffer.concat([
    real.subarray(0, V8_CODE_CACHE_NARROW_HEADER_BYTES + 2),
    real.subarray(V8_CODE_CACHE_HEADER_BYTES),
  ]);
  await expect(parse(oddHeader)).rejects.toThrow(
    expect.objectContaining({ kind: "malformed" }),
  );
});

it("refuses a wide container that is only four bytes short", async () => {
  const short = real.subarray(0, real.length - 4);
  expect(short.readUInt32LE(28)).toBe(0);
  await expect(parse(short)).rejects.toThrow(
    expect.objectContaining({
      kind: "malformed",
      message: expect.stringContaining("ambiguous"),
    }),
  );
  const narrow = withSyntheticNarrowHeader(real);
  expect(narrow.readUInt32LE(V8_CODE_CACHE_NARROW_HEADER_BYTES)).not.toBe(0);
  expect((await parse(narrow)).header.header_bytes).toBe(
    V8_CODE_CACHE_NARROW_HEADER_BYTES,
  );
});

it("reports older module flags and confidence in a synthetic six-word header", async () => {
  const legacy = withSyntheticLegacyHeader(withHeaderWord(real, 2, 0x80000017));
  const report = await parse(legacy);
  expect(report.header).toMatchObject({
    header_bytes: V8_CODE_CACHE_LEGACY_HEADER_BYTES,
    source_length: 23,
    producer: "module",
    fields: [
      { offset: 0, role: "magic", status: "confirmed" },
      { offset: 4, role: "version_hash", status: "inferred" },
      { offset: 8, role: "source_length", status: "inferred" },
      { offset: 12, role: "flag_hash", status: "inferred" },
      { offset: 16, role: "payload_length", status: "confirmed" },
      { offset: 20, role: "reserved", status: "unconfirmed" },
    ],
  });
  for (const field of report.header.fields)
    expect(field.value).toBe(legacy.readUInt32LE(field.offset));
  expect(report.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("not measured against one of their producers"),
    ]),
  );
});

it("refuses a six-word container that lost its last payload word", async () => {
  const legacy = withSyntheticLegacyHeader(real);
  await expect(parse(legacy.subarray(0, legacy.length - 4))).rejects.toThrow(
    expect.objectContaining({ kind: "malformed" }),
  );
});

it("refuses a container whose payload length fits both layouts", async () => {
  const legacy = withSyntheticLegacyHeader(real);
  const both = withHeaderWord(
    legacy,
    5,
    legacy.length - V8_CODE_CACHE_NARROW_HEADER_BYTES,
  );
  await expect(parse(both)).rejects.toThrow(
    expect.objectContaining({
      kind: "malformed",
      message: expect.stringContaining("ambiguous"),
    }),
  );
});

const electron15_6 = v8CodeCacheElectronCapture(
  "Electron 45.8.2, V8 15.6.75.113",
);
const electron15_8 = v8CodeCacheElectronCapture(
  "Electron 46.0.0-alpha.5, V8 15.8.62",
);
const electron16_0 = v8CodeCacheElectronCapture(
  "Electron 46.0.0-beta.7, V8 16.0.141.27",
);

const capturedSourceDigest = (): string => {
  const preimage = Buffer.alloc(5 + V8_CODE_CACHE_CAPTURED_SOURCE.length);
  preimage.writeUInt32LE(
    (0x80000000 | V8_CODE_CACHE_CAPTURED_SOURCE.length) >>> 0,
    1,
  );
  preimage.write(V8_CODE_CACHE_CAPTURED_SOURCE, 5, "latin1");
  return createHash("sha256").update(preimage).digest("hex");
};

const rolesOf = (report: V8CodeCache): string[] =>
  report.header.fields.map(({ role }) => role);

const hash = Array.from({ length: 8 }, () => "source_hash");
const length = [
  "source_length",
  ...Array.from({ length: 7 }, () => "reserved"),
];

it.each([
  {
    name: "Electron 45.8.2",
    bytes: electron15_6,
    headerBytes: 56,
    payloadBytes: 232,
    hashOffset: 8,
    roles: [
      "magic",
      "version_hash",
      ...hash,
      "flag_hash",
      "build_constant",
      "payload_length",
      "reserved",
    ],
  },
  {
    name: "Electron 46.0.0-beta.7",
    bytes: electron16_0,
    headerBytes: 64,
    payloadBytes: 240,
    hashOffset: 16,
    roles: [
      "magic",
      "payload_length",
      "trusted_payload_length",
      "version_hash",
      ...hash,
      "flag_hash",
      "build_constant",
      "reserved",
      "reserved",
    ],
  },
])(
  "reads the source digest $name writes without calling it a length",
  async ({ bytes, headerBytes, payloadBytes, hashOffset, roles }) => {
    const report = await parse(bytes);
    expect(report.header).toMatchObject({
      header_bytes: headerBytes,
      source_length: null,
      producer: "unknown",
    });
    expect(report.payload).toMatchObject({
      offset: headerBytes,
      bytes: payloadBytes,
      sha256: createHash("sha256")
        .update(bytes.subarray(headerBytes))
        .digest("hex"),
    });
    expect(rolesOf(report)).toEqual(roles);
    for (const field of report.header.fields)
      expect(field.value).toBe(bytes.readUInt32LE(field.offset));
    expect(bytes.toString("hex", hashOffset, hashOffset + 32)).toBe(
      capturedSourceDigest(),
    );
    expect(report.limitations.join(" ")).toContain(
      "not the SHA-256 of the source file",
    );
  },
);

it("reads the source length Electron 46.0.0-alpha.5 writes in the wide field", async () => {
  const report = await parse(electron15_8);
  expect(report.header).toMatchObject({
    header_bytes: 64,
    source_length: V8_CODE_CACHE_CAPTURED_SOURCE.length,
    producer: "unknown",
  });
  expect(report.payload).toMatchObject({ offset: 64, bytes: 240 });
  expect(rolesOf(report)).toEqual([
    "magic",
    "version_hash",
    ...length,
    "flag_hash",
    "build_constant",
    "payload_length",
    "trusted_payload_length",
    "reserved",
    "reserved",
  ]);
  expect(report.limitations.join(" ")).not.toContain("SHA-256");
});

it.each([
  { bytes: electron15_6, word: 2 },
  { bytes: electron15_8, word: 2 },
  { bytes: electron16_0, word: 4 },
])(
  "decodes producer flags when only word $word of the wide field is set",
  async ({ bytes, word }) => {
    const lengthOnly = Buffer.from(bytes);
    lengthOnly.fill(0, word * 4, word * 4 + 32);
    const report = await parse(withHeaderWord(lengthOnly, word, 0x20000009));
    expect(report.header).toMatchObject({
      source_length: 9,
      producer: "compile_function",
    });
  },
);

it.each([
  { bytes: electron15_6, lost: 4, message: "does not admit" },
  { bytes: electron15_8, lost: 4, message: "ambiguous" },
  { bytes: electron15_8, lost: 8, message: "ambiguous" },
  { bytes: electron16_0, lost: 4, message: "ambiguous" },
  { bytes: electron16_0, lost: 8, message: "does not admit" },
])(
  "refuses a wide source-field container that lost $lost bytes",
  async ({ bytes, lost, message }) => {
    await expect(parse(bytes.subarray(0, bytes.length - lost))).rejects.toThrow(
      expect.objectContaining({
        kind: "malformed",
        message: expect.stringContaining(message),
      }),
    );
  },
);

it.each([
  { bytes: electron15_8, word: 13 },
  { bytes: electron16_0, word: 2 },
])(
  "refuses a trusted section longer than its payload in word $word",
  async ({ bytes, word }) => {
    await expect(parse(withHeaderWord(bytes, word, 241))).rejects.toThrow(
      expect.objectContaining({
        kind: "malformed",
        message: expect.stringContaining("trusted section longer"),
      }),
    );
  },
);

it.each([electron15_8, electron16_0])(
  "admits a synthetic four-byte aligned trusted-length header",
  async (wide) => {
    const narrow = Buffer.concat([
      wide.subarray(0, V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES),
      wide.subarray(V8_CODE_CACHE_TRUSTED_HEADER_BYTES),
    ]);
    const report = await parse(narrow);
    expect(report.header.header_bytes).toBe(60);
    expect(report.payload).toMatchObject({ offset: 60, bytes: 240 });
  },
);

it("refuses a synthetic 60-byte trusted-length header that lost its last payload word", async () => {
  const narrow = Buffer.concat([
    electron15_8.subarray(0, V8_CODE_CACHE_NARROW_TRUSTED_HEADER_BYTES),
    electron15_8.subarray(V8_CODE_CACHE_TRUSTED_HEADER_BYTES),
  ]);
  expect(narrow.readUInt32LE(60)).not.toBe(0);
  await expect(parse(narrow.subarray(0, narrow.length - 4))).rejects.toThrow(
    expect.objectContaining({
      kind: "malformed",
      message: expect.stringContaining("truncated 60-byte layout"),
    }),
  );
});

it("counts a trusted-length layout as a rival only when its trusted section fits", async () => {
  const rivalLength = real.length - V8_CODE_CACHE_TRUSTED_HEADER_BYTES;
  const rival = withHeaderWord(real, 12, rivalLength);
  const impossible = withHeaderWord(rival, 13, rivalLength + 1);
  const report = await parse(impossible);
  expect(report.header.header_bytes).toBe(V8_CODE_CACHE_HEADER_BYTES);
  expect(report.payload.offset).toBe(V8_CODE_CACHE_HEADER_BYTES);
  await expect(parse(withHeaderWord(rival, 13, rivalLength))).rejects.toThrow(
    expect.objectContaining({
      kind: "malformed",
      message: expect.stringContaining("More than one admitted layout"),
    }),
  );
});

it("does not suspect a truncated trusted-length header whose trusted section cannot fit", async () => {
  const zeroStart = withHeaderWord(electron15_6, 14, 0);
  await expect(parse(zeroStart)).rejects.toThrow(
    expect.objectContaining({
      message: expect.stringContaining("truncated 60-byte layout"),
    }),
  );
  const checksummed = withHeaderWord(zeroStart, 13, 0xffffffff);
  expect((await parse(checksummed)).payload.offset).toBe(56);
});

it("rejects contradictory retained word tables and payload coordinates", async () => {
  const report = await parse(withSyntheticNarrowHeader(real));
  const fields = report.header.fields;
  const short = { ...report.header, fields: fields.slice(0, -1) };
  const long = {
    ...report.header,
    fields: [...fields, { ...fields.at(-1)!, offset: 28 }],
  };
  const duplicateFirstOffset = { ...fields[0]!, offset: 4 };
  const disordered = {
    ...report.header,
    fields: [duplicateFirstOffset, ...fields.slice(1)],
  };
  for (const header of [short, long, disordered]) {
    expect(
      v8CodeCacheSchema.safeParse({ ...report, header }).error?.issues,
    ).toContainEqual(expect.objectContaining({ path: ["header", "fields"] }));
  }
  const shiftedPayload = {
    ...report,
    artifact: { ...report.artifact, bytes: report.artifact.bytes + 4 },
    payload: { ...report.payload, offset: report.payload.offset + 4 },
  };
  expect(
    v8CodeCacheSchema.safeParse(shiftedPayload).error?.issues,
  ).toContainEqual(expect.objectContaining({ path: ["payload", "offset"] }));
});

it("observes exact printable runs across positional read boundaries and at EOF", async () => {
  const prefixEnd = 65_536;
  const chunkEnd = prefixEnd + 1024 * 1024;
  const bytes = Buffer.alloc(chunkEnd + 8192);
  real.copy(bytes, 0, 0, 32);
  bytes.writeUInt32LE(bytes.length - 32, 20);

  const longLength = MAX_INSPECT_V8_CODE_CACHE_STRING_BYTES + 64;
  bytes.write("prefix	boundary", prefixEnd - 8, "ascii");
  bytes.write("ignored", prefixEnd + 25, "ascii");
  bytes.fill(0x61, chunkEnd - 100, chunkEnd - 100 + longLength);
  bytes.write("at the end", bytes.length - 10, "ascii");
  const reads: [number, number][] = [];
  const report = v8CodeCacheSchema.parse(
    await parseV8CodeCacheFromHandle(
      {
        size: bytes.length,
        prefix: bytes.subarray(0, prefixEnd),
        readRange: async (offset, length) => {
          reads.push([offset, length]);
          return bytes.subarray(offset, offset + length);
        },
      },
      identity(bytes),
      { ...defaults, min_string_bytes: 8 },
    ),
  );
  expect(reads).toEqual([
    [prefixEnd, chunkEnd - prefixEnd],
    [chunkEnd, 8192],
  ]);
  expect(report.payload).toEqual({
    offset: 32,
    bytes: bytes.length - 32,
    sha256: createHash("sha256").update(bytes.subarray(32)).digest("hex"),
    trailing_bytes: 0,
  });
  expect(report.coverage).toEqual({
    status: "complete",
    scanned_bytes: bytes.length - 32,
    strings: 3,
  });
  expect(report.embedded_strings).toEqual([
    {
      offset: prefixEnd - 8,
      bytes: 15,
      retained_bytes: 15,
      text: "prefix	boundary",
      truncated: false,
    },
    {
      offset: chunkEnd - 100,
      bytes: 4160,
      retained_bytes: 4096,
      text: "a".repeat(4096),
      truncated: true,
    },
    {
      offset: bytes.length - 10,
      bytes: 10,
      retained_bytes: 10,
      text: "at the end",
      truncated: false,
    },
  ]);
});
