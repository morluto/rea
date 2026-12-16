import { createHash } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  processTest as test,
  type ProcessResult,
} from "../../support/process/processFixture.js";

const expectInvalidManifest = (result: ProcessResult, diagnostics: object) => {
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  const line = result.stderr.split("\n").find((text) => text.startsWith("{"));
  expect(JSON.parse(line ?? "null"), result.stderr).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError", diagnostics },
  });
};

test.skipIf(process.platform !== "win32")(
  "the Windows verifier reports the manifest failure before inspecting launchers",
  async ({ processes }) => {
    const root = await createTestTempDirectory("rea-portable-windows-check-");
    await writeFile(join(root, "portable.json"), "{");
    const result = await processes.run(process.execPath, [
      "scripts/verify-portable-windows.mjs",
      "--directory",
      root,
    ]);
    expectInvalidManifest(result, { reason: "invalid_json" });
  },
);

test("checks an inert portable directory without starting its runtime", async ({
  processes,
}) => {
  const root = await createTestTempDirectory("rea-portable-check-");
  const path = "runtime/node.exe";
  const runtime = join(root, path);
  const content = Buffer.from("text fixture");
  const sha256 = createHash("sha256").update(content).digest("hex");
  const manifest = (files: unknown[]) =>
    writeFile(join(root, "portable.json"), JSON.stringify({ files }));
  const check = () =>
    processes.run(process.execPath, [
      "scripts/verify-portable-inventory.mjs",
      "--directory",
      root,
    ]);
  await mkdir(join(root, "runtime"));
  await writeFile(runtime, content);
  await manifest([]);
  expectInvalidManifest(await check(), { reason: "empty_inventory" });
  await manifest([{ path, sha256 }]);
  expectInvalidManifest(await check(), {
    reason: "invalid_entry",
    index: 0,
    field: "size",
  });

  const entry = { path, size: content.length, sha256 };
  await manifest([entry, entry]);
  expectInvalidManifest(await check(), {
    reason: "duplicate_path",
    index: 1,
    field: "path",
  });

  await manifest([entry]);
  const valid = await check();
  expect(valid.exitCode, valid.stderr).toBe(0);
  expect(JSON.parse(valid.stdout)).toEqual({
    ok: true,
    check: "inventory_and_sha256",
    files: 1,
    bundleExecuted: false,
    publisherVerified: false,
  });

  await writeFile(runtime, "data fixture");
  const changed = await check();
  expect(changed.exitCode).toBe(1);
  expect(changed.stderr).toContain("digest mismatch");
  await unlink(runtime);
  const missing = await check();
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr).toContain("missing 1 expected file");
});
