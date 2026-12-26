import { expect, it } from "vitest";
import { SwfSoundStream } from "./swfSoundStream.js";

it.each([18, 45] as const)(
  "checks playback flags separately from the length of tag %i",
  (code) => {
    for (const payload of [
      [0x30, 1, 0],
      [0x2f, 1, 0, 0, 0],
    ]) {
      for (let flags = 0; flags <= 0xff; flags++) {
        const result = SwfSoundStream.read(
          code,
          Buffer.of(flags, ...payload),
          0,
          null,
        );
        if (flags < 16) expect(result.ok).toBe(true);
        else expect(result).toEqual({ ok: false, error: "reserved-bits" });
      }
    }
    for (const bytes of [
      Buffer.of(0xff),
      Buffer.of(0xff, 0x2f, 1, 0),
      Buffer.of(0x0f, 0x30, 1, 0, 0),
    ]) {
      expect(SwfSoundStream.read(code, bytes, 0, null)).toEqual({
        ok: false,
        error: "length",
      });
    }
  },
);
