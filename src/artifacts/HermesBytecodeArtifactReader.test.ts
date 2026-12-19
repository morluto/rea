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

it.each([1, 2, 3, 4, 5, 6, 7])(
  "reports a Hermes file cut to %i magic bytes as a truncated header",
  async (length) => {
    const path = await createTestTempFile(
      "rea-hermes-cut-magic-",
      "cut.hbc",
      Buffer.from(HERMES_BYTECODE_MAGIC).subarray(0, length),
    );
    await expect(inventoryArtifact(path)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "hermes-bytecode",
        detail: `Hermes bytecode header needs its 8-byte magic and 4-byte version; the file holds ${String(length)}`,
        field: "header",
        offset: 0,
        extent: { availableBytes: length, requiredBytes: 12 },
      },
    });
  },
);

it("keeps a longer file that only starts like the Hermes magic unrecognized", async () => {
  const bytes = Buffer.concat([
    Buffer.from(HERMES_BYTECODE_MAGIC).subarray(0, 7),
    Buffer.alloc(5),
  ]);
  const path = await createTestTempFile(
    "rea-hermes-near-magic-",
    "near.hbc",
    bytes,
  );
  const result = await inventoryArtifact(path);
  expect(result.manifest.root_format).toBe("file");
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
