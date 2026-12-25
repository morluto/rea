import { artifactFileByteSource } from "../../../src/artifacts/ArtifactFileRange.js";
import { sha256 as sha } from "../../support/sha256.js";
import { access, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { expect, it, vi } from "vitest";

import { DEFAULT_DOTNET_BUNDLE_READER_LIMITS } from "../../../src/domain/artifactReaderLimits.js";
import { DotnetBundleArtifactReader } from "../../../src/artifacts/DotnetBundleArtifactReader.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { extractArtifact } from "../../../src/artifacts/extraction/ArtifactExtraction.js";
import { inventoryArtifact } from "../../../src/artifacts/inventory/ArtifactInventory.js";
import {
  materializeArtifactInventory,
  scanArtifactInventory,
} from "../../fixtures/artifactInventory.js";
import { dotnetBundleFixture } from "../../../src/artifacts/dotnet/DotnetBundle.fixture.js";
import { cArchiveExecutable } from "../../../src/artifacts/pyinstaller/CArchive.fixture.js";
import {
  findDotnetBundleHeader,
  readDotnetBundle,
  DOTNET_BUNDLE_SIGNATURE,
} from "../../../src/artifacts/dotnet/DotnetBundle.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeMinimalElfHeader } from "../../fixtures/nativeHeaders.js";

const extractFixture = (
  inputPath: string,
  inputFormat: Parameters<typeof extractArtifact>[0]["inputFormat"],
  outputRoot: string,
) =>
  extractArtifact({
    inputPath,
    inputFormat,
    outputRoot,
    environment: process.env,
    integrityPolicy: "fail",
    resourceScope: new ArtifactResourceScope(),
  });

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
    const root = await createTestTempDirectory("rea-dotnet-invalid-string-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture([
      { path: "member", bytes: Buffer.from("x") },
    ]);
    fixture.bytes.set(length, fixture.headerOffset + 12);
    await writeFile(path, fixture.bytes);
    const handle = await open(path, "r");
    try {
      await expect(
        readDotnetBundle(
          artifactFileByteSource(handle, fixture.bytes.length),
          fixture.headerOffset,
        ),
      ).rejects.toMatchObject({ reason, message });
    } finally {
      await handle.close();
    }
  },
);

it.each([
  {
    position: "after the entry count",
    cut: 12,
    offset: 12,
    availableBytes: 0,
    requiredBytes: 1,
  },
  {
    position: "inside the bundle ID",
    cut: 20,
    offset: 13,
    availableBytes: 7,
    requiredBytes: 13,
  },
])(
  "reports a manifest cut $position as truncated",
  async ({ cut, offset, availableBytes, requiredBytes }) => {
    const root = await createTestTempDirectory("rea-dotnet-short-manifest-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture();
    const bytes = fixture.bytes.subarray(0, fixture.headerOffset + cut);
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    try {
      await expect(
        readDotnetBundle(
          artifactFileByteSource(handle, bytes.length),
          fixture.headerOffset,
        ),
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
    } finally {
      await handle.close();
    }
  },
);

it("reports a truncated bundle host through inventory", async () => {
  const root = await createTestTempDirectory("rea-dotnet-short-host-");
  const path = join(root, "host.exe");
  const fixture = dotnetBundleFixture();
  const bytes = fixture.bytes.subarray(0, fixture.headerOffset + 12);
  await writeFile(path, bytes);
  await expect(
    inventoryArtifact(path, { resourceScope: new ArtifactResourceScope() }),
  ).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "dotnet-bundle",
      offset: fixture.headerOffset + 12,
      extent: { availableBytes: 0, requiredBytes: 1 },
    },
  });
});

it("reports a truncated manifest before the metadata budget", async () => {
  const root = await createTestTempDirectory("rea-dotnet-truncated-field-");
  const path = join(root, "host.exe");
  const fixture = dotnetBundleFixture(
    [{ path: "member", bytes: Buffer.from("x") }],
    1,
    "owner-layout-id",
  );
  const rowStart = fixture.fields.entries[0]!.offset;
  const bytes = fixture.bytes.subarray(0, rowStart + 3);
  await writeFile(path, bytes);
  const handle = await open(path, "r");
  try {
    await expect(
      readDotnetBundle(
        artifactFileByteSource(handle, bytes.length),
        fixture.headerOffset,
        undefined,
        {
          ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
          metadata_bytes: rowStart - fixture.headerOffset,
        },
      ),
    ).rejects.toMatchObject({
      reason: "truncated",
      message: "Truncated .NET bundle manifest",
    });
  } finally {
    await handle.close();
  }
});

it.each(["bundle ID", "entry path"] as const)(
  "checks the required layout after a long %s before reporting a string limit",
  async (field) => {
    const root = await createTestTempDirectory("rea-dotnet-string-tail-");
    const path = join(root, "host.exe");
    const bytes = Buffer.from("x");
    const longText = "a".repeat(100);
    const fixture =
      field === "bundle ID"
        ? dotnetBundleFixture([{ path: "one", bytes }], 6, longText)
        : dotnetBundleFixture(
            [
              { path: longText, bytes },
              { path: "two", bytes },
            ],
            6,
            "id",
          );
    const end =
      field === "bundle ID"
        ? fixture.fields.configuration!.deps.offset
        : fixture.fields.entries[1]!.offset;
    for (const [content, reason] of [
      [fixture.bytes, "limit"],
      [fixture.bytes.subarray(0, end), "truncated"],
    ] as const) {
      await writeFile(path, content);
      const handle = await open(path, "r");
      try {
        await expect(
          readDotnetBundle(
            artifactFileByteSource(handle, content.length),
            fixture.headerOffset,
            undefined,
            {
              ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
              string_bytes: 4,
            },
          ),
        ).rejects.toMatchObject({ reason });
      } finally {
        await handle.close();
      }
    }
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
    const root = await createTestTempDirectory("rea-dotnet-stored-extent-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture([
      { path: "member", bytes: Buffer.from("x") },
    ]);
    const at =
      record === "member"
        ? fixture.fields.entries[0]![field]!
        : fixture.fields.configuration!.deps[field];
    fixture.bytes.writeBigInt64LE(2n ** 53n, at);
    await writeFile(path, fixture.bytes);
    const handle = await open(path, "r");
    try {
      await expect(
        readDotnetBundle(
          artifactFileByteSource(handle, fixture.bytes.length),
          fixture.headerOffset,
        ),
      ).rejects.toMatchObject({ reason: "malformed" });
    } finally {
      await handle.close();
    }
  },
);

it.each([2n, 2n ** 63n])(
  "reports unsupported .NET bundle flags %s at their full width",
  async (flags) => {
    const root = await createTestTempDirectory("rea-dotnet-flags-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture();
    fixture.bytes.writeBigUInt64LE(flags, fixture.fields.configuration!.flags);
    await writeFile(path, fixture.bytes);
    const handle = await open(path, "r");
    try {
      await expect(
        readDotnetBundle(
          artifactFileByteSource(handle, fixture.bytes.length),
          fixture.headerOffset,
        ),
      ).rejects.toMatchObject({
        reason: "unavailable",
        message: `Unsupported .NET bundle flags: ${flags}`,
      });
    } finally {
      await handle.close();
    }
  },
);

it.each(["close", "cancel"] as const)(
  "does not complete a .NET bundle inventory after %s at the last entry",
  async (interruption) => {
    const root = await createTestTempDirectory("rea-dotnet-paused-");
    const path = join(root, "app");
    await writeFile(
      path,
      dotnetBundleFixture([{ path: "member", bytes: Buffer.from("x") }]).bytes,
    );
    const reader = new DotnetBundleArtifactReader(path);
    const controller = new AbortController();
    try {
      const entries = reader.entries(controller.signal)[Symbol.asyncIterator]();
      expect((await entries.next()).done).toBe(false);
      if (interruption === "close") await reader.close();
      else controller.abort();
      await expect(entries.next()).rejects.toMatchObject({
        reason: interruption === "close" ? "unavailable" : "cancelled",
      });
    } finally {
      await reader.close();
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
    const root = await createTestTempDirectory("rea-dotnet-reader-admission-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture([
      { path: "dir/first.txt", bytes: Buffer.from("aaaaaaaa") },
      { path: "dir/second.txt", bytes: Buffer.from("bbbbbbbb") },
    ]);
    const needed = retryAt ?? fixture.bytes.length - fixture.headerOffset;
    const selected = maximum ?? needed - 1;
    await writeFile(path, fixture.bytes);
    const handle = await open(path, "r");
    try {
      const limited = readDotnetBundle(
        artifactFileByteSource(handle, fixture.bytes.length),
        fixture.headerOffset,
        undefined,
        {
          ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
          [field]: selected,
        },
      );
      await expect(limited).rejects.toMatchObject({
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
      if (field === "path_parts" || field === "path_nodes") {
        await expect(limited).rejects.not.toHaveProperty(
          "readerLimit.required_value",
        );
      } else {
        await expect(limited).rejects.toHaveProperty(
          "readerLimit.required_value",
          needed,
        );
      }
      const recovered = await readDotnetBundle(
        artifactFileByteSource(handle, fixture.bytes.length),
        fixture.headerOffset,
        undefined,
        { ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS, [field]: needed },
      );
      expect(
        recovered.files.map((file) => ({ path: file.path, size: file.size })),
      ).toEqual([
        { path: "dir/first.txt", size: 8 },
        { path: "dir/second.txt", size: 8 },
      ]);
      expect(sha(await readFile(path))).toBe(sha(fixture.bytes));
    } finally {
      await handle.close();
    }
  },
);

it.each([
  { field: "string_bytes", maximum: 4, compressed: false },
  { field: "path_parts", maximum: 1, compressed: true },
  { field: "path_nodes", maximum: 1, compressed: false },
] as const)(
  "reports an impossible stored member extent before the $field allowance",
  async ({ field, maximum, compressed }) => {
    const root = await createTestTempDirectory("rea-dotnet-invalid-extent-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture(
      [{ path: "dir/member", bytes: Buffer.from("x"), compressed }],
      6,
      "id",
    );
    const limits = { ...DEFAULT_DOTNET_BUNDLE_READER_LIMITS, [field]: maximum };
    const read = async () => {
      await writeFile(path, fixture.bytes);
      const handle = await open(path, "r");
      try {
        return await readDotnetBundle(
          artifactFileByteSource(handle, fixture.bytes.length),
          fixture.headerOffset,
          undefined,
          limits,
        );
      } finally {
        await handle.close();
      }
    };
    await expect(read()).rejects.toMatchObject({
      reason: "limit",
      readerLimit: { parameter: `artifact_limits.dotnet_bundle.${field}` },
    });

    const member = fixture.fields.entries[0]!;
    if (compressed)
      fixture.bytes.writeBigInt64LE(
        BigInt(fixture.headerOffset - fixture.offsets[0]! + 1),
        member.compressedSize!,
      );
    else
      fixture.bytes.writeBigInt64LE(
        BigInt(fixture.headerOffset + 1),
        member.offset,
      );
    await expect(read()).rejects.toMatchObject({ reason: "malformed" });
  },
);

it("retains the exact integer representation ceiling independently of reader budgets", async () => {
  const root = await createTestTempDirectory("rea-dotnet-integer-allowance-");
  const path = join(root, "host.exe");
  const fixture = dotnetBundleFixture([
    {
      path: "file",
      bytes: Buffer.from("x"),
      declaredSize: 9_007_199_254_740_992,
      compressed: true,
    },
  ]);
  await writeFile(path, fixture.bytes);
  const handle = await open(path, "r");
  try {
    await expect(
      readDotnetBundle(
        artifactFileByteSource(handle, fixture.bytes.length),
        fixture.headerOffset,
      ),
    ).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      fixedAllowance: {
        name: "The .NET bundle exact integer range",
        kind: "parser",
        limit: 9_007_199_254_740_991,
        unit: "integer units",
      },
    });
  } finally {
    await handle.close();
  }
});

it.each(["pyinstaller", "dotnet-bundle"] as const)(
  "keeps the %s outer container when a stored member is another executable container",
  async (format) => {
    const root = await createTestTempDirectory("rea-dotnet-nested-container-");
    const path = join(root, "renamed.bin");
    const pack = (payload: Buffer) =>
      cArchiveExecutable({
        layout: "2.1",
        pythonVersion: 313,
        members: [
          { name: "helper.exe", typeCode: "b", payload, compress: false },
        ],
      });
    const helper =
      format === "pyinstaller"
        ? dotnetBundleFixture().bytes
        : pack(Buffer.from("owned helper bytes"));
    const bytes =
      format === "pyinstaller"
        ? pack(helper)
        : dotnetBundleFixture([
            { path: "helper.exe", bytes: helper, fileType: 2 },
          ]).bytes;
    await writeFile(path, bytes);
    const inventory = await inventoryArtifact(path, {
      resourceScope: new ArtifactResourceScope(),
    });
    expect(inventory.manifest.root_format).toBe(format);
    expect(inventory.manifest.root_sha256).toBe(sha(bytes));
    expect(
      inventory.occurrences.find((item) => item.logical_path === "helper.exe")
        ?.hash_status,
    ).toBe("verified");
    const outputRoot = join(root, "output");
    const extracted = await extractFixture(
      path,
      format === "pyinstaller" ? "elf" : "pe",
      outputRoot,
    );
    expect(extracted.containment_verified).toBe(true);
    expect(
      (await readFile(join(outputRoot, "helper.exe"))).equals(helper),
    ).toBe(true);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);

it.each([1, 2, 6])(
  "inventories and extracts version %s with source and member identity",
  async (version) => {
    const root = await createTestTempDirectory("rea-dotnet-bundle-");
    const path = join(root, "renamed.bin");
    const plain = Buffer.from("assembly sample");
    const compressed = Buffer.from("resource content ".repeat(1000));
    const fixture = dotnetBundleFixture(
      [
        { path: "App.dll", bytes: plain, fileType: 1 },
        {
          path: "内容/data.txt",
          bytes: compressed,
          compressed: version === 6,
          fileType: 0,
        },
        { path: "empty.txt", bytes: Buffer.alloc(0), fileType: 255 },
      ],
      version,
    );
    await writeFile(path, fixture.bytes);
    const inventory = await inventoryArtifact(path, {
      resourceScope: new ArtifactResourceScope(),
    });
    expect(inventory.manifest.root_format).toBe("dotnet-bundle");
    expect(inventory.manifest.root_sha256).toBe(sha(fixture.bytes));
    const member = inventory.occurrences.find(
      (item) => item.logical_path === "内容/data.txt",
    );
    expect(member?.format_metadata).toEqual({
      kind: "dotnet-bundle-entry",
      major_version: version,
      minor_version: 0,
      file_type: 0,
    });
    expect(member?.source_location?.length).toBe(
      version === 6 ? member?.compressed_size : compressed.length,
    );
    expect(
      inventory.nodes.find((node) => node.sha256 === sha(compressed))?.size,
    ).toBe(compressed.length);
    expect(
      inventory.occurrences
        .find((item) => item.logical_path === "empty.txt")
        ?.limitations.join(" "),
    ).toContain("Unknown .NET bundle file type 255");
    const outputRoot = join(root, "output");
    const result = await extractFixture(path, "pe", outputRoot);
    expect(result.containment_verified).toBe(true);
    expect((await readFile(join(outputRoot, "App.dll"))).equals(plain)).toBe(
      true,
    );
    expect(
      (await readFile(join(outputRoot, "内容/data.txt"))).equals(compressed),
    ).toBe(true);
    expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
  },
);

it.each([
  { place: "between members", first: "HIDDEN", last: "", count: 6 },
  { place: "before the manifest", first: "", last: "HIDDEN", count: 6 },
  { place: "in both places", first: "AB", last: "CDE", count: 5 },
])(
  "reports nonzero bundle bytes $place as unknown coverage and keeps members extractable",
  async ({ first, last, count }) => {
    const root = await createTestTempDirectory("rea-dotnet-interior-");
    const padded = (text: string) =>
      Buffer.concat([Buffer.alloc(3), Buffer.from(text), Buffer.alloc(2)]);
    const files = [
      {
        path: "App.dll",
        bytes: Buffer.from("owned assembly bytes"),
        paddingAfter: padded(first),
      },
      {
        path: "data.bin",
        bytes: Buffer.from("second member"),
        paddingAfter: padded(last),
      },
    ];
    const fixture = dotnetBundleFixture(files);
    const path = join(root, "padded.exe");
    await writeFile(path, fixture.bytes);
    const inventory = await inventoryArtifact(path, {
      resourceScope: new ArtifactResourceScope(),
    });
    const holder = first === "" ? 1 : 0;
    const offset = fixture.offsets[holder]! + files[holder]!.bytes.length + 3;
    expect(inventory.coverage).toEqual({
      scope: "container-entries",
      status: "unknown",
    });
    expect(inventory.limitations).toEqual([
      `${String(count)} nonzero byte(s) between .NET bundle members or before the manifest, the first at offset ${String(offset)}, were not exposed as entries.`,
    ]);
    const outputRoot = join(root, "output");
    await extractFixture(path, "pe", outputRoot);
    for (const file of files)
      expect(
        (await readFile(join(outputRoot, file.path))).equals(file.bytes),
      ).toBe(true);
  },
);

it("keeps complete coverage for zero-filled bundle alignment longer than one scan window", async () => {
  const root = await createTestTempDirectory("rea-dotnet-alignment-");
  const alignment = Buffer.alloc(64 * 1024 + 7);
  const inspect = async (name: string, paddingAfter: Buffer) => {
    const path = join(root, name);
    await writeFile(
      path,
      dotnetBundleFixture([
        { path: "empty.txt", bytes: Buffer.alloc(0) },
        { path: "App.dll", bytes: Buffer.from("assembly"), paddingAfter },
        { path: "data.bin", bytes: Buffer.from("data") },
      ]).bytes,
    );
    return inventoryArtifact(path, {
      resourceScope: new ArtifactResourceScope(),
    });
  };
  const aligned = await inspect("aligned.exe", alignment);
  expect(aligned.coverage.status).toBe("complete");
  expect(aligned.limitations).toEqual([]);

  const changed = Buffer.from(alignment);
  changed[changed.length - 1] = 1;
  const hidden = await inspect("hidden.exe", changed);
  expect(hidden.coverage.status).toBe("unknown");
  expect(hidden.limitations).toEqual([
    `1 nonzero byte(s) between .NET bundle members or before the manifest, the first at offset ${String(1024 + 8 + alignment.length - 1)}, were not exposed as entries.`,
  ]);
});

it("downgrades coverage for bytes after the manifest and keeps members extractable", async () => {
  const root = await createTestTempDirectory("rea-dotnet-trailing-");
  const fixture = dotnetBundleFixture();
  const cleanPath = join(root, "clean.exe");
  await writeFile(cleanPath, fixture.bytes);
  const clean = await inventoryArtifact(cleanPath, {
    resourceScope: new ArtifactResourceScope(),
  });
  expect(clean.coverage).toEqual({
    scope: "container-entries",
    status: "complete",
  });
  expect(clean.limitations).toEqual([]);

  const trailing = Buffer.from("HIDDEN-TRAILING-PAYLOAD");
  const appendedPath = join(root, "appended.exe");
  await writeFile(appendedPath, Buffer.concat([fixture.bytes, trailing]));
  const appended = await inventoryArtifact(appendedPath, {
    resourceScope: new ArtifactResourceScope(),
  });
  expect(appended.coverage).toEqual({
    scope: "container-entries",
    status: "unknown",
  });
  expect(appended.limitations).toEqual([
    `${String(trailing.length)} byte(s) follow the .NET bundle manifest at offset ${String(fixture.bytes.length)} and were not examined.`,
  ]);
  expect(
    appended.occurrences.some((item) => item.logical_path === "App.dll"),
  ).toBe(true);
  const outputRoot = join(root, "output");
  const result = await extractFixture(appendedPath, "pe", outputRoot);
  expect(result.containment_verified).toBe(true);
  expect(
    (await readFile(join(outputRoot, "App.dll"))).equals(
      Buffer.from("owned assembly bytes"),
    ),
  ).toBe(true);
});

it.each([
  [
    "one deeply nested path",
    [{ path: `${"a/".repeat(256)}file`, bytes: Buffer.alloc(0) }],
  ],
  [
    "too many distinct path nodes across members",
    Array.from({ length: 1_000 }, (_, index) => ({
      path: `${index}/${"a/".repeat(249)}file`,
      bytes: Buffer.alloc(0),
    })),
  ],
] as const)("rejects %s before building path trees", async (_name, files) => {
  const root = await createTestTempDirectory("rea-dotnet-path-budget-");
  const path = join(root, "host.exe");
  const fixture = dotnetBundleFixture(files);
  await writeFile(path, fixture.bytes);
  const handle = await open(path, "r");
  try {
    await expect(
      readDotnetBundle(
        artifactFileByteSource(handle, fixture.bytes.length),
        fixture.headerOffset,
      ),
    ).rejects.toMatchObject({ reason: "limit" });
  } finally {
    await handle.close();
  }
});

it("admits many members beneath a shared deep path prefix", async () => {
  const root = await createTestTempDirectory("rea-dotnet-shared-prefix-");
  const path = join(root, "host.exe");
  const files = Array.from({ length: 1_000 }, (_, index) => ({
    path: `${"a/".repeat(250)}${index}`,
    bytes: Buffer.alloc(0),
  }));
  const fixture = dotnetBundleFixture(files);
  await writeFile(path, fixture.bytes);
  const handle = await open(path, "r");
  try {
    expect(
      (
        await readDotnetBundle(
          artifactFileByteSource(handle, fixture.bytes.length),
          fixture.headerOffset,
        )
      ).files,
    ).toHaveLength(files.length);
  } finally {
    await handle.close();
  }
});

it.each([
  [
    "traversal",
    () =>
      dotnetBundleFixture([{ path: "../escape", bytes: Buffer.from("x") }])
        .bytes,
    "path",
  ],
  [
    "overlap",
    () =>
      dotnetBundleFixture([
        { path: "one", bytes: Buffer.from("first") },
        { path: "two", bytes: Buffer.from("second"), declaredOffset: 1025 },
      ]).bytes,
    "malformed",
  ],
  ["truncated", () => dotnetBundleFixture().bytes.subarray(0, -2), "truncated"],
  ...(["count", "config-offset", "member-size"] as const).map(
    (field) =>
      [
        `negative ${field}`,
        () => {
          const fixture = dotnetBundleFixture(
            undefined,
            6,
            "a longer bundle identity",
          );
          const member = fixture.fields.entries[0]!;
          const config = fixture.fields.configuration!;
          expect(fixture.bytes.readInt32LE(fixture.fields.entryCount)).toBe(1);
          expect(fixture.bytes.readBigInt64LE(config.deps.offset)).toBe(0n);
          expect(fixture.bytes.readBigInt64LE(member.size)).toBe(
            BigInt(Buffer.byteLength("owned assembly bytes")),
          );
          if (field === "count")
            fixture.bytes.writeInt32LE(-1, fixture.fields.entryCount);
          else
            fixture.bytes.writeBigInt64LE(
              -1n,
              field === "config-offset" ? config.deps.offset : member.size,
            );
          return fixture.bytes;
        },
        "malformed",
      ] as const,
  ),
  [
    "unknown version",
    () => dotnetBundleFixture(undefined, 7).bytes,
    "unavailable",
  ],
  [
    "entry count within the limit with no room for its manifest rows",
    () => {
      const fixture = dotnetBundleFixture();
      fixture.bytes.writeInt32LE(1_000, fixture.fields.entryCount);
      return fixture.bytes;
    },
    "malformed",
  ],
  [
    "entry count with no room for its manifest rows",
    () => {
      const fixture = dotnetBundleFixture();
      fixture.bytes.writeInt32LE(0x7fff_ffff, fixture.fields.entryCount);
      return fixture.bytes;
    },
    "malformed",
  ],
  [
    "uncompressed member crossing the manifest above the member allowance",
    () =>
      dotnetBundleFixture([
        {
          path: "large",
          bytes: Buffer.from("x"),
          declaredSize: 600 * 1024 * 1024,
        },
      ]).bytes,
    "malformed",
  ],
  [
    "expanded budget",
    () =>
      dotnetBundleFixture([
        {
          path: "large",
          bytes: Buffer.from("x"),
          compressed: true,
          declaredSize: 600 * 1024 * 1024,
        },
      ]).bytes,
    "limit",
  ],
  [
    "false expanded size",
    () =>
      dotnetBundleFixture([
        {
          path: "compressed",
          bytes: Buffer.from("hello ".repeat(1000)),
          compressed: true,
          declaredSize: 3,
        },
      ]).bytes,
    "limit",
  ],
  [
    "short expanded size",
    () =>
      dotnetBundleFixture([
        {
          path: "compressed",
          bytes: Buffer.from("hello"),
          compressed: true,
          declaredSize: 6,
        },
      ]).bytes,
    "malformed",
  ],
  [
    "corrupt deflate",
    () =>
      dotnetBundleFixture([
        {
          path: "compressed",
          bytes: Buffer.from("hello"),
          compressed: true,
          storedBytes: Buffer.from([255, 255, 255]),
        },
      ]).bytes,
    "malformed",
  ],
  [
    "trailing deflate bytes",
    () =>
      dotnetBundleFixture([
        {
          path: "compressed",
          bytes: Buffer.from("hello"),
          compressed: true,
          storedBytes: Buffer.concat([
            deflateRawSync(Buffer.from("hello")),
            Buffer.from("junk"),
          ]),
        },
      ]).bytes,
    "malformed",
  ],
  [
    "prefix collision",
    () =>
      dotnetBundleFixture([
        { path: "one", bytes: Buffer.from("x") },
        { path: "one/two", bytes: Buffer.from("y") },
      ]).bytes,
    "path",
  ],
  [
    "invalid UTF-8",
    () => {
      const bytes = dotnetBundleFixture().bytes;
      bytes[bytes.length - 1] = 255;
      return bytes;
    },
    "malformed",
  ],
] as const)(
  "rejects %s without publishing output",
  async (_name, make, reason) => {
    const root = await createTestTempDirectory("rea-dotnet-invalid-");
    const path = join(root, "host.exe");
    await writeFile(path, make());
    const outputRoot = join(root, "output");
    await expect(extractFixture(path, "pe", outputRoot)).rejects.toMatchObject({
      reason,
    });
    await expect(access(outputRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("keeps listed entries openable after a later enumeration ends early", async () => {
  const root = await createTestTempDirectory("rea-dotnet-reenumerate-");
  const path = join(root, "host.exe");
  await writeFile(
    path,
    dotnetBundleFixture([
      { path: "first", bytes: Buffer.from("one") },
      { path: "second", bytes: Buffer.from("two") },
    ]).bytes,
  );
  const reader = new DotnetBundleArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    expect(entries.map(({ path }) => path)).toEqual(["first", "second"]);
    for await (const entry of reader.entries()) {
      expect(entry.path).toBe("first");
      break;
    }
    const chunks = [];
    for await (const chunk of await reader.open(entries[1]!))
      chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(Buffer.from("two"))).toBe(true);
  } finally {
    await reader.close();
  }
});

it("rejects replacement, forged entry metadata and cancellation without losing cleanup", async () => {
  const root = await createTestTempDirectory("rea-dotnet-stable-");
  const path = join(root, "host.exe");
  await writeFile(path, dotnetBundleFixture().bytes);
  const reader = new DotnetBundleArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const entry = entries[0]!;
    await expect(
      reader.open({ ...entry, declaredSize: 1 }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "entry-metadata",
    });
    await expect(
      reader.open({ ...entry, adapterKey: "foreign" }),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "foreign-entry",
    });
    const controller = new AbortController();
    controller.abort();
    await expect(reader.open(entry, controller.signal)).rejects.toMatchObject({
      reason: "cancelled",
    });
    await writeFile(
      path,
      dotnetBundleFixture([{ path: "changed", bytes: Buffer.from("other") }])
        .bytes,
    );
    await expect(reader.open(entry)).rejects.toMatchObject({
      reason: "integrity",
    });
  } finally {
    await reader.close();
  }
  await reader.close();
});

it("rejects a replaced host even when its inventoried members are unchanged", async () => {
  const root = await createTestTempDirectory("rea-dotnet-host-identity-");
  const path = join(root, "host.exe");
  const original = dotnetBundleFixture().bytes;
  await writeFile(path, original);
  const snapshot = await scanArtifactInventory(path);
  const changed = Buffer.from(original);
  changed[400] = changed[400]! ^ 1;
  await rename(path, join(root, "original.exe"));
  await writeFile(path, changed);
  const outputRoot = join(root, "output");
  await expect(
    materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "pe",
        outputRoot,
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    ),
  ).rejects.toMatchObject({ reason: "integrity" });
  await expect(access(outputRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

it("detects a renamed host, cancels an active compressed stream, and closes its descriptor", async () => {
  const root = await createTestTempDirectory("rea-dotnet-stream-");
  const path = join(root, "host.exe");
  await writeFile(
    path,
    dotnetBundleFixture([
      { path: "large", bytes: Buffer.alloc(1024 * 1024, 65), compressed: true },
    ]).bytes,
  );
  const reader = new DotnetBundleArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const entry = entries[0]!;
    const controller = new AbortController();
    const stream = await reader.open(entry, controller.signal);
    let received = 0;
    await expect(
      (async () => {
        for await (const chunk of stream) {
          received += chunk.length;
          controller.abort();
        }
      })(),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(entry.declaredSize!);
    expect(stream.destroyed).toBe(true);
    await rename(path, join(root, "moved.exe"));
    await expect(reader.open(entry)).rejects.toMatchObject({
      reason: "integrity",
    });
  } finally {
    await reader.close();
  }
  await expect(
    (async () => {
      for await (const _entry of reader.entries()) {
        /* Exhaust the public iterator. */
      }
    })(),
  ).rejects.toMatchObject({ reason: "unavailable" });
});

it("finds a split marker and uses the first apphost marker, including offset zero", async () => {
  const root = await createTestTempDirectory("rea-dotnet-marker-");
  const path = join(root, "host");
  const fixture = dotnetBundleFixture();
  const padded = Buffer.alloc(65536 + fixture.bytes.length);
  fixture.bytes.copy(padded, 65536);
  const header = 65536 + fixture.headerOffset;
  padded.writeBigUInt64LE(BigInt(header), 65536 - 10);
  DOTNET_BUNDLE_SIGNATURE.copy(padded, 65536 - 2);
  await writeFile(path, padded);
  const handle = await open(path, "r");
  try {
    expect(
      await findDotnetBundleHeader(
        artifactFileByteSource(handle, padded.length),
      ),
    ).toBe(header);
    const original = handle.read.bind(handle);
    handle.read = ((
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) =>
      original(
        buffer,
        offset,
        Math.min(length, 7),
        position,
      )) as typeof handle.read;
    expect(
      (
        await readDotnetBundle(
          artifactFileByteSource(handle, padded.length),
          header,
        )
      ).files,
    ).toMatchObject([{ path: "App.dll", size: 20 }]);
    const controller = new AbortController();
    const readFailure = new Error("injected read failure during cancellation");
    handle.read = (async () => {
      controller.abort();
      throw readFailure;
    }) as typeof handle.read;
    await expect(
      findDotnetBundleHeader(
        artifactFileByteSource(handle, padded.length),
        controller.signal,
      ),
    ).rejects.toBe(readFailure);
    const metadataController = new AbortController();
    const manifestFailure = new Error(
      "injected manifest read failure during cancellation",
    );
    handle.read = (async () => {
      metadataController.abort();
      throw manifestFailure;
    }) as typeof handle.read;
    await expect(
      readDotnetBundle(
        artifactFileByteSource(handle, padded.length),
        header,
        metadataController.signal,
      ),
    ).rejects.toBe(manifestFailure);
    const completedController = new AbortController();
    const reason = { source: "caller" };
    handle.read = (async (...args: Parameters<typeof handle.read>) => {
      const result = await original(...args);
      completedController.abort(reason);
      return result;
    }) as typeof handle.read;
    await expect(
      readDotnetBundle(
        artifactFileByteSource(handle, padded.length),
        header,
        completedController.signal,
      ),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
  } finally {
    await handle.close();
  }
  padded.writeBigUInt64LE(0n, 65536 - 10);
  await writeFile(path, padded);
  const template = await open(path, "r");
  try {
    expect(
      await findDotnetBundleHeader(
        artifactFileByteSource(template, padded.length),
      ),
    ).toBeUndefined();
  } finally {
    await template.close();
  }
});

it("reads the next member offset when it straddles a manifest read window", async () => {
  const root = await createTestTempDirectory("rea-dotnet-numeric-window-");
  const path = join(root, "host.exe");
  const firstPath = "a".repeat(65_449);
  const fixture = dotnetBundleFixture(
    [
      { path: firstPath, bytes: Buffer.from("x") },
      { path: "second", bytes: Buffer.from("yz") },
    ],
    6,
    "id",
  );
  const secondRow = fixture.fields.entries[1]!.offset;
  expect(secondRow - fixture.headerOffset).toBe(64 * 1024 - 4);
  await writeFile(path, fixture.bytes);
  const handle = await open(path, "r");
  const read = vi.spyOn(handle, "read");
  try {
    const bundle = await readDotnetBundle(
      artifactFileByteSource(handle, fixture.bytes.length),
      fixture.headerOffset,
    );
    expect(bundle.files).toMatchObject([
      { path: firstPath, offset: fixture.offsets[0], size: 1 },
      { path: "second", offset: fixture.offsets[1], size: 2 },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith(
      expect.any(Buffer),
      0,
      fixture.bytes.length - secondRow,
      secondRow,
    );
  } finally {
    await handle.close();
  }
});

it("preserves source I/O failures while reading a manifest string across the cache boundary", async () => {
  const root = await createTestTempDirectory("rea-dotnet-metadata-io-");
  const path = join(root, "host.exe");
  const name = "a".repeat(64 * 1024);
  const fixture = dotnetBundleFixture([
    { path: name, bytes: Buffer.from("x") },
  ]);
  await writeFile(path, fixture.bytes);
  const handle = await open(path, "r");
  const originalRead = handle.read.bind(handle);
  const failure = Object.assign(new Error("manifest source read failed"), {
    code: "EIO",
  });
  handle.read = ((
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => {
    if (position > fixture.headerOffset) return Promise.reject(failure);
    return originalRead(buffer, offset, length, position);
  }) as typeof handle.read;
  try {
    await expect(
      readDotnetBundle(
        artifactFileByteSource(handle, fixture.bytes.length),
        fixture.headerOffset,
      ),
    ).rejects.toBe(failure);
  } finally {
    await handle.close();
  }
});

it.each([3, 4])(
  "validates the version 2+ configuration extent for file type %s",
  async (fileType) => {
    const root = await createTestTempDirectory("rea-dotnet-config-");
    const path = join(root, "host.exe");
    const fixture = dotnetBundleFixture([
      { path: "config.json", bytes: Buffer.from("{}"), fileType },
    ]);
    const configuration = fixture.fields.configuration!;
    const selected =
      fileType === 3 ? configuration.deps : configuration.runtimeConfig;
    fixture.bytes.writeBigUInt64LE(
      BigInt(fixture.offsets[0]!),
      selected.offset,
    );
    fixture.bytes.writeBigUInt64LE(2n, selected.size);
    fixture.bytes.writeBigUInt64LE(1n, configuration.flags);
    await writeFile(path, fixture.bytes);
    const handle = await open(path, "r+");
    try {
      expect(
        (
          await readDotnetBundle(
            artifactFileByteSource(handle, fixture.bytes.length),
            fixture.headerOffset,
          )
        ).files,
      ).toMatchObject([{ path: "config.json", fileType, size: 2 }]);
      fixture.bytes.writeBigUInt64LE(3n, selected.size);
      await handle.write(fixture.bytes, 0, fixture.bytes.length, 0);
      await expect(
        readDotnetBundle(
          artifactFileByteSource(handle, fixture.bytes.length),
          fixture.headerOffset,
        ),
      ).rejects.toMatchObject({
        reason: "malformed",
        message: expect.stringContaining("configuration location disagrees"),
      });
    } finally {
      await handle.close();
    }
  },
);

it("retains compressed-source I/O failures and leaves a borrowed descriptor to its owner", async () => {
  const root = await createTestTempDirectory("rea-dotnet-io-");
  const path = join(root, "host.exe");
  await writeFile(
    path,
    dotnetBundleFixture([
      {
        path: "compressed",
        bytes: Buffer.from("owned".repeat(1024)),
        compressed: true,
      },
    ]).bytes,
  );
  const handle = await open(path, "r");
  const reader = new DotnetBundleArtifactReader(path, {
    handle,
    initial: await handle.stat(),
  });
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    handle.read = (async () => {
      throw Object.assign(new Error("injected source read failure"), {
        code: "EIO",
      });
    }) as typeof handle.read;
    const stream = await reader.open(entries[0]!);
    await expect(
      (async () => {
        for await (const _chunk of stream) {
          /* Exhaust until the injected failure. */
        }
      })(),
    ).rejects.toMatchObject({ reason: "io", cause: { code: "EIO" } });
    await reader.close();
    expect((await handle.stat()).isFile()).toBe(true);
  } finally {
    await reader.close();
    await handle.close();
  }
});

it.each(["elf", "mach-o"] as const)(
  "routes %s bundle bytes without a filename hint",
  async (format) => {
    const root = await createTestTempDirectory("rea-dotnet-native-");
    const path = join(root, "renamed.data");
    const fixture = dotnetBundleFixture();
    if (format === "elf") writeMinimalElfHeader(fixture.bytes);
    else Buffer.from("cffaedfe", "hex").copy(fixture.bytes);
    await writeFile(path, fixture.bytes);
    const inventory = await inventoryArtifact(path, {
      resourceScope: new ArtifactResourceScope(),
    });
    expect(inventory.manifest.root_format).toBe("dotnet-bundle");
    expect(
      inventory.nodes.find((node) => node.sha256 === sha(fixture.bytes))
        ?.format,
    ).toBe(format);
    const outputRoot = join(root, "output");
    await extractFixture(path, format, outputRoot);
    expect(
      (await readFile(join(outputRoot, "App.dll"))).equals(
        Buffer.from("owned assembly bytes"),
      ),
    ).toBe(true);
  },
);

it.each(["pe", "elf"] as const)(
  "keeps an unbundled %s host native and refuses empty extraction",
  async (format) => {
    const root = await createTestTempDirectory("rea-dotnet-unbundled-");
    const path = join(root, "template.bin");
    const fixture = dotnetBundleFixture();
    fixture.bytes.writeBigUInt64LE(0n, 536);
    if (format === "elf") writeMinimalElfHeader(fixture.bytes);
    await writeFile(path, fixture.bytes);
    const inventory = await inventoryArtifact(path, {
      resourceScope: new ArtifactResourceScope(),
    });
    expect(inventory.manifest.root_format).toBe(format);
    expect(inventory.occurrences.map((entry) => entry.logical_path)).toEqual([
      ".",
    ]);
    const outputRoot = join(root, "output");
    await expect(
      extractFixture(path, format, outputRoot),
    ).rejects.toMatchObject({ _tag: "AnalysisTargetFailureError" });
    await expect(access(outputRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["pe", "elf"] as const)(
  "keeps a %s host native when DOTNET_BUNDLE_SIGNATURE has an out-of-bounds offset while direct reader fails closed",
  async (format) => {
    const root = await createTestTempDirectory("rea-dotnet-oob-offset-");
    for (const [label, offset] of [
      ["past-size-minus-12", (size: number) => BigInt(size - 11)],
      ["u64-max", () => 0xffffffffffffffffn],
    ] as const) {
      const path = join(root, `${format}-${label}.bin`);
      const fixture = dotnetBundleFixture();
      fixture.bytes.writeBigUInt64LE(offset(fixture.bytes.length), 536);
      if (format === "elf") writeMinimalElfHeader(fixture.bytes);
      await writeFile(path, fixture.bytes);

      const handle = await open(path, "r");
      try {
        expect(
          await findDotnetBundleHeader(
            artifactFileByteSource(handle, fixture.bytes.length),
          ),
        ).toBeUndefined();
      } finally {
        await handle.close();
      }

      const inventory = await inventoryArtifact(path, {
        resourceScope: new ArtifactResourceScope(),
      });
      expect(inventory.manifest.root_format).toBe(format);
      expect(inventory.manifest.root_sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(inventory.occurrences.map((entry) => entry.logical_path)).toEqual([
        ".",
      ]);

      const reader = new DotnetBundleArtifactReader(path);
      try {
        await expect(
          (async () => {
            for await (const _entry of reader.entries()) {
              /* consume */
            }
          })(),
        ).rejects.toMatchObject({
          reason: "unsupported",
          message: "Selected file has no .NET bundle header",
        });
      } finally {
        await reader.close();
      }
    }
  },
);

it("preserves a physical .NET member read failure during cancellation", async () => {
  const root = await createTestTempDirectory("rea-dotnet-physical-failure-");
  const path = join(root, "host.exe");
  const fixture = dotnetBundleFixture([
    { path: "data", bytes: Buffer.from("content") },
  ]);
  await writeFile(path, fixture.bytes);
  const handle = await open(path, "r");
  const controller = new AbortController();
  const physical = Object.assign(new Error("descriptor failure"), {
    code: "EIO",
  });
  let restore = () => {};
  const reader = new DotnetBundleArtifactReader(path, {
    handle,
    initial: await handle.stat(),
  });
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const entry = entries[0];
    if (entry === undefined) throw new Error("Missing member");
    const stream = await reader.open(entry, controller.signal);
    const spy = vi.spyOn(handle, "read").mockImplementationOnce(async () => {
      controller.abort("caller stopped");
      throw physical;
    });
    restore = () => spy.mockRestore();
    await expect(
      (async () => {
        for await (const _ of stream) {
          /* consume */
        }
      })(),
    ).rejects.toMatchObject({ reason: "io", cause: physical });
  } finally {
    restore();
    await reader.close();
    await handle.close();
  }
});
