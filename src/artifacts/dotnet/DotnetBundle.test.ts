import { expect, it } from "vitest";
import { bufferByteSource } from "../../domain/byteSource.js";
import {
  DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
  type DotnetBundleReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import { dotnetBundleFixture } from "./DotnetBundle.fixture.js";
import {
  DOTNET_BUNDLE_SIGNATURE,
  findDotnetBundleHeader,
  readDotnetBundle,
} from "./DotnetBundle.js";

it("bounds the marker search independently of the manifest extent", async () => {
  const { bytes, headerOffset } = dotnetBundleFixture();
  const end =
    bytes.indexOf(DOTNET_BUNDLE_SIGNATURE) + DOTNET_BUNDLE_SIGNATURE.length;
  const source = bufferByteSource(bytes);
  expect(
    await findDotnetBundleHeader(source, undefined, end - 1),
  ).toBeUndefined();
  expect(await findDotnetBundleHeader(source, undefined, end)).toBe(
    headerOffset,
  );
  expect((await readDotnetBundle(source, headerOffset)).files[0]?.path).toBe(
    "App.dll",
  );
});

it("distinguishes a missing declared range from a short source read", async () => {
  const { bytes, headerOffset } = dotnetBundleFixture();
  const truncated = bufferByteSource(bytes.subarray(0, headerOffset + 2), 0);
  await expect(readDotnetBundle(truncated, headerOffset)).rejects.toMatchObject(
    { reason: "truncated" },
  );
  const short = { ...truncated, size: bytes.length };
  for (const result of [
    () => findDotnetBundleHeader(short),
    () => readDotnetBundle(short, headerOffset),
  ]) {
    await expect(result()).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  }
});

type Fixture = ReturnType<typeof dotnetBundleFixture>;

const read = (
  { bytes, headerOffset }: Pick<Fixture, "bytes" | "headerOffset">,
  limits: Partial<DotnetBundleReaderLimits> = {},
) =>
  readDotnetBundle(bufferByteSource(bytes), headerOffset, undefined, {
    ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
    ...limits,
  });

const cut = ({ bytes, headerOffset }: Fixture, end: number) => ({
  bytes: bytes.subarray(0, end),
  headerOffset,
});

const x = Buffer.from("x");
const oneMember = () => dotnetBundleFixture([{ path: "member", bytes: x }]);

it.each([
  {
    length: [0x80, 0x80, 0x80, 0x80, 0x08],
    reason: "malformed",
    message: "Invalid .NET bundle string length",
  },
  {
    length: [0xff, 0xff, 0xff, 0xff, 0x07],
    reason: "truncated",
    message: "Truncated .NET bundle manifest",
  },
])(
  "reports bundle ID length $length as a $reason manifest",
  async ({ length, reason, message }) => {
    const fixture = oneMember();
    fixture.bytes.set(length, fixture.headerOffset + 12);
    await expect(read(fixture)).rejects.toMatchObject({ reason, message });
  },
);

it.each([
  { position: "after the entry count", end: 12, offset: 12, extent: [0, 1] },
  { position: "inside the bundle ID", end: 20, offset: 13, extent: [7, 13] },
])(
  "reports a manifest cut $position as truncated",
  async ({ end, offset, extent: [availableBytes, requiredBytes] }) => {
    const fixture = dotnetBundleFixture();
    await expect(
      read(cut(fixture, fixture.headerOffset + end)),
    ).rejects.toMatchObject({
      reason: "truncated",
      message: "Truncated .NET bundle manifest",
      parseFailure: {
        kind: "truncated",
        format: "dotnet-bundle",
        offset: fixture.headerOffset + offset,
        extent: { availableBytes, requiredBytes },
      },
    });
  },
);

it("reports a truncated manifest before the metadata budget", async () => {
  const fixture = dotnetBundleFixture(
    [{ path: "member", bytes: x }],
    1,
    "owner-layout-id",
  );
  const row = fixture.fields.entries[0]!.offset;
  await expect(
    read(cut(fixture, row + 3), {
      metadata_bytes: row - fixture.headerOffset,
    }),
  ).rejects.toMatchObject({ reason: "truncated" });
});

it.each([
  {
    field: "bundle ID",
    fixture: dotnetBundleFixture(
      [{ path: "one", bytes: x }],
      6,
      "a".repeat(100),
    ),
    next: ({ fields }: Fixture) => fields.configuration!.deps.offset,
  },
  {
    field: "entry path",
    fixture: dotnetBundleFixture(
      [
        { path: "a".repeat(100), bytes: x },
        { path: "two", bytes: x },
      ],
      6,
      "id",
    ),
    next: ({ fields }: Fixture) => fields.entries[1]!.offset,
  },
])(
  "checks the required layout after a long $field before reporting a string limit",
  async ({ fixture, next }) => {
    const limits = { string_bytes: 4 };
    await expect(read(fixture, limits)).rejects.toMatchObject({
      reason: "limit",
    });
    await expect(
      read(cut(fixture, next(fixture)), limits),
    ).rejects.toMatchObject({ reason: "truncated" });
  },
);

it.each([
  { record: "member", field: "offset" },
  { record: "member", field: "size" },
  { record: "member", field: "compressedSize" },
  { record: "configuration", field: "offset" },
  { record: "configuration", field: "size" },
] as const)(
  "rejects a .NET bundle with an impossible $record $field",
  async ({ record, field }) => {
    const fixture = oneMember();
    const at =
      record === "member"
        ? fixture.fields.entries[0]![field]!
        : fixture.fields.configuration!.deps[field];
    fixture.bytes.writeBigInt64LE(2n ** 53n, at);
    await expect(read(fixture)).rejects.toMatchObject({ reason: "malformed" });
  },
);

it.each([2n, 2n ** 63n])(
  "reports unsupported .NET bundle flags %s at their full width",
  async (flags) => {
    const fixture = dotnetBundleFixture();
    fixture.bytes.writeBigUInt64LE(flags, fixture.fields.configuration!.flags);
    await expect(read(fixture)).rejects.toMatchObject({
      reason: "unavailable",
      message: `Unsupported .NET bundle flags: ${flags}`,
    });
  },
);

it.each([1, 2, 6])(
  "keeps unread v%i bundle entries out of exact expansion totals",
  async (version) => {
    for (const tail of [0, 13]) {
      const sizes = [5, 7, tail];
      const fixture = dotnetBundleFixture(
        sizes.map((size, index) => ({
          path: String(index),
          bytes: Buffer.alloc(size),
          compressed: version === 6 && index === 1,
        })),
        version,
      );
      const prefix = 12;
      const total = prefix + tail;
      const partial = await read(fixture, { expanded_bytes: 10 }).catch(
        (cause: unknown) => cause,
      );
      expect(partial).toMatchObject({
        reason: "limit",
        boundary: "capacity",
        readerLimit: {
          parameter: "artifact_limits.dotnet_bundle.expanded_bytes",
          effective_value: 10,
          lower_bound: prefix,
        },
      });
      expect(partial).not.toHaveProperty("readerLimit.required_value");
      if (tail > 0) {
        const final = await read(fixture, { expanded_bytes: prefix }).catch(
          (cause: unknown) => cause,
        );
        expect(final).toMatchObject({
          readerLimit: { effective_value: prefix, required_value: total },
        });
        expect(final).not.toHaveProperty("readerLimit.lower_bound");
      }
      expect(
        (await read(fixture, { expanded_bytes: total })).files.map(
          (file) => file.size,
        ),
      ).toEqual(sizes);
    }
  },
);

it.each([
  { field: "entry_count", maximum: 1, retryAt: 2 },
  { field: "string_bytes", maximum: 13, retryAt: 14 },
  { field: "member_bytes", maximum: 7, retryAt: 8 },
  { field: "expanded_bytes", maximum: 15, retryAt: 16 },
  { field: "path_parts", maximum: 1, retryAt: 2 },
  { field: "path_nodes", maximum: 2, retryAt: 3 },
  { field: "metadata_bytes", maximum: null, retryAt: null },
] as const)(
  "recovers the same complete bundle after raising $field",
  async ({ field, maximum, retryAt }) => {
    const fixture = dotnetBundleFixture([
      { path: "dir/first.txt", bytes: Buffer.from("aaaaaaaa") },
      { path: "dir/second.txt", bytes: Buffer.from("bbbbbbbb") },
    ]);
    const needed = retryAt ?? fixture.bytes.length - fixture.headerOffset;
    const selected = maximum ?? needed - 1;
    const refusal = await read(fixture, { [field]: selected }).catch(
      (cause: unknown) => cause,
    );
    expect(refusal).toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: `artifact_limits.dotnet_bundle.${field}`,
        effective_value: selected,
        applies_at: "next_operation",
        agent_editable: true,
        update_mode: "parameter",
        pending_restart: false,
      },
    });
    if (field === "path_parts" || field === "path_nodes")
      expect(refusal).not.toHaveProperty("readerLimit.required_value");
    else expect(refusal).toHaveProperty("readerLimit.required_value", needed);
    expect((await read(fixture, { [field]: needed })).files).toMatchObject([
      { path: "dir/first.txt", size: 8 },
      { path: "dir/second.txt", size: 8 },
    ]);
  },
);

it.each([
  { field: "string_bytes", maximum: 4, compressed: false },
  { field: "path_parts", maximum: 1, compressed: true },
  { field: "path_nodes", maximum: 1, compressed: false },
] as const)(
  "reports an impossible stored member extent before the $field allowance",
  async ({ field, maximum, compressed }) => {
    const fixture = dotnetBundleFixture(
      [{ path: "dir/member", bytes: x, compressed }],
      6,
      "id",
    );
    await expect(read(fixture, { [field]: maximum })).rejects.toMatchObject({
      reason: "limit",
      readerLimit: { parameter: `artifact_limits.dotnet_bundle.${field}` },
    });
    const member = fixture.fields.entries[0]!;
    const [at, value] = compressed
      ? [member.compressedSize!, fixture.headerOffset - fixture.offsets[0]! + 1]
      : [member.offset, fixture.headerOffset + 1];
    fixture.bytes.writeBigInt64LE(BigInt(value), at);
    await expect(read(fixture, { [field]: maximum })).rejects.toMatchObject({
      reason: "malformed",
    });
  },
);

it("retains the exact integer representation ceiling independently of reader budgets", async () => {
  await expect(
    read(
      dotnetBundleFixture([
        {
          path: "file",
          bytes: x,
          declaredSize: Number.MAX_SAFE_INTEGER + 1,
          compressed: true,
        },
      ]),
    ),
  ).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    fixedAllowance: {
      name: "The .NET bundle exact integer range",
      kind: "parser",
      limit: Number.MAX_SAFE_INTEGER,
      unit: "integer units",
    },
  });
});

it("counts path nodes across members but shares a common prefix", async () => {
  const files = (path: (index: number) => string) =>
    dotnetBundleFixture(
      Array.from({ length: 1_000 }, (_, index) => ({
        path: path(index),
        bytes: Buffer.alloc(0),
      })),
    );
  await expect(
    read(files((index) => `${index}/${"a/".repeat(249)}file`)),
  ).rejects.toMatchObject({
    reason: "limit",
    readerLimit: { parameter: "artifact_limits.dotnet_bundle.path_nodes" },
  });
  expect(
    (await read(files((index) => `${"a/".repeat(250)}${index}`))).files,
  ).toHaveLength(1_000);
});

it.each([
  { fileType: 3, field: "deps" },
  { fileType: 4, field: "runtimeConfig" },
] as const)(
  "validates the version 2+ configuration extent for file type $fileType",
  async ({ fileType, field }) => {
    const configured = (declaredType: number, size: bigint, shift = 0) => {
      const fixture = dotnetBundleFixture([
        {
          path: "config.json",
          bytes: Buffer.from("{}"),
          fileType: declaredType,
        },
      ]);
      const configuration = fixture.fields.configuration!;
      fixture.bytes.writeBigUInt64LE(
        BigInt(fixture.offsets[0]! + shift),
        configuration[field].offset,
      );
      fixture.bytes.writeBigUInt64LE(size, configuration[field].size);
      fixture.bytes.writeBigUInt64LE(1n, configuration.flags);
      return read(fixture);
    };
    expect((await configured(fileType, 2n)).files).toMatchObject([
      { path: "config.json", fileType, size: 2 },
    ]);
    for (const [type, size, shift] of [
      [fileType, 1n, 0],
      [0, 2n, 0],
      [fileType, 2n, -1],
    ] as const)
      await expect(configured(type, size, shift)).rejects.toMatchObject({
        reason: "malformed",
        message: expect.stringContaining("configuration location disagrees"),
      });
  },
);

const edited = (edit: (fixture: Fixture) => void) => {
  const fixture = dotnetBundleFixture(undefined, 6, "a longer bundle identity");
  edit(fixture);
  return fixture;
};
const oversized = (compressed: boolean) =>
  dotnetBundleFixture([
    { path: "large", bytes: x, compressed, declaredSize: 600 * 1024 * 1024 },
  ]);

it.each([
  [
    "path traversal",
    dotnetBundleFixture([{ path: "../escape", bytes: x }]),
    "path",
  ],
  [
    "a path beneath a member",
    dotnetBundleFixture([
      { path: "one", bytes: x },
      { path: "one/two", bytes: x },
    ]),
    "path",
  ],
  ["an unknown version", dotnetBundleFixture(undefined, 7), "unavailable"],
  [
    "a negative count",
    edited(({ bytes, fields }) => bytes.writeInt32LE(-1, fields.entryCount)),
    "malformed",
  ],
  [
    "a negative configuration offset",
    edited(({ bytes, fields }) =>
      bytes.writeBigInt64LE(-1n, fields.configuration!.deps.offset),
    ),
    "malformed",
  ],
  [
    "a negative member size",
    edited(({ bytes, fields }) =>
      bytes.writeBigInt64LE(-1n, fields.entries[0]!.size),
    ),
    "malformed",
  ],
  [
    "an admitted count without room for its rows",
    edited(({ bytes, fields }) => bytes.writeInt32LE(1_000, fields.entryCount)),
    "malformed",
  ],
  [
    "an excessive count without room for its rows",
    edited(({ bytes, fields }) =>
      bytes.writeInt32LE(0x7fff_ffff, fields.entryCount),
    ),
    "malformed",
  ],
  [
    "invalid UTF-8",
    edited(({ bytes }) => {
      bytes[bytes.length - 1] = 255;
    }),
    "malformed",
  ],
  ["an oversized member past the manifest", oversized(false), "malformed"],
  ["an oversized expansion", oversized(true), "limit"],
] as const)("rejects %s in the manifest", async (_name, fixture, reason) => {
  await expect(read(fixture)).rejects.toMatchObject({ reason });
});
