import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  DEFAULT_AR_READER_LIMITS,
  type ArReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { AR_MAGIC } from "../domain/arFormat.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../resources/index.js";
import { ArArtifactReader } from "./ArArtifactReader.js";

const member = (
  name: string,
  body: string,
  size = Buffer.byteLength(body),
): Buffer => {
  const header = [
    name.padEnd(16),
    "0".padEnd(12),
    "10".padEnd(6),
    "20".padEnd(6),
    "100644".padEnd(8),
    String(size).padEnd(10),
    "`\n",
  ].join("");
  const contents = Buffer.from(body);
  return Buffer.concat([
    Buffer.from(header),
    contents,
    contents.length % 2 === 0 ? Buffer.alloc(0) : Buffer.from("\n"),
  ]);
};

const inspect = async (bytes: Buffer, limits?: ArReaderLimits) => {
  const path = await createTestTempFile("rea-ar-", "archive.bin", bytes);
  const reader = new ArArtifactReader(path, undefined, limits);
  const entries: ArtifactEntry[] = [];
  const coverage: ArtifactReaderTraversal[] = [];
  try {
    let failure: unknown;
    try {
      for await (const entry of reader.entries(undefined, {
        onCoverage: (value) => coverage.push(value),
      }))
        entries.push(entry);
    } catch (cause) {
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
      failure,
      coverage,
      contents,
      metadata: reader.formatMetadata(),
      path,
    };
  } finally {
    await reader.close();
  }
};

it("reads GNU and BSD long names and aligns stored member ranges", async () => {
  const result = await inspect(
    Buffer.concat([
      AR_MAGIC,
      member("/", "index"),
      member("//", "very-long-gnu-name.o/\n"),
      member("/0", "one"),
      member("#1/20", "very-long-bsd-name.otwo"),
      member("last.o/", "three"),
    ]),
  );
  expect([...result.contents]).toEqual([
    ["very-long-gnu-name.o", "one"],
    ["very-long-bsd-name.o", "two"],
    ["last.o", "three"],
  ]);
  expect(result.metadata).toEqual({
    kind: "ar",
    archive_kind: "regular",
    symbol_tables: 1,
  });
  expect(result.entries[0]?.formatMetadata).toMatchObject({
    mode: 0o100644,
    uid: 10,
    gid: 20,
    member_bytes: 3,
  });
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(await parseBinaryTarget(result.path)).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "ar" },
  });
});

it("preserves earlier entries when a later member is truncated", async () => {
  const result = await inspect(
    Buffer.concat([
      AR_MAGIC,
      member("first.o/", "ok"),
      member("truncated.o/", "x", 30),
    ]),
  );
  expect([...result.contents]).toEqual([["first.o", "ok"]]);
  expect(result.coverage).toMatchObject([
    {
      status: "unknown",
      limitations: [expect.stringContaining("Truncated ar member")],
    },
  ]);
});

it("keeps thin external paths as declarations without opening their files", async () => {
  const result = await inspect(
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      member("//", "../missing/long-object-name.o/\n"),
      member("/0", "", 11),
      member("/0", "", 19),
    ]),
  );
  expect(result.contents.size).toBe(0);
  expect(result.metadata?.archive_kind).toBe("thin");
  expect(result.coverage[0]?.status).toBe("complete");
  expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject([
    {
      external: true,
      source_path: "../missing/long-object-name.o",
      member_bytes: 11,
    },
    {
      external: true,
      source_path: "../missing/long-object-name.o",
      member_bytes: 19,
    },
  ]);
});

it("preserves Debian package recognition ahead of generic ar", async () => {
  const path = await createTestTempFile(
    "rea-ar-",
    "package.bin",
    Buffer.concat([AR_MAGIC, member("debian-binary", "2.0\n")]),
  );
  expect(await parseBinaryTarget(path)).toMatchObject({
    ok: true,
    value: { format: "deb" },
  });
});

it("preserves filename spaces and treats interior NULs as unreadable", async () => {
  const result = await inspect(
    Buffer.concat([
      AR_MAGIC,
      member(" leading.o/", "a"),
      member("space.o /", "b"),
      member("//", " long-name.o /\n"),
      member("/0", "c"),
      member("#1/10", "bsd.o \0\0\0\0d"),
      member("#1/3", "a\0be"),
    ]),
  );
  expect([...result.contents]).toEqual([
    [" leading.o", "a"],
    ["space.o ", "b"],
    [" long-name.o ", "c"],
    ["bsd.o ", "d"],
  ]);
  expect(result.coverage[0]?.status).toBe("unknown");
});

it("does not classify a leading-space debian-binary as Debian", async () => {
  const result = await inspect(
    Buffer.concat([AR_MAGIC, member(" debian-binary/", "2.0\n")]),
  );
  expect(await parseBinaryTarget(result.path)).toMatchObject({
    ok: true,
    value: { format: "ar" },
  });
});

it.each(["", "garbage"])(
  "keeps unknown executable permission for mode %s",
  async (mode) => {
    const bytes = member("file.o/", "data");
    bytes.write(mode.padEnd(8), 40, "ascii");
    const result = await inspect(Buffer.concat([AR_MAGIC, bytes]));
    expect(result.entries[0]).toMatchObject({
      executable: null,
      formatMetadata: { mode: null },
    });
  },
);

it.each([
  {
    field: "header_count",
    exact: 2,
    prefix: 1,
    parts: [member("one/", "a"), member("two/", "b")],
  },
  {
    field: "name_bytes",
    exact: 6,
    prefix: 1,
    parts: [member("one/", "a"), member("#1/6", "long.ob")],
  },
  {
    field: "name_bytes",
    exact: 6,
    prefix: 0,
    parts: [member("//", "long.o/\n"), member("/0", "b")],
  },
  {
    field: "name_table_bytes",
    exact: 8,
    prefix: 1,
    parts: [member("one/", "a"), member("//", "long.o/\n"), member("/0", "b")],
  },
  {
    field: "retained_name_bytes",
    exact: 24,
    prefix: 1,
    parts: [member("//", "long.o/\n"), member("/0", "b"), member("/0", "c")],
  },
] as const)(
  "reports and recovers the exact $field admission",
  async ({ field, exact, prefix, parts }) => {
    const bytes = Buffer.concat([AR_MAGIC, ...parts]);
    for (const allowance of [exact, exact + 1]) {
      const result = await inspect(bytes, {
        ...DEFAULT_AR_READER_LIMITS,
        [field]: allowance,
      });
      expect(result.failure).toBeUndefined();
      expect(result.coverage[0]?.status).toBe("complete");
    }
    const refused = await inspect(bytes, {
      ...DEFAULT_AR_READER_LIMITS,
      [field]: exact - 1,
    });
    expect(refused.failure).toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: `artifact_limits.ar.${field}`,
        effective_value: exact - 1,
        required_value: exact,
      },
    });
    expect(refused.entries).toHaveLength(prefix);
    expect(refused.coverage[0]?.status).toBe("unknown");
  },
);

it("preserves distinct nested thin-archive declarations without opening either archive", async () => {
  const result = await inspect(
    Buffer.concat([
      Buffer.from("!<thin>\n"),
      member("//", "missing-archive.a/\n"),
      member("/0:84", "", 123),
      member("/0:208", "", 456),
    ]),
  );
  expect(result.entries.map((entry) => entry.formatMetadata)).toMatchObject([
    {
      source_path: "missing-archive.a",
      nested_member_offset: 84,
      member_bytes: 123,
      external: true,
    },
    {
      source_path: "missing-archive.a",
      nested_member_offset: 208,
      member_bytes: 456,
      external: true,
    },
  ]);
  expect(result.contents.size).toBe(0);
  expect(result.coverage[0]?.status).toBe("complete");
});

it.each([false, true])(
  "keeps a table-referenced reserved filename as a member (thin=%s)",
  async (thin) => {
    const result = await inspect(
      Buffer.concat([
        thin ? Buffer.from("!<thin>\n") : AR_MAGIC,
        member("//", "__.SYMDEF/\n"),
        member("/0", thin ? "" : "data", 4),
        member("next.o/", thin ? "" : "next", 4),
      ]),
    );
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.formatMetadata).toMatchObject({
      source_path: "__.SYMDEF",
      external: thin,
    });
    expect(result.metadata?.symbol_tables).toBe(0);
    expect(result.coverage[0]?.status).toBe("complete");
  },
);

it("reports the complete GNU name length so one suggested increase recovers", async () => {
  const name = "long-name".repeat(20);
  const archive = Buffer.concat([
    AR_MAGIC,
    member("//", `${name}/\n`),
    member("/0", "data"),
  ]);
  const refused = await inspect(archive, {
    ...DEFAULT_AR_READER_LIMITS,
    name_bytes: 8,
  });
  expect(refused.failure).toMatchObject({
    readerLimit: { required_value: Buffer.byteLength(name) },
  });
  const admitted = await inspect(archive, {
    ...DEFAULT_AR_READER_LIMITS,
    name_bytes: Buffer.byteLength(name),
  });
  expect(admitted.failure).toBeUndefined();
  expect([...admitted.contents.keys()]).toEqual([name]);
});

it("retains malformed-name coverage and replaces cached table facts with each new table", async () => {
  const result = await inspect(
    Buffer.concat([
      AR_MAGIC,
      member("//", "unterminated"),
      ...Array.from({ length: 512 }, () => member("/0", "")),
      member("//", "first-name.o/\n"),
      member("/0", "one"),
      member("//", "other-name.o/\n"),
      member("/0", "two"),
    ]),
  );
  expect([...result.contents]).toEqual([
    ["first-name.o", "one"],
    ["other-name.o", "two"],
  ]);
  expect(result.coverage[0]?.status).toBe("unknown");
  expect(result.coverage[0]?.limitations).toContain(
    "512 ar member name(s) could not be decoded or represented as safe paths.",
  );
});
