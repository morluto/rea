import { createHash } from "node:crypto";
import { expect, it } from "vitest";

import {
  buildBootImage,
  type BootImageOptions,
} from "../../tests/fixtures/androidBootImage.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

const KERNEL = Buffer.alloc(1024 * 1024 + 5, "kernel");
const RAMDISK = Buffer.from("ramdisk");
const SECOND = Buffer.from("second stage");
const DTBO = Buffer.from("recovery dtbo");
const DTB = Buffer.from("device tree");
const EMPTY = Buffer.alloc(0);

const digest = (algorithm: string, parts: readonly Buffer[]): Buffer => {
  const hash = createHash(algorithm);
  for (const part of parts) {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(part.length);
    hash.update(part).update(size);
  }
  return hash.digest();
};

const scan = async (options: BootImageOptions, damage?: number) => {
  const bytes = buildBootImage({
    kernel: KERNEL,
    ramdisk: RAMDISK,
    ...options,
  });
  if (damage !== undefined) bytes[damage]! ^= 1;
  return scanCanonicalArtifactInventory(
    await createTestTempFile("rea-boot-digest-", "boot.img", bytes),
  );
};

it.each([
  ["version 0", { version: 0 }, [KERNEL, RAMDISK, EMPTY]],
  [
    "version 1 without a recovery DTBO",
    { version: 1, second: SECOND },
    [KERNEL, RAMDISK, SECOND, EMPTY],
  ],
  [
    "version 2",
    { version: 2, second: SECOND, recoveryDtbo: DTBO, dtb: DTB },
    [KERNEL, RAMDISK, SECOND, DTBO, DTB],
  ],
] as const)(
  "compares the header digest of %s with its components",
  async (_name, options, parts) => {
    for (const algorithm of ["sha1", "sha256"]) {
      const headerDigest = digest(algorithm, parts);
      const matching = await scan({ ...options, headerDigest });
      expect(matching.coverage.status).toBe("complete");
      expect(matching.limitations.join(" ")).not.toContain("header digest");

      const lastKernelByte = 2048 + KERNEL.length - 1;
      const damaged = await scan({ ...options, headerDigest }, lastKernelByte);
      expect(damaged.coverage.status).toBe("unknown");
      expect(damaged.limitations.join(" ")).toContain(
        `The stored Android boot header digest ${headerDigest.toString("hex")} does not match the ${algorithm} digest`,
      );
      expect(damaged.occurrences).toHaveLength(matching.occurrences.length);
    }
  },
);

const AOSP_MKBOOTIMG = {
  source:
    "https://android.googlesource.com/platform/system/tools/mkbootimg/+/d2bb0af5ba6d3198a3e99529c97eda1be0b5a093/mkbootimg.py",
  ids: [
    [
      { version: 0 },
      "67040739065eeda6799f700c6607c2888fee51ad000000000000000000000000",
    ],
    [
      { version: 1, second: SECOND },
      "c8ce059409d5d2ab3ea67c3b110a764de2d86028000000000000000000000000",
    ],
    [
      { version: 2, second: SECOND, recoveryDtbo: DTBO, dtb: DTB },
      "8ff6e91c2114343f818bf420b17496e45170ed66000000000000000000000000",
    ],
  ],
} as const;

it.each(AOSP_MKBOOTIMG.ids)(
  `accepts the id that ${AOSP_MKBOOTIMG.source} --id printed for %o`,
  async (options, id) => {
    const headerDigest = Buffer.from(id, "hex");
    const matching = await scan({ ...options, headerDigest });
    expect(matching.coverage.status).toBe("complete");
    const damaged = await scan({ ...options, headerDigest }, 2048);
    expect(damaged.coverage.status).toBe("unknown");
    expect(damaged.limitations.join(" ")).toContain(
      "does not match the sha1 digest",
    );
  },
);

it("makes no digest claim when the header stores none", async () => {
  const snapshot = await scan({ version: 0 });
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations.join(" ")).not.toContain("header digest");
});
