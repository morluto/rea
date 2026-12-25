import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  zipArchive,
  type ZipMember,
} from "../domain/desktop/zipArchive.fixture.js";
import {
  APPLET_AID,
  javaCardApplets,
  javaCardHeader,
  PACKAGE_AID,
} from "../domain/java/javaCardCap.fixture.js";
import { extractArtifact } from "../artifacts/extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import { ZipArtifactReader } from "./ZipArtifactReader.js";

const HEADER: ZipMember = {
  name: "com/example/javacard/Header.cap",
  data: javaCardHeader(),
};
const APPLET: ZipMember = {
  name: "com/example/javacard/Applet.cap",
  data: javaCardApplets(),
};
const METHOD: ZipMember = {
  name: "com/example/javacard/Method.cap",
  data: Buffer.alloc(300),
};

const observe = async (members: readonly ZipMember[]) => {
  const reader = new ZipArtifactReader(
    await createTestTempFile("rea-java-card-", "a.cap", zipArchive(members)),
    "zip",
  );
  try {
    expect(await collectEntries(reader)).toHaveLength(members.length);
    return reader.formatMetadata();
  } finally {
    await reader.close();
  }
};

it("reports package, applets and component sizes", async () => {
  expect(
    await observe([{ name: "META-INF/MANIFEST.MF" }, HEADER, APPLET, METHOD]),
  ).toEqual({
    kind: "java-card-cap",
    header_status: "read",
    format_version: "2.2",
    flags: 4,
    package: { aid: PACKAGE_AID, version: "1.5", name: "com/example/wallet" },
    applet_status: "read",
    applets: [{ aid: APPLET_AID, install_method_offset: 0x10 }],
    component_count: 3,
    components: [
      { name: "Header", path: HEADER.name, size: javaCardHeader().length },
      { name: "Applet", path: APPLET.name, size: javaCardApplets().length },
      { name: "Method", path: METHOD.name, size: 300 },
    ],
  });
});

it.each([
  ["absent", [HEADER], { header_status: "read", applet_status: "absent" }],
  [
    "unreadable",
    [{ ...HEADER, crc: 0 }, APPLET],
    { header_status: "unreadable", package: null, applet_status: "read" },
  ],
  [
    "malformed",
    [HEADER, { ...APPLET, data: Buffer.alloc(9) }],
    { applet_status: "malformed", applets: [] },
  ],
  [
    "oversized",
    [HEADER, { ...APPLET, data: Buffer.alloc(65_539) }],
    { applet_status: "malformed" },
  ],
  [
    "ambiguous",
    [HEADER, { ...HEADER, name: "other/javacard/Header.cap" }, APPLET],
    { header_status: "ambiguous", applet_status: "ambiguous", package: null },
  ],
])(
  "keeps the ZIP inventory when a component is %s",
  async (_name, members, facts) => {
    expect(await observe(members)).toMatchObject(facts);
  },
);

it("adds nothing to a ZIP without a Java Card header", async () => {
  expect(await observe([APPLET, { name: "Header.cap" }])).toBeUndefined();
});

it("inventories and extracts a CAP file through the registered workflows", async () => {
  const members = [HEADER, APPLET, METHOD];
  const path = await createTestTempFile(
    "rea-java-card-",
    "a.cap",
    zipArchive(members),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({ kind: "java-card-cap", component_count: 3 });

  const resourceScope = new ArtifactResourceScope();
  try {
    const { output_root: root } = await extractArtifact({
      inputPath: path,
      inputFormat: "zip",
      outputRoot: join(dirname(path), "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    for (const [name, expected] of [
      [HEADER.name, javaCardHeader()],
      [APPLET.name, javaCardApplets()],
      [METHOD.name, Buffer.alloc(300)],
    ] as const)
      expect((await readFile(join(root, name))).equals(expected)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});
