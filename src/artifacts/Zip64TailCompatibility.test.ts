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
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { fixtureArtifact } from "../../tests/fixtures/artifactEvidence.js";
import { ZipArtifactReader } from "../resources/index.js";
import { readZipView } from "../application/desktop/DesktopZipView.js";
import { vsixPackageFixture } from "../vsix/VsixPackage.fixture.js";
import { parseVsixPackage } from "../vsix/VsixPackageParser.js";
import { inspectVsixPackageInputSchema } from "../domain/vsix/vsixPackage.js";
import { nugetNupkgFixture } from "../nuget/NugetNupkg.fixture.js";
import { parseNugetNupkg } from "../nuget/NugetNupkgParser.js";
import { inspectNugetNupkgInputSchema } from "../domain/nuget/nupkg.js";
import { bufferByteSource } from "../domain/byteSource.js";

it("keeps file-backed member bytes, physical offsets and the source digest", async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("alpha\n"), { level: 0 });
  await writer.add("b.txt", new TextReader("bravo\n"), { level: 0 });
  const { bytes } = optionalZip64Archive(await writer.close(), {
    firstRecordBytes: 76,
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
