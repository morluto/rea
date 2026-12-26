import { describe, expect, it } from "vitest";

import { ESP_DESCRIPTOR_LIMITATIONS } from "./espImageStructures.js";
import { createEspImageDecoder } from "./espImage.js";
import {
  ESP32C3_APP_SEGMENTS,
  appDescriptor,
  espImage,
  pattern,
} from "../../../tests/fixtures/espImage.js";

const decodeWith = (patch: (descriptor: Buffer) => void) => {
  const descriptor = appDescriptor();
  patch(descriptor);
  const segments = ESP32C3_APP_SEGMENTS.map((segment, index) =>
    index === 0
      ? { ...segment, data: Buffer.concat([descriptor, pattern(32, 1)]) }
      : segment,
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
    const clean = decodeWith(() => {});
    expect(clean.limitations).toEqual([]);
    const decoded = decodeWith((descriptor) => {
      descriptor[8] = 1;
      descriptor[183] = 2;
      descriptor[255] = 3;
    });
    expect(decoded.metadata.descriptor).toMatchObject({ kind: "app" });
    expect(decoded.limitations).toContain(
      ESP_DESCRIPTOR_LIMITATIONS.appReservedBytesNotZero(3, 8),
    );
  });
});
