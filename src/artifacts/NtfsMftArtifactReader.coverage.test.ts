import { expect, it } from "vitest";

import { mftFileRecord } from "../../tests/fixtures/ntfsMftExtension.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const inventoryWithFlags = async (flags: number) => {
  const record = mftFileRecord(0, 2, []);
  record.writeUInt16LE(flags, 22);
  return scanCanonicalArtifactInventory(
    await createTestTempFile("rea-ntfs-mft-flags-", "$MFT", record),
  );
};

it("reports undefined FILE record flag bits as unknown coverage", async () => {
  const snapshot = await inventoryWithFlags(0x8001);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "1 FILE record(s) set undefined record flag bits (0x8000); the first is at file offset 0. Those bits are not interpreted.",
  );
  expect(snapshot.occurrences[0]?.format_metadata).toMatchObject({
    record_headers: [{ flags: { raw: 0x8001, unknownMask: 0x8000 } }],
  });
});

it("keeps complete coverage for defined FILE record flags", async () => {
  const snapshot = await inventoryWithFlags(0x0003);
  expect(snapshot.coverage.status).toBe("complete");
  expect(snapshot.limitations.join(" ")).not.toContain(
    "undefined record flag bits",
  );
});
