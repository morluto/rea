export const ANDROID_BOOT_MAGIC = "ANDROID!";
export const VENDOR_BOOT_MAGIC = "VNDRBOOT";
const ANDROID_BOOT_MAGIC_BYTES = Buffer.from(ANDROID_BOOT_MAGIC);
const VENDOR_BOOT_MAGIC_BYTES = Buffer.from(VENDOR_BOOT_MAGIC);

const ANDROID_BOOT_MAGIC_PREFIX_BYTES = 7;

export const hasAndroidBootImageMagic = (prefix: Buffer): boolean =>
  prefix.length >= 8 &&
  (prefix.subarray(0, 8).equals(ANDROID_BOOT_MAGIC_BYTES) ||
    prefix.subarray(0, 8).equals(VENDOR_BOOT_MAGIC_BYTES));

export const hasAndroidBootImageMagicPrefix = (prefix: Buffer): boolean =>
  prefix.length >= ANDROID_BOOT_MAGIC_PREFIX_BYTES &&
  (prefix
    .subarray(0, ANDROID_BOOT_MAGIC_PREFIX_BYTES)
    .equals(
      ANDROID_BOOT_MAGIC_BYTES.subarray(0, ANDROID_BOOT_MAGIC_PREFIX_BYTES),
    ) ||
    prefix
      .subarray(0, ANDROID_BOOT_MAGIC_PREFIX_BYTES)
      .equals(
        VENDOR_BOOT_MAGIC_BYTES.subarray(0, ANDROID_BOOT_MAGIC_PREFIX_BYTES),
      ));
