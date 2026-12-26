import { expect, it } from "vitest";

import { recognizeBoundedArtifactFormat } from "../artifactFormatRecognition.js";
import { devicetreeFixture } from "./devicetree.fixture.js";

it("recognizes a FIT images node after a large root property", () => {
  const bytes = devicetreeFixture({
    name: "",
    properties: { description: Buffer.alloc(5000, 0x61) },
    children: [{ name: "images" }],
  });
  const images = bytes.indexOf(Buffer.from("images\0", "latin1"));
  expect(images).toBeGreaterThan(4096);
  expect(
    recognizeBoundedArtifactFormat({
      prefix: bytes,
      fileSize: bytes.length,
      xmlPlistSignature: false,
    }),
  ).toBe("fit");
});
