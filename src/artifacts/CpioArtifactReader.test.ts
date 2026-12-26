import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  DEFAULT_CPIO_READER_LIMITS,
  type CpioReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  cpioArchive,
  cpioRecord,
  cpioTrailer,
  CPIO_MODES,
  type CpioRecordSpec,
} from "../domain/cpioFormat.fixture.js";
import { CPIO_TRAILER_NAME } from "../domain/cpioFormat.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
  ArtifactTraversalOmission,
} from "../resources/index.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { CpioArtifactReader } from "./CpioArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const inspect = async (
  bytes: Buffer,
  limits?: CpioReaderLimits,
  expandedBytes?: number,
) => {
  const path = await createTestTempFile("rea-cpio-", "initramfs.cpio", bytes);
  const reader = new CpioArtifactReader(path, undefined, limits, expandedBytes);
  const entries: ArtifactEntry[] = [];
  const coverage: ArtifactReaderTraversal[] = [];
  const omissions: ArtifactTraversalOmission[] = [];
  let failure: unknown;
  try {
    try {
      for await (const entry of reader.entries(undefined, {
        onCoverage: (value) => coverage.push(value),
        onOmission: (value) => omissions.push(value),
      }))
        entries.push(entry);
    } catch (cause: unknown) {
      failure = cause;
    }
    const contents = new Map<string, string>();
    for (const entry of entries) {
      if (entry.kind === "file")
        contents.set(
          entry.path,
          (await buffer(await reader.open(entry))).toString(),
        );
      else
        await expect(reader.open(entry)).rejects.toThrow(
          "no physical byte range",
        );
    }
    return {
      entries,
      coverage,
      omissions,
      failure,
      contents,
      metadata: reader.formatMetadata(),
    };
  } finally {
    await reader.close();
  }
};

const tree: CpioRecordSpec[] = [
  { name: ".", mode: CPIO_MODES.directory, ino: 1 },
  { name: "bin", mode: CPIO_MODES.directory, ino: 2 },
  { name: "bin/busybox", mode: CPIO_MODES.executable, ino: 3, data: "ELF!" },
  { name: "bin/sh", mode: CPIO_MODES.symlink, ino: 4, data: "busybox" },
  { name: "init", mode: CPIO_MODES.executable, ino: 5, data: "#!/bin/sh\n" },
  { name: "etc/motd", mode: CPIO_MODES.file, ino: 6, data: "hi" },
];

it("lists an initramfs tree, serving file ranges and symlink targets", async () => {
  const result = await inspect(cpioArchive(tree));
  expect(result.failure).toBeUndefined();
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(
    result.entries.map(({ path, kind, executable, declaredSize }) => ({
      path,
      kind,
      executable,
      declaredSize,
    })),
  ).toEqual([
    { path: "bin", kind: "directory", executable: false, declaredSize: null },
    { path: "bin/busybox", kind: "file", executable: true, declaredSize: 4 },
    { path: "bin/sh", kind: "symlink", executable: false, declaredSize: null },
    { path: "init", kind: "file", executable: true, declaredSize: 10 },
    { path: "etc/motd", kind: "file", executable: false, declaredSize: 2 },
  ]);
  expect(result.entries[2]?.linkTarget).toEqual({
    text: "busybox",
    hex: Buffer.from("busybox").toString("hex"),
  });
  expect(Object.fromEntries(result.contents)).toEqual({
    "bin/busybox": "ELF!",
    init: "#!/bin/sh\n",
    "etc/motd": "hi",
  });
  expect(result.entries[1]?.formatMetadata).toMatchObject({
    kind: "cpio-entry",
    archive_index: 0,
    source_path: "bin/busybox",
    file_type: "file",
    mode: 0o755,
    ino: 3,
    nlink: 1,
    file_size: 4,
  });
  expect(result.metadata).toEqual({
    kind: "cpio",
    variants: ["newc"],
    archive_count: 1,
    record_count: 7,
    end_state: "trailer",
    end_offset: expect.any(Number),
  });
});

it("drops leading slashes from logical paths and keeps the stored name", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "/", mode: CPIO_MODES.directory },
      { name: "/init", mode: CPIO_MODES.executable, data: "x" },
      { name: "./etc/hostname", mode: CPIO_MODES.file, data: "box" },
    ]),
  );
  expect(
    result.entries.map(({ path, sourcePath }) => ({ path, sourcePath })),
  ).toEqual([
    { path: "init", sourcePath: "/init" },
    { path: "etc/hostname", sourcePath: "./etc/hostname" },
  ]);
  expect(result.coverage[0]?.limitations).toEqual([
    expect.stringContaining("1 cpio member name(s) are absolute"),
    '1 cpio member name(s) have empty or "." folder segments, such as a leading ./, omitted from their logical paths; each occurrence\'s source_path keeps the recorded name.',
  ]);
  expect(result.coverage[0]?.status).toBe("complete");
});

it("drops empty and dot folder segments inside member names", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "usr", mode: CPIO_MODES.directory },
      { name: "usr//lib", mode: CPIO_MODES.directory },
      { name: "usr/./lib/libc.so", mode: CPIO_MODES.file, data: "elf" },
      { name: "/./init", mode: CPIO_MODES.executable, data: "x" },
    ]),
  );
  expect(
    result.entries.map(({ path, sourcePath }) => ({ path, sourcePath })),
  ).toEqual([
    { path: "usr", sourcePath: undefined },
    { path: "usr/lib", sourcePath: "usr//lib" },
    { path: "usr/lib/libc.so", sourcePath: "usr/./lib/libc.so" },
    { path: "init", sourcePath: "/./init" },
  ]);
  expect(result.coverage[0]?.limitations).toEqual([
    expect.stringContaining("1 cpio member name(s) are absolute"),
    expect.stringContaining(
      '3 cpio member name(s) have empty or "." folder segments',
    ),
  ]);
  expect(result.coverage[0]?.status).toBe("complete");
});

it("reports device nodes and FIFOs as omissions", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "dev", mode: CPIO_MODES.directory },
      {
        name: "dev/console",
        mode: CPIO_MODES.characterDevice,
        rdevMajor: 5,
        rdevMinor: 1,
      },
      { name: "run/initctl", mode: CPIO_MODES.fifo },
    ]),
  );
  expect(result.entries.map((entry) => entry.path)).toEqual(["dev"]);
  expect(result.omissions).toEqual([
    { path: "dev/console", kind: "character-device" },
    { path: "run/initctl", kind: "fifo" },
  ]);
  expect(result.coverage[0]?.status).toBe("complete");
});

it("shares the one stored range among the names of a hard-link group", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "bin/true", mode: CPIO_MODES.executable, ino: 9, nlink: 3 },
      { name: "bin/false", mode: CPIO_MODES.executable, ino: 9, nlink: 3 },
      {
        name: "bin/busybox",
        mode: CPIO_MODES.executable,
        ino: 9,
        nlink: 3,
        data: "shared",
      },
      { name: "bin/other", mode: CPIO_MODES.executable, ino: 10, nlink: 2 },
    ]),
  );
  expect(result.coverage[0]?.status).toBe("complete");
  expect(Object.fromEntries(result.contents)).toEqual({
    "bin/true": "shared",
    "bin/false": "shared",
    "bin/busybox": "shared",
    "bin/other": "",
  });
  const stored = result.entries[2]!.byteOffset;
  expect(result.entries[0]).toMatchObject({
    byteOffset: stored,
    declaredSize: 6,
    formatMetadata: { file_size: 0, link_data_offset: stored },
  });
  expect(result.entries[2]?.formatMetadata).not.toHaveProperty(
    "link_data_offset",
  );
});

it("lists names without contents when a hard-link group stores bytes twice", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "a", mode: CPIO_MODES.file, ino: 7, nlink: 3, data: "one" },
      { name: "b", mode: CPIO_MODES.file, ino: 7, nlink: 3 },
      { name: "c", mode: CPIO_MODES.file, ino: 7, nlink: 3, data: "two" },
    ]),
  );
  expect(result.entries.map(({ path, kind }) => ({ path, kind }))).toEqual([
    { path: "a", kind: "file" },
    { path: "b", kind: "metadata" },
    { path: "c", kind: "file" },
  ]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        expect.stringContaining("1 cpio hard-link group(s) store bytes"),
      ],
    },
  ]);
});

it("reports conflicting stored hard-link bodies even without empty aliases", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "first", mode: CPIO_MODES.file, ino: 7, nlink: 2, data: "one" },
      { name: "second", mode: CPIO_MODES.file, ino: 7, nlink: 2, data: "two" },
    ]),
  );
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        expect.stringContaining("1 cpio hard-link group(s) store bytes"),
      ],
    },
  ]);
  expect(Object.fromEntries(result.contents)).toEqual({
    first: "one",
    second: "two",
  });
});

it("keeps hard-link groups apart in concatenated archives", async () => {
  const result = await inspect(
    Buffer.concat([
      cpioArchive([
        { name: "early/a", mode: CPIO_MODES.file, ino: 1, nlink: 2 },
      ]),
      cpioArchive([
        { name: "late/b", mode: CPIO_MODES.file, ino: 1, nlink: 2, data: "x" },
      ]),
    ]),
  );
  expect(Object.fromEntries(result.contents)).toEqual({
    "early/a": "",
    "late/b": "x",
  });
});

it("reads every archive of a buffer whose archives are separated by zero padding", async () => {
  const result = await inspect(
    Buffer.concat([
      cpioArchive([
        {
          name: "kernel/x86/microcode/GenuineIntel.bin",
          mode: 0o100644,
          data: "ucode",
        },
      ]),
      Buffer.alloc(512),
      cpioArchive(tree, 4),
    ]),
  );
  expect(result.coverage[0]?.status).toBe("complete");
  expect(result.contents.get("kernel/x86/microcode/GenuineIntel.bin")).toBe(
    "ucode",
  );
  expect(result.contents.get("init")).toBe("#!/bin/sh\n");
  expect(result.entries.at(-1)?.formatMetadata).toMatchObject({
    archive_index: 1,
  });
  expect(result.metadata).toMatchObject({
    archive_count: 2,
    end_state: "trailer",
  });
});

it("stops at data after the trailer that is not another newc archive", async () => {
  const first = cpioArchive([
    { name: "kernel/firmware.bin", mode: CPIO_MODES.file, data: "fw" },
  ]);
  const gzip = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0]);
  const result = await inspect(Buffer.concat([first, gzip]));
  expect(result.contents.get("kernel/firmware.bin")).toBe("fw");
  expect(result.metadata).toMatchObject({
    archive_count: 1,
    end_state: "trailing-data",
    end_offset: first.length,
  });
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `Bytes after the cpio trailer at byte ${String(first.length)} are not a newc archive and were not read; a Linux initramfs image may continue with a compressed archive here.`,
      ],
    },
  ]);
});

it("reports an archive without a trailer as unknown coverage", async () => {
  const body = cpioRecord({ name: "init", mode: CPIO_MODES.file, data: "x" });
  const result = await inspect(body);
  expect(result.contents.get("init")).toBe("x");
  expect(result.metadata).toMatchObject({
    end_state: "eof",
    end_offset: body.length,
  });
  expect(result.coverage[0]).toEqual({
    status: "unknown",
    limitations: [
      `The cpio archive ends at byte ${String(body.length)} without a TRAILER!!! record.`,
    ],
  });
});

it.each([
  {
    label: "a member whose data runs past the end",
    tail: cpioRecord({
      name: "big",
      mode: CPIO_MODES.file,
      data: "abcdefgh",
    }).subarray(0, 120),
    state: "truncated",
    detail: "Truncated cpio member",
  },
  {
    label: "a header cut short",
    tail: cpioRecord({ name: "next", mode: CPIO_MODES.file }).subarray(0, 60),
    state: "truncated",
    detail: "Truncated cpio header",
  },
  {
    label: "a header with another magic",
    tail: Buffer.concat([Buffer.from("070707"), Buffer.alloc(104, 0x30)]),
    state: "malformed",
    detail: "Invalid cpio header magic",
  },
  {
    label: "a name without its terminating NUL",
    tail: cpioRecord({
      name: "x",
      mode: CPIO_MODES.file,
      rawName: Buffer.from("abcd"),
    }),
    state: "malformed",
    detail: "Unterminated cpio member name",
  },
  {
    label: "a trailer that declares file bytes",
    tail: cpioRecord({ name: CPIO_TRAILER_NAME, mode: 0, data: "hidden" }),
    state: "malformed",
    detail: "cpio trailer declares file bytes",
  },
])(
  "keeps earlier members and stops at $label",
  async ({ tail, state, detail }) => {
    const first = cpioRecord({
      name: "first",
      mode: CPIO_MODES.file,
      data: "1",
    });
    const result = await inspect(Buffer.concat([first, tail]));
    expect(result.failure).toBeUndefined();
    expect(result.contents.get("first")).toBe("1");
    expect(result.metadata).toMatchObject({
      end_state: state,
      end_offset: first.length,
    });
    expect(result.coverage[0]).toEqual({
      status: "unknown",
      limitations: [`${detail} at byte ${String(first.length)}.`],
    });
  },
);

it("counts names that are not safe paths and leaves coverage unknown", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "../escape", mode: CPIO_MODES.file, data: "x" },
      {
        name: "",
        rawName: Buffer.from([0xff, 0xfe, 0x00]),
        mode: CPIO_MODES.file,
      },
      { name: "ok", mode: CPIO_MODES.file, data: "y" },
    ]),
  );
  expect(result.entries.map((entry) => entry.path)).toEqual(["ok"]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "2 cpio member name(s) could not be decoded or represented as safe paths.",
      ],
    },
  ]);
});

it.each([
  ["after a member name", { name: "ab", data: "abcd" }, 114],
  ["after file data", { name: "a", data: "x" }, 115],
])(
  "keeps members and reports unknown coverage for nonzero alignment padding %s",
  async (_gap, first, nonzero) => {
    const bytes = cpioArchive([
      { ...first, mode: CPIO_MODES.file },
      { name: "init", mode: CPIO_MODES.executable, data: "#!/bin/sh" },
    ]);
    bytes[nonzero] = 0x41;
    const result = await inspect(bytes);
    expect(result.entries.map(({ path }) => path)).toEqual([
      first.name,
      "init",
    ]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toContain(
      `The first nonzero byte in cpio alignment padding is at byte ${String(nonzero)}. It is outside the declared member names and file data.`,
    );
  },
);

it("reports crc checksums as stored without verifying them", async () => {
  const result = await inspect(
    cpioArchive([
      {
        name: "a",
        mode: CPIO_MODES.file,
        data: "x",
        magic: "070702",
        check: 7,
      },
    ]),
  );
  expect(result.entries[0]?.formatMetadata).toMatchObject({ check: 7 });
  expect(result.metadata).toMatchObject({ variants: ["crc", "newc"] });
  expect(result.coverage[0]?.limitations).toEqual([
    "cpio crc checksums are reported as stored and were not verified.",
  ]);
});

it("refuses a file without a newc header", async () => {
  const result = await inspect(Buffer.from("070707not-newc"));
  expect(result.failure).toMatchObject({
    message: expect.stringContaining("Invalid cpio newc signature"),
  });
  expect(result.entries).toEqual([]);
});

it.each([
  { label: "name", record: { name: "abcdefgh", mode: CPIO_MODES.file } },
  {
    label: "symlink target",
    record: { name: "l", mode: CPIO_MODES.symlink, data: "abcdefgh" },
  },
])(
  "reports and recovers the exact path_bytes admission for a $label",
  async ({ record }) => {
    const bytes = cpioArchive([record]);
    for (const allowance of [8, 9]) {
      const result = await inspect(bytes, {
        ...DEFAULT_CPIO_READER_LIMITS,
        path_bytes: allowance,
      });
      expect(result.failure).toBeUndefined();
      expect(result.coverage[0]?.status).toBe("complete");
    }
    const refused = await inspect(bytes, {
      ...DEFAULT_CPIO_READER_LIMITS,
      path_bytes: 7,
    });
    expect(refused.failure).toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.cpio.path_bytes",
        effective_value: 7,
        required_value: 8,
      },
    });
    expect(refused.entries).toHaveLength(0);
    expect(refused.coverage[0]?.status).toBe("unknown");
    expect(refused.metadata).toMatchObject({ end_state: "limit" });
  },
);

it("stops at the retained metadata allowance after publishing earlier members", async () => {
  const records = Array.from({ length: 4 }, (_, index) => ({
    name: `file-${String(index)}`,
    mode: CPIO_MODES.file,
    data: "x",
  }));
  const refused = await inspect(cpioArchive(records), {
    ...DEFAULT_CPIO_READER_LIMITS,
    metadata_bytes: 1100,
  });
  expect(refused.failure).toMatchObject({
    reason: "limit",
    readerLimit: { parameter: "artifact_limits.cpio.metadata_bytes" },
  });
  expect(refused.entries.map((entry) => entry.path)).toEqual([
    "file-0",
    "file-1",
  ]);
  expect(refused.coverage[0]?.status).toBe("unknown");
});

it.each([
  { label: "safe", name: `dir/${"a".repeat(600)}` },
  { label: "unsafe", name: `../${"a".repeat(600)}` },
])(
  "refuses a $label name longer than the remaining metadata allowance before decoding it",
  async ({ name }) => {
    const refused = await inspect(
      cpioArchive([
        { name: "kept", mode: CPIO_MODES.file, data: "x" },
        { name, mode: CPIO_MODES.file, data: "y" },
      ]),
      { ...DEFAULT_CPIO_READER_LIMITS, path_bytes: 4096, metadata_bytes: 2048 },
    );
    expect(refused.failure).toMatchObject({
      reason: "limit",
      readerLimit: { parameter: "artifact_limits.cpio.metadata_bytes" },
    });
    expect(refused.entries.map((entry) => entry.path)).toEqual(["kept"]);
    expect(refused.metadata).toMatchObject({ end_state: "limit" });
    expect(refused.coverage[0]?.status).toBe("unknown");
  },
);

it.each([
  { label: "regular file", mode: CPIO_MODES.file, data: "hidden" },
  { label: "symlink", mode: CPIO_MODES.symlink, data: "target" },
])(
  "reports a $label recorded at the archive root as an unsafe name",
  async (record) => {
    for (const rootName of [".", "./", "/"]) {
      const result = await inspect(
        cpioArchive([
          { name: rootName, mode: record.mode, data: record.data },
          { name: "kept", mode: CPIO_MODES.file, data: "x" },
        ]),
      );
      expect(result.failure).toBeUndefined();
      expect(result.entries.map((entry) => entry.path)).toEqual(["kept"]);
      expect(result.metadata).toMatchObject({ end_state: "trailer" });
      expect(result.coverage[0]?.status).toBe("unknown");
      expect(result.coverage[0]?.limitations).toContain(
        "1 cpio member name(s) could not be decoded or represented as safe paths.",
      );
    }
  },
);

it.each([".", "etc"])(
  "reports unread bytes declared by directory %s and leaves coverage unknown",
  async (name) => {
    const result = await inspect(
      cpioArchive([
        { name, mode: CPIO_MODES.directory, data: "hidden" },
        { name: "kept", mode: CPIO_MODES.file, data: "x" },
      ]),
    );
    expect(result.failure).toBeUndefined();
    expect(result.contents.get("kept")).toBe("x");
    expect(result.metadata).toMatchObject({ end_state: "trailer" });
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toContain(
      "1 cpio directory record(s) declare file bytes; those bytes were not read.",
    );
  },
);

it("reads a trailer alone as a complete, empty archive", async () => {
  const result = await inspect(cpioTrailer());
  expect(result.entries).toEqual([]);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(result.metadata).toMatchObject({
    record_count: 1,
    end_state: "trailer",
  });
});

it("charges every name of a hard link against the expansion allowance", async () => {
  const body = "x".repeat(100);
  const aliases = Array.from({ length: 4 }, (_, index) => ({
    name: `alias-${String(index)}`,
    mode: CPIO_MODES.file,
    ino: 3,
    nlink: 5,
  }));
  const bytes = cpioArchive([
    ...aliases,
    { name: "stored", mode: CPIO_MODES.file, ino: 3, nlink: 5, data: body },
  ]);

  const admitted = await inspect(bytes, undefined, 500);
  expect(admitted.failure).toBeUndefined();
  expect(admitted.contents.get("alias-3")).toBe(body);

  const refused = await inspect(bytes, undefined, 499);
  expect(refused.failure).toMatchObject({
    reason: "limit",
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: 499,
      required_value: 500,
    },
  });
  expect(refused.entries.map(({ path, kind }) => `${path}:${kind}`)).toEqual([
    "alias-0:file",
    "alias-1:file",
    "alias-2:file",
    "alias-3:metadata",
    "stored:file",
  ]);
  expect(refused.metadata).toMatchObject({ end_state: "limit" });
  expect(refused.coverage[0]?.status).toBe("unknown");
});

it("reports the full hard-link expansion need when the first alias is refused", async () => {
  const body = "x".repeat(100);
  const bytes = cpioArchive([
    ...Array.from({ length: 10 }, (_, index) => ({
      name: `alias-${String(index)}`,
      mode: CPIO_MODES.file,
      ino: 7,
      nlink: 11,
    })),
    { name: "stored", mode: CPIO_MODES.file, ino: 7, nlink: 11, data: body },
  ]);

  const refused = await inspect(bytes, undefined, 100);
  expect(refused.failure).toMatchObject({
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: 100,
      required_value: 1100,
    },
  });

  const admitted = await inspect(bytes, undefined, 1100);
  expect(admitted.failure).toBeUndefined();
  expect(admitted.contents.get("alias-9")).toBe(body);
});

it("stops at the expansion allowance on stored member bytes", async () => {
  const refused = await inspect(
    cpioArchive([
      { name: "a", mode: CPIO_MODES.file, data: "1234" },
      { name: "b", mode: CPIO_MODES.file, data: "5678" },
    ]),
    undefined,
    6,
  );
  expect(refused.failure).toMatchObject({
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      lower_bound: 8,
    },
  });
  expect(
    (refused.failure as { readerLimit: object }).readerLimit,
  ).not.toHaveProperty("required_value");
  expect(refused.entries.map((entry) => entry.path)).toEqual(["a"]);
});

it("reports a hard-link expansion total as a lower bound when another archive follows", async () => {
  const body = "x".repeat(100);
  const first = cpioArchive([
    { name: "alias", mode: CPIO_MODES.file, ino: 9, nlink: 2 },
    { name: "stored", mode: CPIO_MODES.file, ino: 9, nlink: 2, data: body },
  ]);
  const second = cpioArchive([
    { name: "later", mode: CPIO_MODES.file, data: "y" },
  ]);

  const refused = await inspect(Buffer.concat([first, second]), undefined, 100);
  expect(refused.failure).toMatchObject({
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      lower_bound: 200,
    },
  });
  expect(
    (refused.failure as { readerLimit: object }).readerLimit,
  ).not.toHaveProperty("required_value");
  expect(refused.metadata).toMatchObject({ end_state: "limit" });

  const alone = await inspect(first, undefined, 100);
  expect(alone.failure).toMatchObject({
    boundary: "capacity",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      required_value: 200,
    },
  });
});

it("lists a hard link without contents when the walk stops before its bytes", async () => {
  const alias = cpioRecord({
    name: "bin/true",
    mode: CPIO_MODES.executable,
    ino: 9,
    nlink: 2,
  });
  const stored = cpioRecord({
    name: "bin/busybox",
    mode: CPIO_MODES.executable,
    ino: 9,
    nlink: 2,
    data: "shared",
  });
  const result = await inspect(
    Buffer.concat([alias, stored.subarray(0, stored.length - 8)]),
  );
  expect(result.entries.map(({ path, kind }) => ({ path, kind }))).toEqual([
    { path: "bin/true", kind: "metadata" },
  ]);
  expect(result.metadata).toMatchObject({ end_state: "truncated" });
  expect(result.coverage[0]?.limitations).toContain(
    "1 cpio hard-link group(s) had no stored bytes before the walk stopped; their names that store no bytes are listed without contents.",
  );
});

it("serves a hard link's bytes stored under a name that is left out", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "bin/true", mode: CPIO_MODES.executable, ino: 9, nlink: 2 },
      {
        name: "../escape",
        mode: CPIO_MODES.executable,
        ino: 9,
        nlink: 2,
        data: "shared",
      },
    ]),
  );
  expect(Object.fromEntries(result.contents)).toEqual({
    "bin/true": "shared",
  });
  expect(result.coverage[0]?.limitations).toEqual([
    "1 cpio member name(s) could not be decoded or represented as safe paths.",
  ]);
});

it("reports a NUL-only member name and keeps adjacent files", async () => {
  const result = await inspect(
    cpioArchive([
      { name: "/", mode: CPIO_MODES.directory },
      { name: "", mode: CPIO_MODES.file, rawName: Buffer.alloc(1), data: "x" },
      { name: "next", mode: CPIO_MODES.file, data: "y" },
    ]),
  );
  expect(result.failure).toBeUndefined();
  expect(Object.fromEntries(result.contents)).toEqual({ next: "y" });
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "1 cpio member name(s) could not be decoded or represented as safe paths.",
      ],
    },
  ]);
});

it("leaves the required name length unknown when the prefix contains no NUL", async () => {
  const name = "longer-entry";
  const bytes = cpioArchive([
    {
      name,
      rawName: Buffer.concat([Buffer.from(name), Buffer.alloc(4096)]),
      mode: CPIO_MODES.file,
      data: "x",
    },
  ]);
  const refused = await inspect(bytes, {
    ...DEFAULT_CPIO_READER_LIMITS,
    path_bytes: 4,
  });
  expect(refused.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.cpio.path_bytes",
      effective_value: 4,
    },
  });
  expect(refused.failure).not.toHaveProperty("readerLimit.required_value");
  const admitted = await inspect(bytes, {
    ...DEFAULT_CPIO_READER_LIMITS,
    path_bytes: name.length,
  });
  expect(admitted.coverage[0]?.status).toBe("complete");
  expect(Object.fromEntries(admitted.contents)).toEqual({ [name]: "x" });
});

it("reads names whose fields are padded with extra NUL bytes", async () => {
  const padded = (name: string, padding: number) =>
    Buffer.concat([Buffer.from(name), Buffer.alloc(padding + 1)]);
  const result = await inspect(
    Buffer.concat([
      cpioRecord({
        name: "init",
        rawName: padded("init", 37),
        mode: CPIO_MODES.executable,
        data: "#!/bin/sh\n",
      }),
      cpioRecord({
        name: "bad",
        rawName: Buffer.from("bad\0x\0"),
        mode: CPIO_MODES.file,
        data: "?",
      }),
      cpioRecord({
        name: "TRAILER!!!",
        rawName: padded("TRAILER!!!", 5),
        mode: 0,
      }),
    ]),
    { ...DEFAULT_CPIO_READER_LIMITS, path_bytes: 4 },
  );
  expect(result.failure).toBeUndefined();
  expect(Object.fromEntries(result.contents)).toEqual({ init: "#!/bin/sh\n" });
  expect(result.metadata).toMatchObject({ end_state: "trailer" });
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "1 cpio member name(s) could not be decoded or represented as safe paths.",
      ],
    },
  ]);
});

it("extracts regular files and hard-link names byte for byte, leaving out other members", async () => {
  const busybox = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 0, 255]);
  const init = Buffer.from("#!/bin/sh\nexec /bin/sh\n");
  const path = await createTestTempFile(
    "rea-cpio-",
    "initramfs.cpio",
    cpioArchive([
      { name: ".", mode: CPIO_MODES.directory, ino: 1 },
      { name: "bin", mode: CPIO_MODES.directory, ino: 2 },
      { name: "bin/cat", mode: CPIO_MODES.executable, ino: 3, nlink: 2 },
      {
        name: "bin/busybox",
        mode: CPIO_MODES.executable,
        ino: 3,
        nlink: 2,
        data: busybox,
      },
      { name: "bin/sh", mode: CPIO_MODES.symlink, ino: 4, data: "busybox" },
      { name: "/init", mode: CPIO_MODES.executable, ino: 5, data: init },
      { name: "dev", mode: CPIO_MODES.directory, ino: 6 },
      {
        name: "dev/console",
        mode: CPIO_MODES.characterDevice,
        ino: 7,
        rdevMajor: 5,
        rdevMinor: 1,
      },
      { name: "run/initctl", mode: CPIO_MODES.fifo, ino: 8 },
    ]),
  );

  const inventory = await scanCanonicalArtifactInventory(path);
  expect(
    inventory.occurrences
      .filter((row) => row.entry_kind === "file")
      .map((row) => row.logical_path)
      .sort(),
  ).toEqual([".", "bin/busybox", "bin/cat", "init"]);

  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "cpio",
      outputRoot: join(path, "..", "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(extracted.containment_verified).toBe(true);
    for (const [name, data] of [
      ["bin/busybox", busybox],
      ["bin/cat", busybox],
      ["init", init],
    ] as const)
      expect(
        (await readFile(join(extracted.output_root, name))).equals(data),
      ).toBe(true);
    const written = await readdir(extracted.output_root, { recursive: true });
    expect(written).not.toContain("dev/console");
    expect(written).not.toContain("run/initctl");
  } finally {
    await resourceScope.close();
  }
});

it("charges hard-link bodies stored under rejected names against the metadata allowance", async () => {
  const records = Array.from({ length: 8 }, (_, index) => ({
    name: `../escape-${String(index)}`,
    mode: CPIO_MODES.file,
    ino: 100 + index,
    nlink: 2,
    data: "x",
  }));
  const bytes = cpioArchive(records);
  const admitted = await inspect(bytes, {
    ...DEFAULT_CPIO_READER_LIMITS,
    metadata_bytes: 8 * 256,
  });
  expect(admitted.failure).toBeUndefined();
  expect(admitted.metadata).toMatchObject({ end_state: "trailer" });

  const refused = await inspect(bytes, {
    ...DEFAULT_CPIO_READER_LIMITS,
    metadata_bytes: 8 * 256 - 1,
  });
  expect(refused.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.cpio.metadata_bytes",
      required_value: 8 * 256,
    },
  });
  expect(refused.metadata).toMatchObject({ end_state: "limit" });
  expect(refused.coverage[0]?.status).toBe("unknown");
});
