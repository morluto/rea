import { expect, it } from "vitest";
import { readSwfSound } from "./swfSound.js";

it("separates the event sound format from the low four playback bits", () => {
  const defined = new Set([0, 1, 2, 3, 4, 5, 6, 11]);
  const payload = Buffer.of(0xab, 0xcd);
  for (let flags = 0; flags <= 0xff; flags++) {
    const format = flags >> 4;
    const header = Buffer.of(
      42,
      0,
      flags,
      1,
      0,
      0,
      0,
      ...(format === 2 ? [0xfe, 0xff] : []),
    );
    const result = readSwfSound(Buffer.concat([header, payload]), 16, 18);
    if (flags >= 0x20 && flags <= 0x23) {
      expect(result).toEqual({
        ok: false,
        error: "SWF DefineSound cannot select the 5.5 kHz rate for MP3.",
      });
    } else if (defined.has(format)) {
      if (!result.ok) throw new Error(result.error);
      expect(result.value.bytes).toEqual(payload);
      expect(result.value.metadata).toMatchObject({
        character_id: 42,
        sound_format: format,
        normalized_payload_offset: 18 + header.length,
        seek_samples: format === 2 ? -2 : null,
      });
    } else {
      expect(result).toEqual({
        ok: false,
        error: `SWF DefineSound uses reserved sound format ${format}.`,
      });
    }
  }
});
