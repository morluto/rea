import { describe, expect, it } from "vitest";

import {
  ANDROID_BOOT_MAGIC,
  VENDOR_BOOT_MAGIC,
  hasAndroidBootImageMagic,
} from "./androidBootImageFormat.js";

describe("androidBootImageFormat", () => {
  it("exports the expected 8-byte magic constants", () => {
    expect(ANDROID_BOOT_MAGIC).toBe("ANDROID!");
    expect(VENDOR_BOOT_MAGIC).toBe("VNDRBOOT");
  });

  it("matches exact 8-byte ANDROID! and VNDRBOOT prefixes", () => {
    expect(hasAndroidBootImageMagic(Buffer.from(ANDROID_BOOT_MAGIC))).toBe(
      true,
    );
    expect(hasAndroidBootImageMagic(Buffer.from(VENDOR_BOOT_MAGIC))).toBe(true);
  });

  it("matches when trailing header or payload bytes follow the magic prefix", () => {
    const androidImage = Buffer.concat([
      Buffer.from(ANDROID_BOOT_MAGIC),
      Buffer.alloc(16, 0xaa),
    ]);
    const vendorImage = Buffer.concat([
      Buffer.from(VENDOR_BOOT_MAGIC),
      Buffer.alloc(16, 0x55),
    ]);

    expect(hasAndroidBootImageMagic(androidImage)).toBe(true);
    expect(hasAndroidBootImageMagic(vendorImage)).toBe(true);
  });

  it("rejects empty or truncated prefixes shorter than 8 bytes", () => {
    expect(hasAndroidBootImageMagic(Buffer.alloc(0))).toBe(false);
    expect(hasAndroidBootImageMagic(Buffer.from("ANDROID"))).toBe(false);
    expect(hasAndroidBootImageMagic(Buffer.from("VNDRBOO"))).toBe(false);
  });

  it("rejects non-matching 8-byte prefixes and offset magic bytes", () => {
    expect(hasAndroidBootImageMagic(Buffer.from("android!"))).toBe(false);
    expect(
      hasAndroidBootImageMagic(Buffer.from("ELF\x7f\x00\x00\x00\x00")),
    ).toBe(false);
    expect(
      hasAndroidBootImageMagic(Buffer.from(` ${ANDROID_BOOT_MAGIC}`)),
    ).toBe(false);
    expect(hasAndroidBootImageMagic(Buffer.from(` ${VENDOR_BOOT_MAGIC}`))).toBe(
      false,
    );
  });
});
