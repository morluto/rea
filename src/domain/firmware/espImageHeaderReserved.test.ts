import { describe, expect, it } from "vitest";

import { createEspImageDecoder } from "./espImage.js";
import {
  ESP32C3_APP_SEGMENTS,
  espImage,
} from "../../../tests/fixtures/espImage.js";

const APP = espImage({
  segments: ESP32C3_APP_SEGMENTS,
  hashAppended: false,
});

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
    "reports unknown coverage for a nonzero reserved byte at header offset %i",
    (offset) => {
      const reserved =
        "00".repeat(offset - 19) + "01" + "00".repeat(22 - offset);
      const control = decode(APP);
      if (!control.ok) throw new Error(control.error.message);
      expect(decode(changed(offset, 1))).toMatchObject({
        ok: true,
        value: {
          coverage: "unknown",
          metadata: { header: { reserved } },
          segments: control.value.segments,
          limitations: expect.arrayContaining([
            `The first nonzero reserved byte in the ESP image header is at file offset 0x${offset.toString(16)}.`,
          ]),
        },
      });
    },
  );

  it("reads the same image when all four reserved bytes are zero", () => {
    expect(decode(APP)).toMatchObject({
      ok: true,
      value: {
        coverage: "complete",
        metadata: { header: { reserved: "00000000" } },
      },
    });
  });
});
