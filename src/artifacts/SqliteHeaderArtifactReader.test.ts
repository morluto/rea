import { join } from "node:path";
import { expect, it } from "vitest";
import {
  SQLITE_DATABASE_HEADER_BYTES,
  SQLITE_HEADER,
} from "../domain/sqliteFormat.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { writeDatabaseFixture } from "../../tests/fixtures/sqlite/writeDatabase.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";

it.each([SQLITE_HEADER.length, SQLITE_DATABASE_HEADER_BYTES - 1])(
  "reports %i SQLite bytes as a truncated header",
  async (length) => {
    const bytes = Buffer.alloc(length);
    bytes.write(SQLITE_HEADER, "latin1");
    const path = await createTestTempFile(
      "rea-sqlite-header-cut-",
      "cut.sqlite",
      bytes,
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "sqlite",
        field: "header",
        offset: 0,
        extent: {
          availableBytes: length,
          requiredBytes: SQLITE_DATABASE_HEADER_BYTES,
        },
      },
    });
  },
);

it("keeps complete root coverage for a SQLite database", async () => {
  const path = join(
    await createTestTempDirectory("rea-sqlite-header-full-"),
    "complete.sqlite",
  );
  writeDatabaseFixture(path, "CREATE TABLE records (id INTEGER PRIMARY KEY)");
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("sqlite");
  expect(result.coverage).toEqual({ scope: "root", status: "complete" });
});
