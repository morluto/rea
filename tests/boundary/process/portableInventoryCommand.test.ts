import { createHash } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { processTest as test } from "../../support/process/processFixture.js";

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
  expect((await check()).exitCode).toBe(1);
  await manifest([{ path, sha256 }]);
  expect((await check()).exitCode).toBe(1);

  await manifest([{ path, size: content.length, sha256 }]);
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
