import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it as nativeTest, onTestFinished } from "vitest";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { SQLITE_HEADER } from "../../../src/domain/sqliteFormat.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { SqliteDatabaseProvider } from "../../../src/sqlite/SqliteDatabaseProvider.js";
import { SQLITE_NATIVE_LIMITS_AVAILABLE } from "../../fixtures/sqlite/database.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const it = nativeTest.runIf(SQLITE_NATIVE_LIMITS_AVAILABLE);

const worker = fileURLToPath(
  new URL("../../../src/sqlite/SqliteDatabaseWorker.ts", import.meta.url),
);

const refusal = async (bytes: string) => {
  const provider = new SqliteDatabaseProvider(process.env, (spawn) =>
    spawnOwnedProviderProcess({
      ...spawn,
      arguments: [
        "--import",
        import.meta.resolve("tsx"),
        worker,
        spawn.arguments.at(-1)!,
      ],
    }),
  );
  onTestFinished(() => provider.close());
  const path = join(
    await createTestTempDirectory("rea-sqlite-cut-signature-"),
    "input.db",
  );
  await writeFile(path, bytes, "latin1");
  const result = await provider.inspect({ path });
  if (result.ok) throw new Error("Expected a SQLite header refusal");
  return projectAnalysisError(result.error).details;
};

it.each(
  Array.from({ length: SQLITE_HEADER.length - 1 }, (_, index) => index + 1),
)(
  "reports a SQLite signature with %i observed bytes at EOF as truncated",
  async (availableBytes) => {
    const details = await refusal(SQLITE_HEADER.slice(0, availableBytes));
    expect(details).toMatchObject({
      failure_kind: "truncated",
      format: "sqlite",
      reason:
        "SQLite database header is truncated: the file has fewer than 100 bytes",
      offset: 0,
      field: "header",
      available_bytes: availableBytes,
      required_bytes: 100,
    });
  },
);

it("keeps a longer file with a different signature byte unrecognized", async () => {
  const details = await refusal(`SQLite format 4\0${"\0".repeat(84)}`);
  expect(details).toMatchObject({
    failure_kind: "unrecognized",
    format: "sqlite",
  });
  expect(details).not.toHaveProperty("available_bytes");
});
