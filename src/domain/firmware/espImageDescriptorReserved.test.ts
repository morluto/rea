import { describe, expect, it } from "vitest";

import { createEspImageDecoder } from "./espImage.js";
import {
  ESP32C3_APP_SEGMENTS,
  appDescriptor,
  espImage,
} from "../../../tests/fixtures/espImage.js";

const decodeWith = (descriptor: Buffer) => {
  const segments = ESP32C3_APP_SEGMENTS.map((segment, index) =>
    index === 0 ? { ...segment, data: descriptor } : segment,
  );
  const bytes = espImage({ segments });
  const decoder = createEspImageDecoder(bytes.length);
  decoder.write(bytes);
  const decoded = decoder.finish();
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

describe("ESP app descriptor reserved bytes", () => {
  it("reports only nonzero reserved fields", () => {
    const descriptor = appDescriptor();
    descriptor[180] = 16;
    descriptor[181] = 2;
    const clean = decodeWith(descriptor);
    expect(clean.limitations).toEqual([]);
    descriptor[8] = 1;
    descriptor[183] = 2;
    descriptor[255] = 3;
    const decoded = decodeWith(descriptor);
    expect(decoded.metadata.descriptor).toMatchObject({
      kind: "app",
      mmu_page_size: 16,
      spi_flash_mode: 2,
    });
    expect(decoded.limitations).toContain(
      "ESP image app descriptor reserved bytes contain 3 nonzero byte(s), the first at descriptor offset 8; they were not interpreted.",
    );
  });

  it.each([
    { length: 12, offset: 11, version: null },
    { length: 184, offset: 183, version: "1.2.3" },
  ])(
    "counts only observed reserved bytes in a $length-byte descriptor",
    ({ length, offset, version }) => {
      const descriptor = appDescriptor().subarray(0, length);
      descriptor[offset] = 1;
      const decoded = decodeWith(descriptor);
      expect(decoded.metadata.descriptor).toMatchObject({
        kind: "app",
        observed_length: length,
        version,
      });
      expect(decoded.limitations).toContain(
        `ESP image app descriptor reserved bytes contain 1 nonzero byte(s), the first at descriptor offset ${offset}; they were not interpreted.`,
      );
    },
  );
});
