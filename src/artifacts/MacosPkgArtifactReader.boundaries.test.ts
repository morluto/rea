import { writeFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { describe, expect, it } from "vitest";

import {
  artifactPreparationRecoveryCases,
  artifactReaderLifecycleCases,
} from "../../tests/fixtures/artifactReaderLifecycle.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { MacosPkgArtifactReader } from "./MacosPkgArtifactReader.js";
import {
  buildComponentPackage,
  buildProductArchive,
  buildXar,
  truncatedPkgHeader,
} from "./macosPkg/MacosPkg.fixture.js";

const fixture = (bytes: Buffer, name = "fixture.pkg"): Promise<string> =>
  createTestTempFile("rea-macos-pkg-boundary-", name, bytes);

it("rejects a source changed after inventory was prepared", async () => {
  const bytes = buildProductArchive();
  const path = await fixture(bytes);
  const reader = new MacosPkgArtifactReader(path);
  try {
    const listed = await collectEntries(reader);
    const file = listed.find((entry) => entry.path === "Distribution");
    await writeFile(path, Buffer.concat([bytes, Buffer.from([0])]));
    await expect(reader.open(file!)).rejects.toMatchObject({
      reason: "integrity",
    });
  } finally {
    await reader.close();
  }
});

it("does not treat a truncated header as a hard reader crash", async () => {
  const reader = new MacosPkgArtifactReader(
    await fixture(truncatedPkgHeader(), "truncated.pkg"),
  );
  try {
    const listed = await collectEntries(reader);
    expect(listed).toEqual([]);
    expect(reader.formatMetadata()?.refusals[0]?.code).toBe("truncated-header");
  } finally {
    await reader.close();
  }
});

it("reopens a payload member after a cancelled stream", async () => {
  const path = await fixture(buildProductArchive());
  const reader = new MacosPkgArtifactReader(path);
  try {
    const listed = await collectEntries(reader);
    const hello = listed.find(
      (entry) => entry.path === "Component.pkg/Payload/usr/local/rea/hello.txt",
    );
    const controller = new AbortController();
    const reason = new Error("cancel member bytes");
    const stream = await reader.open(hello!, controller.signal);
    controller.abort(reason);
    await expect(buffer(stream)).rejects.toMatchObject({
      reason: "cancelled",
    });
    expect((await buffer(await reader.open(hello!))).toString("utf8")).toBe(
      "hello from payload\n",
    );
  } finally {
    await reader.close();
  }
});

artifactReaderLifecycleCases({
  image: () => buildComponentPackage(),
  createReader: (path, admitted) => new MacosPkgArtifactReader(path, admitted),
});

artifactPreparationRecoveryCases({
  image: () => buildComponentPackage(),
  createReader: (path, admitted) => new MacosPkgArtifactReader(path, admitted),
});

describe("XAR table of contents checksum", () => {
  const bytes = () =>
    buildXar({ files: [{ path: "PackageInfo", bytes: Buffer.from("x") }] });

  it("reports a stored checksum that does not match the TOC", async () => {
    const original = bytes();
    const control = await scanCanonicalArtifactInventory(
      await createTestTempFile("rea-xar-checksum-", "clean.pkg", original),
    );
    const altered = Buffer.from(original);
    const at = altered.length - 21;
    altered.writeUInt8(altered.readUInt8(at) ^ 0xff, at);
    const snapshot = await scanCanonicalArtifactInventory(
      await createTestTempFile("rea-xar-checksum-", "altered.pkg", altered),
    );
    const stored = altered.subarray(at, at + 20).toString("hex");
    const computed = original.subarray(at, at + 20).toString("hex");
    const message = `The stored XAR TOC sha1 checksum ${stored} does not match the computed ${computed}; the table of contents may be damaged or altered.`;
    expect(control.limitations.join()).not.toContain("TOC sha1 checksum");
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations).toContain(message);
    expect(snapshot.occurrences.map((row) => row.logical_path)).toEqual(
      control.occurrences.map((row) => row.logical_path),
    );
  });
});
