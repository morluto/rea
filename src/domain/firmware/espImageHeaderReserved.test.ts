import { describe, expect, it } from "vitest";

import { createEspImageDecoder } from "./espImage.js";
import {
  ESP32C3_APP_SEGMENTS,
  espImage,
} from "../../../tests/fixtures/espImage.js";

const APP = espImage({ segments: ESP32C3_APP_SEGMENTS });

const changed = (offset: number, value: number): Buffer => {
  const bytes = Buffer.from(APP);
  bytes[offset] = value;
  return bytes;
};

const decode = (bytes: Uint8Array) => {
  const decoder = createEspImageDecoder(bytes.length);
  decoder.write(bytes);
  return decoder.finish();
};

describe("ESP image header reserved bytes", () => {
  it.each([19, 20, 21, 22])(
    "rejects a nonzero reserved byte at header offset %i",
    (offset) => {
      expect(decode(changed(offset, 1))).toMatchObject({
        ok: false,
        error: {
          kind: "malformed",
          message: "ESP image header reserved bytes are nonzero.",
        },
      });
    },
  );

  it("reads the same image when all four reserved bytes are zero", () => {
    expect(decode(APP)).toMatchObject({
      ok: true,
      value: { metadata: { header: { reserved: "00000000" } } },
    });
  });
});
