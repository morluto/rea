import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inspectKeyedArchiveBytes } from "../../fixtures/keyedArchiveInspection.js";
import { keyedArchiveUidBytes } from "../../fixtures/keyedArchiveThreeByteUid.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

it("preserves three-byte UID identity", async () => {
  const result = await inspectKeyedArchiveBytes(keyedArchiveUidBytes());
  expect(result.roots).toEqual({ root: { UID: 66051 } });
  expect(result.references).toContainEqual({
    source: null,
    path: ["root"],
    target: 66051,
    status: "unresolved",
    raw: { UID: 66051 },
  });
});

cliTest(
  "reports an inexact binary UID as unsupported without changing the artifact",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-keyed-inexact-uid-");
    const path = join(root, "archive.plist");
    const bytes = keyedArchiveUidBytes(8, BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    const originalHash = createHash("sha256").update(bytes).digest("hex");
    await writeFile(path, bytes);

    const output = await cli.run({
      arguments: ["inspect-keyed-archive", path, "--json"],
      environment: { REA_LOG_LEVEL: "silent", REA_ANALYSIS_PROVIDER: "auto" },
    });

    expect(output.exitCode).toBe(1);
    expect(output.json).toMatchObject({
      code: "unsupported_target",
      message: expect.stringContaining("9007199254740992"),
    });
    const after = await readFile(path);
    expect(Buffer.compare(after, bytes)).toBe(0);
    expect(createHash("sha256").update(after).digest("hex")).toBe(originalHash);
  },
);
