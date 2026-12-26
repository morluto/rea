import { truncate } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import {
  collectEntriesWithCoverage,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";
import { buildErofsImage } from "../../tests/fixtures/erofsImage.js";
import { buildExt4Image } from "../../tests/fixtures/ext4Image.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  DEFAULT_GAMEMAKER_READER_LIMITS,
  artifactReaderLimitMaximum,
} from "../domain/artifactReaderLimits.js";
import {
  recognizeArtifactFormat,
  recognizeBoundedArtifactFormat,
} from "../domain/artifactFormatRecognition.js";
import { gameMakerDataMetadataSchema } from "../domain/formatMetadata/gameMakerDataMetadata.js";
import {
  gameMakerData,
  type GameMakerDataFixtureOptions,
} from "../domain/gameMakerData.fixture.js";
import { buildIso9660Image } from "../domain/iso9660/iso9660.fixture.js";
import { GameMakerDataArtifactReader } from "./GameMakerDataArtifactReader.js";

const write = (bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-gamemaker-", "data.win", bytes);

const read = async (bytes: Buffer) =>
  readArtifactEntries(new GameMakerDataArtifactReader(await write(bytes)));

const limitationsOf = async (bytes: Buffer): Promise<readonly string[]> => {
  const { coverage } = await read(bytes);
  expect(coverage[0]?.status).toBe("unknown");
  return coverage[0]?.limitations ?? [];
};

describe("GameMaker data reader", () => {
  it("reports GEN8 facts, names and every chunk", async () => {
    const image = gameMakerData();
    const result = await read(image);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(gameMakerDataMetadataSchema.parse(result.metadata)).toEqual({
      kind: "gamemaker-data",
      file_bytes: image.length,
      form_bytes: image.length - 8,
      chunk_count: 3,
      bytecode_version: 17,
      debugger_disabled: true,
      file_name: "runner",
      configuration: "Default",
      name: "test_game",
      display_name: "Test Gäme",
      game_id: 0x1234_5678,
      version: { major: 2, minor: 3, release: 7, build: 476 },
      window: { width: 640, height: 480 },
      info_flags: 0x811,
      timestamp: "1600000000",
      steam_app_id: -1,
      string_count: 4,
    });
    expect([...result.contents.keys()]).toEqual([
      "GEN8.bin",
      "STRG.bin",
      "CODE.bin",
    ]);
    expect([...(result.contents.get("CODE.bin") ?? [])]).toEqual([1, 2, 3, 4]);
    expect(
      result.contents.get("GEN8.bin")?.equals(image.subarray(16, 16 + 0x80)),
    ).toBe(true);
  });

  it("recognizes FORM only when GEN8 is its first chunk", async () => {
    const recognize = (prefix: Buffer) =>
      recognizeArtifactFormat({
        prefix,
        fileSize: prefix.length,
        espFlashLayout: false,
      });
    const image = gameMakerData();
    expect(recognize(image)).toMatchObject({ format: "gamemaker-data" });
    expect(await parseBinaryTarget(await write(image))).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "gamemaker-data" },
    });
    image.write("AIFF", 8, "latin1");
    expect(recognize(image)).toBeUndefined();
  });

  it.each([
    ["ext4", () => buildExt4Image([]).bytes],
    ["erofs", () => buildErofsImage([]).bytes],
    ["iso9660", () => buildIso9660Image().bytes],
  ] as const)(
    "recognizes %s behind an incomplete GameMaker header",
    (format, build) => {
      const image = build();
      const formats = () => {
        const input = {
          prefix: image.subarray(0, 4096),
          fileSize: image.length,
          iso9660Descriptor: image.subarray(32768, 32775),
        };
        return [
          recognizeArtifactFormat({ ...input, espFlashLayout: false })?.format,
          recognizeBoundedArtifactFormat({
            ...input,
            xmlPlistSignature: false,
          }),
        ];
      };
      const complete = gameMakerData();
      const formBytes = complete.length - 8;
      for (const [form, general] of [
        [0, 0],
        [formBytes, formBytes - 7],
        [image.length - 7, 0x80],
        [formBytes, 0x7b],
      ] as const) {
        complete.copy(image);
        image.writeUInt32LE(form, 4);
        image.writeUInt32LE(general, 12);
        expect(formats(), `${String(form)}/${String(general)}`).toEqual([
          format,
          format,
        ]);
      }
      complete.copy(image);
      expect(formats()).toEqual(["gamemaker-data", "gamemaker-data"]);
    },
  );

  it("keeps an incomplete header as GameMaker data when nothing else matches", () => {
    const image = gameMakerData();
    for (const prefix of [
      image.subarray(0, 12),
      image.subarray(0, image.length - 3),
    ])
      expect(
        recognizeArtifactFormat({
          prefix,
          fileSize: prefix.length,
          espFlashLayout: false,
        }),
      ).toMatchObject({ state: "recognized", format: "gamemaker-data" });
  });

  it("clips the last chunk of a cut file", async () => {
    const image = gameMakerData();
    const cut = image.subarray(0, image.length - 3);
    expect([...((await read(cut)).contents.get("CODE.bin") ?? [])]).toEqual([
      1,
    ]);
    expect(await limitationsOf(cut)).toEqual([
      expect.stringContaining("the file ends at offset"),
      expect.stringContaining("The chunk CODE declares 4 bytes"),
    ]);
  });

  it("reads no name when the string count overruns STRG", async () => {
    const image = gameMakerData({ stringCount: 0x4000_0000 });
    const { metadata } = await read(image);
    expect(metadata).toMatchObject({
      name: null,
      display_name: null,
      string_count: 0x4000_0000,
    });
    expect(await limitationsOf(image)).toHaveLength(4);
  });

  it("does not read the string count as a name length", async () => {
    const image = gameMakerData({ stringCount: 0, displayNamePointer: 0x9c });
    expect((await read(image)).metadata).toMatchObject({ display_name: null });
    expect(await limitationsOf(image)).toEqual([
      expect.stringContaining("display name string pointer 0x9c"),
    ]);
  });

  it("names bytes after the FORM chunk", async () => {
    expect(
      await limitationsOf(Buffer.concat([gameMakerData(), Buffer.alloc(5)])),
    ).toEqual([expect.stringContaining("The 5 bytes after the FORM chunk")]);
  });

  it.each<[string, GameMakerDataFixtureOptions, string]>([
    ["outside STRG", { displayNamePointer: 0x20 }, "outside the STRG chunk"],
    [
      "inside the STRG pointer table",
      { displayNamePointer: 0xa0 },
      "inside its pointer table",
    ],
    ["not UTF-8", { displayName: Buffer.from([0xff, 0xfe]) }, "is not UTF-8"],
  ])("keeps the other facts when a name is %s", async (_, options, reason) => {
    const image = gameMakerData(options);
    expect((await read(image)).metadata).toMatchObject({
      name: "test_game",
      display_name: null,
    });
    expect(await limitationsOf(image)).toEqual([
      expect.stringContaining(reason),
    ]);
  });

  it("names the limit and how to raise it when a valid name is too long", async () => {
    const image = gameMakerData({ displayName: Buffer.alloc(65 * 1024, 0x61) });
    expect((await read(image)).metadata).toMatchObject({
      name: "test_game",
      display_name: null,
    });
    expect(await limitationsOf(image)).toEqual([
      expect.stringMatching(
        /display name string at offset 0x[0-9a-f]+ was not read\. It declares 66560 bytes, more than the 65536-byte limit\. Set artifact_limits\.gamemaker\.string_bytes to at least 66560 to read it\.$/u,
      ),
    ]);
    const raised = await readArtifactEntries(
      new GameMakerDataArtifactReader(await write(image), undefined, {
        ...DEFAULT_GAMEMAKER_READER_LIMITS,
        string_bytes: 66_560,
      }),
    );
    expect(raised.metadata).toMatchObject({ display_name: "a".repeat(66_560) });
    expect(raised.coverage).toEqual([{ status: "complete", limitations: [] }]);
  });

  it("does not suggest a limit that no call can select", async () => {
    const maximum = artifactReaderLimitMaximum(
      "artifact_limits.gamemaker.string_bytes",
    );
    const image = gameMakerData({ displayName: Buffer.from("Huge") });
    const lengthAt = image.indexOf("Huge") - 4;
    const fileSize = lengthAt + 4 + maximum + 1;
    const table = image.indexOf("STRG");
    image.writeUInt32LE(fileSize - 8, 4);
    image.writeUInt32LE(fileSize - table - 8, table + 4);
    image.writeUInt32LE(maximum + 1, lengthAt);
    const path = await write(image.subarray(0, lengthAt + 8));
    await truncate(path, fileSize);
    const reader = new GameMakerDataArtifactReader(path);
    try {
      const { coverage } = await collectEntriesWithCoverage(reader);
      expect(coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            expect.stringMatching(
              new RegExp(
                `The maximum of artifact_limits\\.gamemaker\\.string_bytes is ${String(maximum)} bytes\\.$`,
                "u",
              ),
            ),
          ],
        },
      ]);
    } finally {
      await reader.close();
    }
  });

  it("does not blame the limit when a name overruns STRG", async () => {
    const image = gameMakerData({ displayName: Buffer.from("Overrun") });
    image.writeUInt32LE(0x7fff_0000, image.indexOf("Overrun") - 4);
    expect((await read(image)).metadata).toMatchObject({
      name: "test_game",
      display_name: null,
    });
    const limitations = await limitationsOf(image);
    expect(limitations).toEqual([
      expect.stringMatching(
        /declares 2147418112 bytes; the STRG chunk has \d+ left/u,
      ),
    ]);
    expect(limitations[0]).not.toContain("artifact_limits");
  });

  it.each<[string, GameMakerDataFixtureOptions]>([
    ["a repeated chunk", { extraChunks: [["CODE", Buffer.alloc(0)]] }],
    ["an invalid chunk name", { extraChunks: [["a\0\0\0", Buffer.alloc(0)]] }],
  ])("refuses %s", async (_, options) => {
    await expect(read(gameMakerData(options))).rejects.toMatchObject({
      parseFailure: { kind: "malformed", field: "chunk-name" },
    });
  });

  it("refuses a GEN8 chunk cut short", async () => {
    await expect(read(gameMakerData().subarray(0, 60))).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { field: "GEN8" },
    });
  });

  it("reports a lower bound for the chunks it did not count", async () => {
    const path = await write(gameMakerData());
    const readWith = (chunk_count: number) =>
      readArtifactEntries(
        new GameMakerDataArtifactReader(path, undefined, {
          ...DEFAULT_GAMEMAKER_READER_LIMITS,
          chunk_count,
        }),
      );
    for (const limit of [1, 2]) {
      const failure = await readWith(limit).catch((cause: unknown) => cause);
      expect(failure).toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.gamemaker.chunk_count",
          effective_value: limit,
          lower_bound: limit + 1,
          can_increase: true,
        },
      });
      expect(failure).not.toHaveProperty("readerLimit.required_value");
    }
    expect((await readWith(3)).metadata).toMatchObject({ chunk_count: 3 });
  });
});
