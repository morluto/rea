import { access, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { verifierFailureReasons } from "../../scripts/lib/verifier-cleanup.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const { createCommands } = vi.hoisted(() => ({ createCommands: vi.fn() }));

vi.mock("../../scripts/lib/verify-commands.mjs", () => ({
  createVerifierCommands: createCommands,
}));

vi.mock("../../scripts/lib/portable-inventory.mjs", () => ({
  readPortableManifest: async () => ({ files: [] }),
  verifyPortableContents: async () => undefined,
}));

async function runPortableVerifier() {
  const parent = await createTestTempDirectory("rea-portable-verifier-test-");
  const directory = join(parent, "portable");
  await mkdir(join(directory, "runtime"), { recursive: true });
  await Promise.all([
    copyFile("scripts/lib/portable-launcher.ps1", join(directory, "rea.ps1")),
    copyFile(
      "scripts/lib/portable-node-bootstrap.mjs",
      join(directory, "runtime/launch.mjs"),
    ),
    writeFile(join(directory, "runtime/node.exe"), ""),
  ]);

  vi.resetModules();
  const { VerifierFixture } =
    await import("../../scripts/lib/verifier-fixture.mjs");
  const fixture = await VerifierFixture.open({ parent, private: false });
  const open = vi.spyOn(VerifierFixture, "open").mockResolvedValueOnce(fixture);
  const argv = process.argv;
  const platform = process.platform;
  process.argv = [...argv.slice(0, 2), "--directory", directory];
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.stubEnv("SystemRoot", parent);
  try {
    const failure: unknown =
      await import("../../scripts/verify-portable-windows.mjs").catch(
        (cause: unknown) => cause,
      );
    expect(open).toHaveBeenCalledOnce();
    return { failure, fixture };
  } finally {
    open.mockRestore();
    process.argv = argv;
    Object.defineProperty(process, "platform", { value: platform });
    vi.unstubAllEnvs();
  }
}

it("accounts for the Windows portable fixture when the command owner cannot start", async () => {
  const setup = new Error("command owner setup failed");
  createCommands.mockReset().mockRejectedValueOnce(setup);

  const { failure, fixture } = await runPortableVerifier();

  expect(failure).toBe(setup);
  expect(failure).toMatchObject({ cleanupLeases: [fixture] });
  await expect(access(fixture.path)).resolves.toBeUndefined();
  await fixture.release();
  await expect(access(fixture.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the Windows portable fixture until command cleanup confirms", async () => {
  const verification = new Error("portable probe failed");
  const cleanup = new Error("command owner still active");
  const exec = vi
    .fn()
    .mockRejectedValueOnce({
      stderr: "Portable verification forbids Node network connections",
    })
    .mockRejectedValueOnce(verification);
  const close = vi
    .fn()
    .mockRejectedValueOnce(cleanup)
    .mockResolvedValueOnce(undefined);
  createCommands.mockReset().mockResolvedValueOnce({ exec, close });

  const { failure, fixture } = await runPortableVerifier();

  expect(exec).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
  expect(failure).toMatchObject({
    cause: verification,
    cleanupLeases: [fixture],
  });
  expect(verifierFailureReasons(failure)).toEqual([
    verification.message,
    cleanup.message,
    expect.stringContaining(fixture.path),
  ]);
  await expect(access(fixture.path)).resolves.toBeUndefined();
  await fixture.release();
  expect(close).toHaveBeenCalledTimes(2);
  await expect(access(fixture.path)).rejects.toMatchObject({ code: "ENOENT" });
});
