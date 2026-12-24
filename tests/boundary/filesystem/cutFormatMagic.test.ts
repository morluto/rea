import { describe, expect, it } from "vitest";
import { recognizeArtifactFormat } from "../../../src/domain/artifactFormatRecognition.js";
import { classifyArtifactBytesAtPath } from "../../fixtures/artifactClassification.js";
import { inventoryArtifact } from "../../fixtures/artifactInventory.js";
import { createTestTempFile } from "../../fixtures/temporaryDirectory.js";

const FORMATS = [
  {
    format: "android-ota-payload",
    name: "payload.bin",
    magic: "CrAU",
    requiredBytes: 24,
    location: { offset: 0, field: "header" },
  },
  {
    format: "android-vbmeta",
    name: "vbmeta.img",
    magic: "AVB0",
    requiredBytes: 256,
    location: { offset: 0, field: "header" },
  },
  {
    format: "bflt",
    name: "app.flt",
    magic: "bFLT",
    requiredBytes: 64,
    location: {},
  },
  {
    format: "dds",
    name: "tex.dds",
    magic: "DDS ",
    requiredBytes: 128,
    location: { offset: 4 },
  },
  {
    format: "glb",
    name: "model.glb",
    magic: "glTF",
    requiredBytes: 12,
    location: { offset: 0 },
  },
  {
    format: "godot-pck",
    name: "pack.pck",
    magic: "GDPC",
    requiredBytes: 84,
    location: { offset: 0, field: "header" },
  },
  {
    format: "mql-program",
    name: "program.ex4",
    magic: "EX-",
    requiredBytes: 744,
    location: { offset: 0, field: "header" },
  },
  {
    format: "romfs",
    name: "rootfs.romfs",
    magic: "-rom1fs-",
    requiredBytes: 8,
    location: { offset: 0, field: "magic" },
  },
] as const;

describe.each(FORMATS)(
  "a $format file cut inside its magic",
  ({ format, name, magic, requiredBytes, location }) => {
    const cuts = Array.from({ length: magic.length - 1 }, (_, index) =>
      Buffer.from(magic.slice(0, index + 1), "latin1"),
    );

    it.each(cuts)("is truncated when the file ends there: %s", async (cut) => {
      expect(classifyArtifactBytesAtPath(name, cut)).toEqual({
        kind: "container",
        format,
      });
      const path = await createTestTempFile("rea-cut-magic-", name, cut);
      const failure: unknown = await inventoryArtifact(path).catch(
        (cause: unknown) => cause,
      );
      expect(failure).toMatchObject({
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          format,
          ...location,
          extent: { availableBytes: cut.length, requiredBytes },
        },
      });
      for (const fact of ["offset", "field"])
        if (!(fact in location))
          expect(failure).not.toHaveProperty(`parseFailure.${fact}`);
    });

    it.each(cuts)("stays unrecognized when the file continues: %s", (cut) => {
      expect(
        recognizeArtifactFormat({
          prefix: cut,
          fileSize: requiredBytes,
          espFlashLayout: false,
        }),
      ).toBeUndefined();
    });

    it("stays unrecognized when the bytes diverge", () => {
      const prefix = magic.slice(0, -1);
      for (const text of [`${prefix}~notes`, `${prefix.slice(0, -1)}\x01`])
        expect(
          classifyArtifactBytesAtPath(name, Buffer.from(text, "latin1")).format,
        ).toBe("file");
    });
  },
);
