import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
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

const inspect = async (bytes: Buffer) => {
  const path = await createTestTempFile("rea-ar-", "archive.bin", bytes);
  const reader = new ArArtifactReader(path);
  const entries: ArtifactEntry[] = [];
  const coverage: ArtifactReaderTraversal[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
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
