import { scanCanonicalWithMemberAccessInScope } from "./inventory/scanCanonical.js";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanCanonicalArtifactInventory,
} from "../../tests/fixtures/artifactInventory.js";
import { withArtifactResourceScope } from "../../tests/fixtures/artifactResourceScope.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { bufferByteSource } from "../domain/byteSource.js";
import { locateSquirrelSetupPayload } from "../domain/squirrel/squirrelSetupPayload.js";
import type { ArtifactReaderTraversal } from "../resources/index.js";
import {
  appendedPackageImage,
  setupImagesWithUnreadPayload,
  squirrelBundle,
  squirrelFullPackage,
  squirrelSetupImage,
  zipOf,
} from "../squirrel/SquirrelPackage.fixture.js";
import { SquirrelSetupArtifactReader } from "./SquirrelSetupArtifactReader.js";

const write = async (name: string, bytes: Buffer): Promise<string> => {
  const path = join(await createTestTempDirectory("rea-squirrel-setup-"), name);
  await writeFile(path, bytes);
  return path;
};

it("inventories the DATA/131 bundle members of a Setup.exe", async () => {
  const { bundle } = await squirrelBundle();
  const graph = await inventoryArtifact(
    await write("DemoSetup.exe", squirrelSetupImage(bundle)),
  );
  expect(graph.manifest.root_format).toBe("squirrel-setup");
  expect(graph.coverage.status).toBe("complete");
  expect(
    graph.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [row.logical_path, row.artifact_format, row.hash_status]),
  ).toEqual([
    ["DemoApp-1.2.3-full.nupkg", "zip", "verified"],
    ["RELEASES", "file", "verified"],
    ["Update.exe", "unknown", "verified"],
  ]);
  expect(graph.limitations.join(" ")).toContain("DATA/131 PE resource");
});

it("extracts the full package from a Setup.exe selected as a PE", async () => {
  const { bundle, fullPackage } = await squirrelBundle();
  const path = await write("DemoSetup.exe", squirrelSetupImage(bundle));
  const snapshot = await scanCanonicalArtifactInventory(path);
  const selected = snapshot.occurrences
    .filter((row) => row.logical_path === "DemoApp-1.2.3-full.nupkg")
    .map((row) => row.occurrence_id);
  expect(selected).toHaveLength(1);
  const output = join(
    await createTestTempDirectory("rea-squirrel-out-"),
    "out",
  );
  const extracted = await materializeArtifactInventory(
    {
      inputPath: path,
      inputFormat: "pe",
      outputRoot: output,
      occurrenceIds: selected,
      environment: process.env,
      integrityPolicy: "fail",
    },
    path,
    snapshot,
  );
  expect(extracted.artifacts.map((row) => row.relative_path)).toEqual([
    "DemoApp-1.2.3-full.nupkg",
  ]);
  expect(
    (await readFile(join(output, "DemoApp-1.2.3-full.nupkg"))).equals(
      fullPackage,
    ),
  ).toBe(true);
});

it("relocates the bundle when constructed without a classification admission", async () => {
  const { bundle, fullPackage } = await squirrelBundle();
  const reader = new SquirrelSetupArtifactReader(
    await write("Setup.exe", squirrelSetupImage(bundle)),
  );
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    const pkg = entries.find(
      (entry) => entry.path === "DemoApp-1.2.3-full.nupkg",
    );
    if (pkg === undefined) throw new Error("package member is missing");
    expect((await buffer(await reader.open(pkg))).equals(fullPackage)).toBe(
      true,
    );
  } finally {
    await reader.close();
  }
});

it("lists a bundle member written on Windows under its recorded name", async () => {
  const name = "packages\\DemoApp-1.2.3-full.nupkg";
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(name, new TextReader("synthetic package"), {
    msDosCompatible: true,
    versionMadeBy: 20,
  });
  const graph = await inventoryArtifact(
    await write(
      "DemoSetup.exe",
      squirrelSetupImage(Buffer.from(await writer.close())),
    ),
  );
  expect(
    graph.occurrences
      .slice(1)
      .map((row) => [row.logical_path, row.source_path, row.hash_status]),
  ).toEqual([[name, undefined, "verified"]]);
});

it.each([
  ["languages", "has 2 language entries; the first was read"],
  ["overlay", "also carries a ZIP at the start of its overlay"],
  ["unlocatedOverlay", "an appended payload was not looked for"],
] as const)(
  "keeps an unread payload in the inventory's coverage (%s)",
  async (image, limitation) => {
    const { bundle } = await squirrelBundle();
    const path = await write(
      "DemoSetup.exe",
      setupImagesWithUnreadPayload(bundle)[image],
    );
    const graph = await inventoryArtifact(path);
    expect(graph.manifest.root_format).toBe("squirrel-setup");
    expect(graph.occurrences).toHaveLength(4);
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations.join(" ")).toContain(limitation);

    const reader = new SquirrelSetupArtifactReader(path);
    const coverage: ArtifactReaderTraversal[] = [];
    try {
      for await (const _entry of reader.entries(undefined, {
        onCoverage: (value) => coverage.push(value),
      }))
        void _entry;
    } finally {
      await reader.close();
    }
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [expect.stringContaining(limitation)],
      },
    ]);
  },
);

it("reports bytes after the bundle's ZIP directory as unaccounted", async () => {
  const { bundle } = await squirrelBundle();
  const graph = await inventoryArtifact(
    await write(
      "DemoSetup.exe",
      squirrelSetupImage(Buffer.concat([bundle, Buffer.alloc(64, 0xaa)])),
    ),
  );
  expect(graph.coverage.status).toBe("unknown");
  expect(graph.limitations.join(" ")).toContain(
    `does not account for 64 byte(s) in 1 range(s) after the central directory records, first at offset ${String(bundle.length)}`,
  );
});

it("never writes a hostile bundle member outside the output root", async () => {
  const bundle = await zipOf([
    { name: "../../evil-full.nupkg", data: "evil" },
    { name: "RELEASES", data: "" },
  ]);
  const path = await write("DemoSetup.exe", squirrelSetupImage(bundle));
  const outputRoot = join(
    await createTestTempDirectory("rea-squirrel-out-"),
    "out",
  );
  let inventoryError: unknown;
  try {
    const snapshot = await scanCanonicalArtifactInventory(path);
    await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "pe",
        outputRoot,
        occurrenceIds: snapshot.occurrences.map((row) => row.occurrence_id),
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
  } catch (cause: unknown) {
    inventoryError = cause;
  }
  expect(inventoryError).toBeDefined();
  await expect(
    access(join(outputRoot, "..", "evil-full.nupkg")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps a PE without a DATA/131 bundle an executable", async () => {
  const graph = await inventoryArtifact(
    await write(
      "VeloSetup.exe",
      appendedPackageImage(await squirrelFullPackage({ appRoot: "lib/app/" })),
    ),
  );
  expect(graph.manifest.root_format).toBe("pe");
});

it("extracts an overlay package from a copy of its reported payload range", async () => {
  const image = appendedPackageImage(
    await squirrelFullPackage({ appRoot: "lib/app/" }),
  );
  const { payload } = await locateSquirrelSetupPayload(bufferByteSource(image));
  if (payload === undefined) throw new Error("overlay payload is missing");
  expect(payload.location).toBe("overlay");
  const graph = await inventoryArtifact(
    await write(
      "VeloApp-full.nupkg",
      image.subarray(payload.offset, payload.offset + payload.bytes),
    ),
  );
  expect(graph.manifest.root_format).toBe("zip");
  expect(graph.occurrences).toContainEqual(
    expect.objectContaining({
      logical_path: "lib/app/resources/app.asar",
      hash_status: "verified",
    }),
  );
});

it("refuses a Setup.exe reader whose file has no bundle", async () => {
  const reader = new SquirrelSetupArtifactReader(
    await write(
      "plain.exe",
      appendedPackageImage(await squirrelFullPackage({ appRoot: "lib/app/" })),
    ),
  );
  try {
    await expect(async () => {
      for await (const _entry of reader.entries()) void _entry;
    }).rejects.toMatchObject({ reason: "unsupported" });
  } finally {
    await reader.close();
  }
});

it.each(["squirrel", "velopack"] as const)(
  "preserves native PE facts while classifying %s",
  async (kind) => {
    const { bundle } = await squirrelBundle();
    const bytes =
      kind === "squirrel"
        ? squirrelSetupImage(bundle)
        : appendedPackageImage(
            await squirrelFullPackage({ appRoot: "lib/app/" }),
          );
    const path = await write("Setup.exe", bytes);
    await withArtifactResourceScope((resourceScope) =>
      scanCanonicalWithMemberAccessInScope(
        path,
        { resourceScope },
        async (snapshot, members) => {
          expect(snapshot.manifest.root_format).toBe(
            kind === "squirrel" ? "squirrel-setup" : "pe",
          );
          expect(members.rootNativeFacts).toEqual({
            nativeFormat: "pe",
            malformedPe: false,
          });
        },
      ),
    );
  },
);
