import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { createPackageWithOptions } from "@electron/asar";
import { expect, it } from "vitest";

import { AsarArtifactReader } from "../../../src/artifacts/AsarArtifactReader.js";
import type { ArtifactReaderTraversal } from "../../../src/resources/ArtifactReader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const producedArchive = async () => {
  const root = await createTestTempDirectory("rea-asar-header-slack-");
  const source = join(root, "app");
  await mkdir(source);
  await writeFile(join(source, "main.js"), "console.log(1);\n");
  await writeFile(join(source, "data.txt"), "payload");
  const path = join(root, "app.asar");
  await createPackageWithOptions(source, path, {});
  return { root, bytes: await readFile(path) };
};

const inspect = async (root: string, name: string, bytes: Buffer) => {
  const path = join(root, name);
  await writeFile(path, bytes);
  const reader = new AsarArtifactReader(path);
  try {
    const coverage: ArtifactReaderTraversal[] = [];
    const contents = new Map<string, string>();
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      contents.set(
        entry.path,
        (await buffer(await reader.open(entry))).toString("utf8"),
      );
    return { coverage, contents };
  } finally {
    await reader.close();
  }
};

const withHeaderSlack = (archive: Buffer, slack: Buffer) => {
  const headerBytes = archive.readUInt32LE(4);
  const headerEnd = 8 + headerBytes;
  const bytes = Buffer.concat([
    archive.subarray(0, headerEnd),
    slack,
    archive.subarray(headerEnd),
  ]);
  bytes.writeUInt32LE(headerBytes + slack.length, 4);
  bytes.writeUInt32LE(headerBytes + slack.length - 4, 8);
  return { bytes, slackOffset: headerEnd };
};

it("keeps an @electron/asar archive with its zero alignment padding complete", async () => {
  const { root, bytes } = await producedArchive();
  const jsonBytes = bytes.readUInt32LE(12);
  expect(jsonBytes % 4).not.toBe(0);
  expect(8 + bytes.readUInt32LE(4)).toBe(16 + Math.ceil(jsonBytes / 4) * 4);
  const result = await inspect(root, "control.asar", bytes);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(Object.fromEntries(result.contents)).toEqual({
    "data.txt": "payload",
    "main.js": "console.log(1);\n",
  });
});

it.each([
  ["nonzero", Buffer.alloc(16, 0x5a)],
  ["zero", Buffer.alloc(16)],
])(
  "reports %s header bytes past the JSON alignment padding as unknown",
  async (_name, slack) => {
    const { root, bytes: archive } = await producedArchive();
    const control = await inspect(root, "control.asar", archive);
    const { bytes, slackOffset } = withHeaderSlack(archive, slack);
    const result = await inspect(root, "slack.asar", bytes);
    expect(result.contents).toEqual(control.contents);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `16 byte(s) in the ASAR header pickle, the first at offset ${String(slackOffset)}, follow the JSON header and its 4-byte alignment padding and were not examined.`,
        ],
      },
    ]);
  },
);
it("distinguishes nonzero JSON alignment padding from header slack and packed data", async () => {
  const { root, bytes } = await producedArchive();
  const offset = 16 + bytes.readUInt32LE(12);
  expect(offset).toBeLessThan(8 + bytes.readUInt32LE(4));
  bytes[offset] = 0xff;
  const result = await inspect(root, "padding.asar", bytes);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `The first nonzero byte in ASAR JSON alignment padding is at file offset ${String(offset)}.`,
      ],
    },
  ]);
  expect(Object.fromEntries(result.contents)).toEqual({
    "data.txt": "payload",
    "main.js": "console.log(1);\n",
  });
});
