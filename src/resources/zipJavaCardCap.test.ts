import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ZipReader } from "@zip.js/zip.js";
import { expect, it, vi } from "vitest";

import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  zipArchive,
  type ZipMember,
} from "../domain/desktop/zipArchive.fixture.js";
import {
  APPLET_AID,
  extendedJavaCardComponents,
  javaCardApplets,
  javaCardHeader,
  PACKAGE_AID,
} from "../domain/java/javaCardCap.fixture.js";
import { extractArtifact } from "../artifacts/extraction/ArtifactExtraction.js";
import { ArtifactEntryContentUnavailable } from "./ArtifactReader.js";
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

it("reports an extended Applet as unsupported and keeps directory facts", async () => {
  const { header, applet } = extendedJavaCardComponents();
  const extendedHeader = { ...HEADER, data: header };
  const extendedApplet = { ...APPLET, data: applet };
  expect(await observe([extendedHeader, extendedApplet])).toMatchObject({
    header_status: "unsupported",
    format_version: "2.3",
    applet_status: "unsupported",
    applets: [],
    component_count: 2,
  });
  expect(await observe([extendedHeader])).toMatchObject({
    applet_status: "absent",
  });
  expect(
    await observe([extendedHeader, { ...extendedApplet, crc: 0 }]),
  ).toMatchObject({
    applet_status: "unreadable",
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

it("keeps unmatched applet components in the inventory without assigning them to the package", async () => {
  const unrelatedApplet = { ...APPLET, name: "other/javacard/Applet.cap" };
  const withoutApplet = await observe([unrelatedApplet, HEADER]);
  expect(withoutApplet).toMatchObject({
    header_status: "read",
    applet_status: "absent",
    applets: [],
    component_count: 2,
    components: [{ path: unrelatedApplet.name }, { path: HEADER.name }],
  });
});

it("reads a package applet when a different directory also has an applet component", async () => {
  const unrelatedApplet = { ...APPLET, name: "other/javacard/Applet.cap" };
  expect(await observe([unrelatedApplet, HEADER, APPLET])).toMatchObject({
    header_status: "read",
    applet_status: "read",
    applets: [{ aid: APPLET_AID, install_method_offset: 0x10 }],
    component_count: 3,
  });
});

it("keeps component identities unknown when the ZIP has unlisted members", async () => {
  const path = await createTestTempFile(
    "rea-java-card-",
    "a.cap",
    zipArchive([HEADER, { ...APPLET, listed: false }, METHOD]),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "java-card-cap",
    header_status: "incomplete-directory",
    applet_status: "incomplete-directory",
    package: null,
    applets: [],
    component_count: 2,
    components: [{ path: HEADER.name }, { path: METHOD.name }],
  });
});

it.each([
  ["header", HEADER, APPLET, "header_status"],
  ["applet", APPLET, HEADER, "applet_status"],
] as const)(
  "keeps an intact sibling when the ZIP cannot verify the %s",
  async (_name, damaged, sibling, status) => {
    const path = await createTestTempFile(
      "rea-java-card-",
      "a.cap",
      zipArchive([{ ...damaged, crc: 0 }, sibling]),
    );
    await expect(scanCanonicalArtifactInventory(path)).rejects.toThrow(
      /CRC32/i,
    );
    const snapshot = await scanCanonicalArtifactInventory(path, {
      integrity: "record-and-continue",
    });
    expect(
      snapshot.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ kind: "java-card-cap", [status]: "unreadable" });
    expect(
      snapshot.occurrences.find((row) => row.logical_path === damaged.name),
    ).toMatchObject({ hash_status: "unavailable" });
    expect(
      snapshot.occurrences.find((row) => row.logical_path === sibling.name)
        ?.artifact_id,
    ).toEqual(expect.any(String));
  },
);

it("still refuses a CRC mismatch in other ZIP member content", async () => {
  const path = await createTestTempFile(
    "rea-java-card-",
    "a.cap",
    zipArchive([HEADER, { ...METHOD, crc: 0 }]),
  );
  await expect(
    scanCanonicalArtifactInventory(path, { integrity: "record-and-continue" }),
  ).rejects.toThrow(/CRC32/i);
});

it.each([
  ["no header", []],
  [
    "a header from another package",
    [{ ...HEADER, name: "other/javacard/Header.cap" }],
  ],
] as const)(
  "refuses a damaged applet when the ZIP has %s",
  async (_name, other) => {
    const path = await createTestTempFile(
      "rea-java-card-",
      "ordinary.zip",
      zipArchive([{ ...APPLET, crc: 0 }, ...other]),
    );
    await expect(
      scanCanonicalArtifactInventory(path, {
        integrity: "record-and-continue",
      }),
    ).rejects.toThrow(/CRC32/i);
  },
);

it("reuses a listed Header index when reopening the same Applet member", async () => {
  const path = await createTestTempFile(
    "rea-java-card-",
    "a.cap",
    zipArchive([{ ...APPLET, crc: 0 }, HEADER]),
  );
  const reader = new ZipArtifactReader(path, "zip", {
    integrity: "record-and-continue",
  });
  try {
    const applet = (await collectEntries(reader)).find(
      (entry) => entry.path === APPLET.name,
    );
    if (applet === undefined) throw new Error("Expected the listed Applet");
    const walk = vi.spyOn(ZipReader.prototype, "getEntriesGenerator");
    try {
      for (const read of [1, 2]) {
        const contents = await reader.open(applet);
        await expect(
          contents.toArray(),
          `read ${String(read)}`,
        ).rejects.toBeInstanceOf(ArtifactEntryContentUnavailable);
      }
      expect(walk).toHaveBeenCalledTimes(1);
    } finally {
      walk.mockRestore();
    }
  } finally {
    await reader.close();
  }
});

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

it("reports undefined header flag bits as unknown coverage while keeping readable facts", async () => {
  const controlPath = await createTestTempFile(
    "rea-java-card-",
    "control.cap",
    zipArchive([HEADER, APPLET, METHOD]),
  );
  const control = await scanCanonicalArtifactInventory(controlPath);
  expect(control.coverage.status).toBe("complete");

  const headerBytes = javaCardHeader({ flags: 0x14 });
  const members: readonly ZipMember[] = [
    { ...HEADER, data: headerBytes },
    APPLET,
    METHOD,
  ];
  const path = await createTestTempFile(
    "rea-java-card-",
    "a.cap",
    zipArchive(members),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual([
    ...control.limitations,
    "Java Card header flags set undefined bits 0x10; they are reported but not interpreted.",
  ]);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "java-card-cap",
    header_status: "read",
    flags: 0x14,
    package: { aid: PACKAGE_AID, version: "1.5", name: "com/example/wallet" },
    applet_status: "read",
    applets: [{ aid: APPLET_AID, install_method_offset: 0x10 }],
    component_count: 3,
  });
  expect(
    snapshot.occurrences
      .map((row) => row.logical_path)
      .filter((logicalPath) => logicalPath !== ".")
      .toSorted(),
  ).toEqual([APPLET.name, HEADER.name, METHOD.name].toSorted());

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
      [HEADER.name, headerBytes],
      [APPLET.name, javaCardApplets()],
      [METHOD.name, Buffer.alloc(300)],
    ] as const)
      expect((await readFile(join(root, name))).equals(expected)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("reports undefined header flag bits alongside an extended unsupported header", async () => {
  const { header, applet } = extendedJavaCardComponents();
  const controlPath = await createTestTempFile(
    "rea-java-card-",
    "extended-control.cap",
    zipArchive([
      { ...HEADER, data: header },
      { ...APPLET, data: applet },
    ]),
  );
  const control = await scanCanonicalArtifactInventory(controlPath);
  expect(control.coverage.status).toBe("complete");

  const extendedWithUnknown = Buffer.from(header);
  extendedWithUnknown[9] = 0x18;
  const path = await createTestTempFile(
    "rea-java-card-",
    "extended.cap",
    zipArchive([
      { ...HEADER, data: extendedWithUnknown },
      { ...APPLET, data: applet },
    ]),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual([
    ...control.limitations,
    "Java Card header flags set undefined bits 0x10; they are reported but not interpreted.",
  ]);
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "java-card-cap",
    header_status: "unsupported",
    flags: 0x18,
    applet_status: "unsupported",
    applets: [],
    component_count: 2,
  });
});
