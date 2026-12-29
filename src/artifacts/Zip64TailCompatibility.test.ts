import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";
import {
  optionalZip64Archive,
  zip64TailInsideClassicComment,
} from "../../tests/fixtures/optionalZip64.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { fixtureArtifact } from "../../tests/fixtures/artifactMetadata.js";
import { ZipArtifactReader } from "../resources/index.js";
import { readZipView } from "../application/desktop/DesktopZipView.js";
import { vsixPackageFixture } from "../vsix/VsixPackage.fixture.js";
import { parseVsixPackage } from "../vsix/VsixPackageParser.js";
import { inspectVsixPackageInputSchema } from "../domain/vsix/vsixPackage.js";
import { nugetNupkgFixture } from "../nuget/NugetNupkg.fixture.js";
import { parseNugetNupkg } from "../nuget/NugetNupkgParser.js";
import { inspectNugetNupkgInputSchema } from "../domain/nuget/nupkg.js";
import { bufferByteSource } from "../domain/byteSource.js";

it("keeps file-backed member bytes and the source digest beside a split-disk marker in the comment", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("alpha\n"), { level: 0 });
  await writer.add("b.txt", new TextReader("bravo\n"), { level: 0 });
  const comment = Buffer.alloc(22);
  comment.writeUInt32LE(0x06054b50);
  comment.writeUInt16LE(1, 4);
  comment.writeUInt32LE(0xffffffff, 12);
  const { bytes } = optionalZip64Archive(await writer.close(), {
    firstRecordBytes: 76,
    comment,
  });
  const original = Buffer.from(bytes);
  const root = await createTestTempDirectory("rea-optional-zip64-");
  const path = join(root, "sample.zip");
  await writeFile(path, bytes);
  const reader = new ZipArtifactReader(path, "zip");
  try {
    const entries = await collectEntries(reader);
    expect(entries.map((e) => e.path)).toEqual(["a.txt", "b.txt"]);
    for (const [index, entry] of entries.entries())
      expect((await buffer(await reader.open(entry))).toString()).toBe(
        ["alpha\n", "bravo\n"][index],
      );
  } finally {
    await reader.close();
  }
  expect(
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  ).toBe(createHash("sha256").update(original).digest("hex"));
});

it("uses the same optional ZIP64 framing for VSIX package inspection", async () => {
  const { bytes } = optionalZip64Archive(await vsixPackageFixture(), {
    firstRecordBytes: 76,
  });
  const input = inspectVsixPackageInputSchema.parse({
    path: "/artifacts/sample.vsix",
  });
  const result = await parseVsixPackage(
    bytes,
    fixtureArtifact(input.path, bytes),
    input,
  );
  expect(result.package_identity).toMatchObject({
    name: "hello",
    publisher: "demo",
    version: "1.2.3",
  });
});

it("uses the same optional ZIP64 framing for NuGet package inspection", async () => {
  const { bytes } = optionalZip64Archive(await nugetNupkgFixture(), {
    firstRecordBytes: 76,
  });
  const input = inspectNugetNupkgInputSchema.parse({
    path: "/artifacts/sample.nupkg",
  });
  const result = await parseNugetNupkg(
    bufferByteSource(bytes),
    fixtureArtifact(input.path, bytes),
    input,
  );
  expect(result.identity).toMatchObject({
    id: "Demo.Package",
    version: "1.2.3",
  });
});

it("keeps the desktop archive view's member digests and content", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("alpha\n"), { level: 0 });
  await writer.add("b.txt", new TextReader("bravo\n"), { level: 0 });
  const { bytes } = optionalZip64Archive(await writer.close(), {
    firstRecordBytes: 76,
  });
  const view = await readZipView(bytes);
  expect(view).toMatchObject({
    ok: true,
    value: {
      entry_count: 2,
      truncated: false,
      entries: [
        {
          name: "a.txt",
          sha256: createHash("sha256").update("alpha\n").digest("hex"),
          view_error: null,
        },
        {
          name: "b.txt",
          sha256: createHash("sha256").update("bravo\n").digest("hex"),
          view_error: null,
        },
      ],
    },
  });
});

it("does not promote a ZIP64-shaped comment without a central directory into an ambiguous archive", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("alpha\n"), { level: 0 });
  await writer.add("b.txt", new TextReader("bravo\n"), { level: 0 });
  const bytes = zip64TailInsideClassicComment(await writer.close());
  const root = await createTestTempDirectory("rea-zip64-comment-");
  const path = join(root, "comment.zip");
  await writeFile(path, bytes);
  const reader = new ZipArtifactReader(path, "zip");
  try {
    const entries = await collectEntries(reader);
    expect(entries.map(({ path }) => path)).toEqual(["a.txt", "b.txt"]);
    for (const [index, entry] of entries.entries())
      expect((await buffer(await reader.open(entry))).toString()).toBe(
        ["alpha\n", "bravo\n"][index],
      );
  } finally {
    await reader.close();
  }
  expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
});

it("distinguishes a cut empty ZIP64 footer from an impossible record size", async () => {
  const { bytes } = optionalZip64Archive(
    await new ZipWriter(new Uint8ArrayWriter()).close(),
  );
  expect(bytes).toHaveLength(98);
  const invalid = Buffer.from(bytes.subarray(0, 56));
  invalid.writeBigUInt64LE(43n, 4);
  const refusal = async (data: Buffer) => {
    const path = await createTestTempFile("rea-empty-zip64-", "a.zip", data);
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    return collectEntries(reader).catch((cause: unknown) => cause);
  };
  expect(await refusal(bytes.subarray(0, -1))).toMatchObject({
    reason: "truncated",
    parseFailure: {
      format: "zip",
      offset: 0,
      field: "directory",
      extent: { availableBytes: 97, requiredBytes: 98 },
    },
  });
  const malformed = await refusal(invalid);
  expect(malformed).toMatchObject({ reason: "malformed" });
  expect(malformed).not.toHaveProperty("parseFailure.extent");
});
