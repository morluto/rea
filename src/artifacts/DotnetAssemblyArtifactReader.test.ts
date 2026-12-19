import { expect, it } from "vitest";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { readArtifactEntriesWithFailure } from "../../tests/fixtures/artifactEntries.js";
import {
  DEFAULT_DOTNET_ASSEMBLY_READER_LIMITS,
  type DotnetAssemblyReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  buildManagedPeFixture,
  buildNativePeFixture,
} from "../dotnet/ManagedPe.fixture.js";
import { openRegularFile } from "../filesystem/RegularFile.js";
import type { ArtifactEntry } from "../resources/index.js";
import { ArtifactEmbeddedFormatProbes } from "./ArtifactEmbeddedFormatProbes.js";
import { DotnetAssemblyArtifactReader } from "./DotnetAssemblyArtifactReader.js";
import { hasEmbeddedManagedResources } from "./inventory/classify.js";

const inspect = async (
  bytes: Buffer,
  limits?: Partial<DotnetAssemblyReaderLimits>,
) => {
  const path = await createTestTempFile(
    "rea-dotnet-assembly-",
    "App.dll",
    bytes,
  );
  const reader = new DotnetAssemblyArtifactReader(path, undefined, {
    ...DEFAULT_DOTNET_ASSEMBLY_READER_LIMITS,
    ...limits,
  });
  return readArtifactEntriesWithFailure(reader);
};

const cliHeader = (bytes: Buffer): number =>
  bytes.indexOf(Buffer.of(72, 0, 0, 0, 2, 0, 5, 0, 0, 0x21, 0, 0));

it("lists an embedded manifest resource as its stored bytes", async () => {
  const data = Buffer.from("resource payload");
  const result = await inspect(buildManagedPeFixture({ resourceData: data }));
  expect(result.failure).toBeUndefined();
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({
    path: "Fixture.resources",
    kind: "file",
    declaredSize: data.length,
    executable: null,
    formatMetadata: {
      kind: "dotnet-assembly-resource",
      resource_name: "Fixture.resources",
      token: "0x28000001",
      visibility: "private",
      declared_offset: 0,
    },
  });
  expect(result.contents.get("Fixture.resources")?.equals(data)).toBe(true);
  expect(result.metadata).toMatchObject({
    kind: "dotnet-assembly",
    resource_count: 1,
    embedded_count: 1,
    linked_resources: [],
    resources_directory: { size: 4 + data.length },
  });
});

it("names a linked resource without listing bytes it does not hold", async () => {
  const result = await inspect(
    buildManagedPeFixture({
      resourceImplementationRaw: (1 << 2) | 1,
      references: ["Satellite"],
    }),
  );
  expect(result.entries).toEqual([]);
  expect(result.metadata).toMatchObject({
    resource_count: 1,
    embedded_count: 0,
    linked_resources: [
      {
        resource_name: "Fixture.resources",
        token: "0x28000001",
        implementation_token: "0x23000001",
      },
    ],
  });
  expect(result.coverage).toEqual([
    {
      status: "complete",
      limitations: [
        "1 manifest resource(s) are linked from another file or assembly; their bytes are not in this module.",
      ],
    },
  ]);
});

it("skips a resource whose length overruns the Resources directory", async () => {
  const bytes = buildManagedPeFixture({ resourceData: Buffer.from("abc") });
  const cli = cliHeader(bytes);
  bytes.writeUInt32LE(5, cli + 28);
  const result = await inspect(bytes);
  expect(result.entries).toEqual([]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "1 embedded resource(s) lie outside the CLI Resources directory.",
      ],
    },
  ]);
});

it("lists nothing when the CLI header declares no Resources directory", async () => {
  const bytes = buildManagedPeFixture();
  const cli = cliHeader(bytes);
  bytes.writeUInt32LE(0, cli + 24);
  bytes.writeUInt32LE(0, cli + 28);
  const result = await inspect(bytes);
  expect(result.entries).toEqual([]);
  expect(result.metadata).toMatchObject({ resources_directory: null });
  expect(result.coverage[0]?.status).toBe("unknown");
});

it("refuses resource rows or metadata over their limits", async () => {
  const bytes = buildManagedPeFixture();
  const count = await inspect(bytes, { resource_count: 0 });
  expect(count.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_assembly.resource_count",
      effective_value: 0,
      required_value: 1,
      unit: "count",
    },
  });
  const metadata = await inspect(bytes, { metadata_bytes: 16 });
  expect(metadata.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_assembly.metadata_bytes",
      effective_value: 16,
      unit: "bytes",
    },
  });
});

it("refuses a file that is not a managed image", async () => {
  const result = await inspect(buildNativePeFixture());
  expect(result.failure).toMatchObject({ reason: "unsupported" });
});

it("counts a row whose implementation index is invalid once", async () => {
  const result = await inspect(
    buildManagedPeFixture({ resourceImplementationRaw: 3 }),
  );
  expect(result.entries).toEqual([]);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "1 manifest resource row(s) have an invalid implementation index.",
      ],
    },
  ]);
});

it("lists every embedded resource in its directory range", async () => {
  const result = await inspect(
    buildManagedPeFixture({
      resourceData: Buffer.from("first"),
      extraResources: [
        { name: "App.g.resources", data: Buffer.from("second!") },
        { name: "Strings.resources", data: Buffer.alloc(0) },
      ],
    }),
  );
  expect(result.coverage[0]?.status).toBe("complete");
  expect(
    Object.fromEntries(
      [...result.contents].map(([path, bytes]) => [path, bytes.toString()]),
    ),
  ).toEqual({
    "Fixture.resources": "first",
    "App.g.resources": "second!",
    "Strings.resources": "",
  });
});

it("names its own controls for the decode budget and retained names", async () => {
  const bytes = buildManagedPeFixture();
  const budget = await inspect(bytes, { representation_bytes: 1 });
  expect(budget.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_assembly.representation_bytes",
      effective_value: 1,
      unit: "bytes",
    },
  });
  const names = await inspect(
    buildManagedPeFixture({
      extraResources: [{ name: "Second.resources", data: Buffer.of(1) }],
    }),
    { retained_name_bytes: 20 },
  );
  expect(names.entries).toEqual([]);
  expect(names.failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.dotnet_assembly.retained_name_bytes",
      effective_value: 20,
      required_value: 33,
      unit: "bytes",
    },
  });
});

it("skips a row whose name cannot be read and keeps the others", async () => {
  const bytes = buildManagedPeFixture({
    extraResources: [{ name: "Kept.resources", data: Buffer.from("kept") }],
  });
  bytes[bytes.indexOf(Buffer.from("Fixture.resources"))] = 0xff;
  const result = await inspect(bytes);
  expect(result.failure).toBeUndefined();
  expect(result.entries.map(({ path }) => path)).toEqual(["Kept.resources"]);
  expect(result.contents.get("Kept.resources")?.toString()).toBe("kept");
  expect(result.metadata).toMatchObject({ resource_count: 2 });
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        "1 manifest resource row(s) cannot be read and were skipped.",
      ],
    },
  ]);
});

it("reads the directories classification located for the same file", async () => {
  const bytes = buildManagedPeFixture();
  const path = await createTestTempFile(
    "rea-dotnet-assembly-",
    "App.dll",
    bytes,
  );
  const source = await openRegularFile(path, { symlinks: "reject" });
  const cli = cliHeader(bytes);
  const metadata = {
    offset: bytes.indexOf(Buffer.from("BSJB")),
    size: bytes.readUInt32LE(cli + 12),
  };
  const reader = new DotnetAssemblyArtifactReader(path, {
    kind: "dotnet-assembly",
    source,
    location: { metadata, resources: null },
  });
  try {
    const entries: ArtifactEntry[] = [];
    for await (const entry of reader.entries()) entries.push(entry);
    expect(entries).toEqual([]);
    expect(reader.formatMetadata()).toMatchObject({
      embedded_count: 1,
      resources_directory: null,
    });
  } finally {
    await reader.close();
    await source.handle.close();
  }
});

it("reports the same CLI header truncation in inspection and extraction admission", async () => {
  const bytes = buildManagedPeFixture();
  const cli = cliHeader(bytes);
  const path = await createTestTempFile(
    "rea-dotnet-assembly-",
    "App.dll",
    bytes.subarray(0, cli + 40),
  );
  const result = await readArtifactEntriesWithFailure(
    new DotnetAssemblyArtifactReader(path),
  );
  const failure = {
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "dotnet-assembly",
      offset: cli,
      field: "cli-header",
      extent: { availableBytes: 40, requiredBytes: 72 },
    },
  };
  expect(result.entries).toEqual([]);
  expect(result.failure).toMatchObject(failure);

  const source = await openRegularFile(path, { symlinks: "reject" });
  try {
    const probes = new ArtifactEmbeddedFormatProbes(path, source);
    await expect(hasEmbeddedManagedResources(probes)).rejects.toMatchObject(
      failure,
    );
  } finally {
    await source.handle.close();
  }
});
