import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";

import { projectCliAnalysisResult } from "../../../../src/cli/projectCliAnalysisResult.js";
import { createDirectAnalysis } from "../../../../src/composition/directAnalysis.js";
import { artifactInspectionResultSchema } from "../../../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../../../src/domain/evidence.js";
import { tarFixture } from "../../../fixtures/tar.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const { runProviderAnalysis } = createDirectAnalysis({});

type Members = Readonly<Record<string, number>>;

const zip = async (members: Members): Promise<Buffer> => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [name, size] of Object.entries(members))
    await writer.add(name, new Uint8ArrayReader(new Uint8Array(size)));
  return Buffer.from(await writer.close());
};

const withUnreadableMember = (archive: Buffer, name: string): Buffer => {
  const bytes = Buffer.from(archive);
  const headers = [
    { signature: 0x0403_4b50, method: 8, nameLength: 26, name: 30 },
    { signature: 0x0201_4b50, method: 10, nameLength: 28, name: 46 },
  ];
  for (const header of headers)
    for (let at = 0; at + header.name <= bytes.length; at += 1) {
      if (bytes.readUInt32LE(at) !== header.signature) continue;
      const start = at + header.name;
      const end = start + bytes.readUInt16LE(at + header.nameLength);
      if (bytes.toString("utf8", start, end) === name)
        bytes.writeUInt16LE(20, at + header.method);
    }
  return bytes;
};

const tar = (members: Members): Buffer =>
  tarFixture(
    Object.entries(members).map(([name, size]) => ({
      name,
      data: Buffer.alloc(size),
    })),
  );

const inspect = async (name: string, bytes: Buffer) => {
  const directory = await createTestTempDirectory("rea-firmware-archive-");
  const path = join(directory, name);
  await writeFile(path, bytes);
  const evidence = parseEvidence(
    await runProviderAnalysis(path, "inspect_artifact", {}).then(
      projectCliAnalysisResult,
    ),
  );
  const { next_probes: probes, substeps } =
    artifactInspectionResultSchema.parse(evidence.normalized_result);
  return {
    probes,
    occurrences: substeps[0]?.evidence.normalized_result.occurrences ?? [],
  };
};

it.each([
  [
    "a router update",
    "archer.zip",
    () =>
      zip({
        "A7_V5/How to upgrade.pdf": 90_000,
        "A7_V5/a7v5_us-up-ver1.bin": 40_000,
      }),
    "A7_V5/a7v5_us-up-ver1.bin",
  ],
  [
    "a camera update with an uppercase name",
    "camera.zip",
    () => zip({ "RLC-510A.PAK": 40_000 }),
    "RLC-510A.PAK",
  ],
  [
    "a storage box whose file has a version for a name",
    "nas.zip",
    () => zip({ "DLINK_DNS320L.1.09b06(3.07.0111.2017)": 1024 * 1024 }),
    "DLINK_DNS320L.1.09b06(3.07.0111.2017)",
  ],
  [
    "a router image in a TAR file",
    "fritz.image",
    async () =>
      tar({
        "./var/install": 17_000,
        "./var/tmp/kernel.image": 20_000,
        "./var/tmp/filesystem.image": 40_000,
      }),
    "var/tmp/filesystem.image",
  ],
])(
  "names the unpacker and the member to read for %s",
  async (_name, file, bytes, member) => {
    const { probes, occurrences } = await inspect(file, await bytes());
    const row = occurrences.find(({ logical_path }) => logical_path === member);
    expect(row).toBeDefined();
    expect(probes.map(({ operation }) => operation)).toEqual([
      "extract_firmware",
      "extract_artifact",
    ]);
    expect(probes[0]?.rationale).toContain(
      JSON.stringify(member.slice(member.lastIndexOf("/") + 1)),
    );
    expect(probes[1]?.rationale).toContain(row?.occurrence_id);
  },
);

it.each([
  ["a desktop program", { "setup.exe": 90_000, "readme.txt": 20_000 }],
  ["small data files", { "icons.bin": 4_000, "table.dat": 900 }],
  [
    "an Office document",
    { "[Content_Types].xml": 900, "word/embeddings/oleObject1.bin": 90_000 },
  ],
])("leaves the advice out for %s", async (_name, members) => {
  expect((await inspect("files.zip", await zip(members))).probes).toEqual([]);
});

it("suggests extracting only a member whose bytes REA can read", async () => {
  const both = await inspect(
    "update.zip",
    withUnreadableMember(
      await zip({ "system.img": 90_000, "boot.bin": 40_000 }),
      "system.img",
    ),
  );
  const idOf = (path: string) =>
    both.occurrences.find(({ logical_path }) => logical_path === path);
  expect(idOf("system.img")).toMatchObject({
    artifact_id: null,
    hash_status: "unavailable",
  });
  expect(both.probes[0]?.rationale).toContain('"system.img", "boot.bin"');
  expect(both.probes[1]?.operation).toBe("extract_artifact");
  expect(both.probes[1]?.rationale).toContain(idOf("boot.bin")?.occurrence_id);

  const alone = await inspect(
    "update.zip",
    withUnreadableMember(await zip({ "system.img": 90_000 }), "system.img"),
  );
  expect(alone.probes.map(({ operation }) => operation)).toEqual([
    "extract_firmware",
  ]);
});
