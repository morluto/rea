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

it("makes no digest claim when the header stores none", async () => {
  const snapshot = await scan({ version: 0 });
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations.join(" ")).not.toContain("header digest");
});
