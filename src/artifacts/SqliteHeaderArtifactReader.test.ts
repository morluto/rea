import { expect, it } from "vitest";
import { SQLITE_HEADER } from "../domain/sqliteFormat.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

it("rejects a SQLite file ending at its signature as a truncated header", async () => {
  const path = await createTestTempFile(
    "rea-sqlite-header-cut-",
    "cut.sqlite",
    Buffer.from(SQLITE_HEADER, "latin1"),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "sqlite",
      field: "header",
      offset: 0,
      extent: { availableBytes: SQLITE_HEADER.length, requiredBytes: 100 },
    },
  });
});

it("keeps a complete SQLite header at root coverage", async () => {
  const path = await createTestTempFile(
    "rea-sqlite-header-full-",
    "complete.sqlite",
    Buffer.concat([Buffer.from(SQLITE_HEADER, "latin1"), Buffer.alloc(84)]),
  );
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("sqlite");
  expect(result.coverage).toEqual({ scope: "root", status: "complete" });
});
