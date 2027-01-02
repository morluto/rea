import { Buffer } from "node:buffer";
import { expect, it } from "vitest";

import { buildFv } from "../../tests/fixtures/uefiImage.js";
import { FV_HEADER_LAYOUT } from "./UefiCodeTables.js";
import { scanUefiImage } from "./UefiImageScan.js";

const scan = (image: Buffer) =>
  scanUefiImage(
    image,
    { maxDepth: 3, maxVolumes: 2, maxFiles: 8 },
    async () => ({ ok: false, reason: "decoder", message: "no decoder" }),
  );

const cutImage = (bytes: number): Buffer => {
  const image = Buffer.alloc(FV_HEADER_LAYOUT.signatureOffset + bytes);
  image.write(
    "_FVH".slice(0, bytes),
    FV_HEADER_LAYOUT.signatureOffset,
    "ascii",
  );
  return image;
};

it.each([1, 2, 3])(
  "reports a firmware volume cut after %s _FVH bytes as truncated",
  async (bytes) => {
    const image = cutImage(bytes);
    const summary = await scan(image);
    expect(summary.unknownRegions).toMatchObject([
      {
        offset: 0,
        length: image.length,
        classification: "truncated",
        erasure: "none",
      },
    ]);
  },
);

it("keeps diverging and continuing bytes classified as no-fv-magic", async () => {
  const diverging = cutImage(3);
  diverging[diverging.length - 1] = 0x58;
  const continuing = Buffer.concat([cutImage(3), Buffer.from([0])]);
  for (const image of [diverging, continuing]) {
    expect((await scan(image)).unknownRegions).toMatchObject([
      { classification: "no-fv-magic" },
    ]);
  }
});

it("retains a short tail when the implied volume header would overlap a mapped volume", async () => {
  const volume = buildFv({ files: [] }).buffer;
  const image = Buffer.concat([volume, Buffer.from("_")]);
  const summary = await scan(image);
  expect(summary.volumes).toMatchObject([{ offset: 0, length: volume.length }]);
  expect(summary.unknownRegions.at(-1)).toMatchObject({
    offset: volume.length,
    length: 1,
    classification: "no-fv-magic",
    erasure: "none",
  });
});
