import { expect, it } from "vitest";
import { HERMES_BYTECODE_MAGIC } from "../domain/javascript/hermesBytecode.js";
import { inventoryArtifact } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";

it("reports a Hermes header cut after its magic as truncated", async () => {
  const path = await createTestTempFile(
    "rea-hermes-short-",
    "short.hbc",
    Buffer.from(HERMES_BYTECODE_MAGIC),
  );
  await expect(inventoryArtifact(path)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "hermes-bytecode",
      field: "header",
      offset: 0,
      extent: { availableBytes: 8, requiredBytes: 12 },
    },
  });
});

it("keeps a complete Hermes prefix at root coverage", async () => {
  const header = Buffer.concat([
    Buffer.from(HERMES_BYTECODE_MAGIC),
    Buffer.alloc(4),
  ]);
  const path = await createTestTempFile(
    "rea-hermes-full-",
    "complete.hbc",
    header,
  );
  const result = await inventoryArtifact(path);
  expect(result.coverage).toEqual({ scope: "root", status: "complete" });
  expect(result.occurrences).toHaveLength(1);
});
