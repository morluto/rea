import { describe, expect, it } from "vitest";

import { unclaimedUniversalBytes } from "./machOUnclaimedBytes.js";

describe("unclaimedUniversalBytes", () => {
  it("treats the FAT table and alignment padding as accounted", () => {
    expect(
      unclaimedUniversalBytes(
        33224,
        [
          { offset: 4096, size: 4272, alignment: 4096 },
          { offset: 16384, size: 16840, alignment: 16384 },
        ],
        48,
      ),
    ).toBeUndefined();
  });

  it("reports bytes appended after the last slice", () => {
    expect(
      unclaimedUniversalBytes(
        33247,
        [
          { offset: 4096, size: 4272, alignment: 4096 },
          { offset: 16384, size: 16840, alignment: 16384 },
        ],
        48,
      ),
    ).toEqual({ bytes: 23, start: 33224 });
  });

  it("reports a gap larger than the next slice alignment", () => {
    expect(
      unclaimedUniversalBytes(
        250,
        [
          { offset: 32, size: 100, alignment: 16 },
          { offset: 200, size: 50, alignment: 16 },
        ],
        32,
      ),
    ).toEqual({ bytes: 56, start: 144 });
  });

  it("reports padding past the FAT table before the first slice", () => {
    expect(
      unclaimedUniversalBytes(
        8247,
        [{ offset: 8192, size: 32, alignment: 4096 }],
        28,
      ),
    ).toEqual({ bytes: 4119, start: 4096 });
  });
});
