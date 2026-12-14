import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { beforeEach, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  inspectSquirrelPackageInputSchema,
  squirrelPackageSchema,
} from "../domain/squirrel/squirrelPackage.js";
import {
  nuspec,
  releasesText,
  sha1Hex,
  squirrelFullPackage,
  squirrelSetupImage,
  zipOf,
} from "./SquirrelPackage.fixture.js";
import { SquirrelPackageProvider } from "./SquirrelPackageProvider.js";

// The real allowance is at least 256 MiB; a small one keeps the fixtures small
// while the parser still sizes it from the bundle it read.
vi.mock("../domain/artifactExpansionBudget.js", () => ({
  artifactExpansionBudgetBytes: vi.fn(),
}));
const allowance = vi.mocked(artifactExpansionBudgetBytes);

beforeEach(() => {
  allowance.mockReset();
});

const inspect = async (image: Buffer) => {
  const root = await createTestTempDirectory("rea-squirrel-expansion-");
  const path = join(root, "Setup.exe");
  await writeFile(path, image);
  const provider = new SquirrelPackageProvider();
  try {
    return await provider.inspect(
      inspectSquirrelPackageInputSchema.parse({ path }),
    );
  } finally {
    await provider.close();
  }
};

const nuspecBytes = (version: string): number =>
  Buffer.byteLength(nuspec("DemoApp", version));

const twoPackageBundle = async () => {
  const first = await squirrelFullPackage();
  const second = await squirrelFullPackage({ version: "1.2.4" });
  const bundle = await zipOf([
    { name: "Update.exe", data: "MZ synthetic Update.exe" },
    { name: "DemoApp-1.2.3-full.nupkg", data: first, stored: true },
    { name: "DemoApp-1.2.4-full.nupkg", data: second, stored: true },
  ]);
  return { first, second, bundle };
};

it("bounds the bytes expanded across all bundled packages, not only each one", async () => {
  // Each package fits max_package_bytes and the allowance alone; both do not.
  const { first, second, bundle } = await twoPackageBundle();
  const total =
    first.length + nuspecBytes("1.2.3") + second.length + nuspecBytes("1.2.4");
  allowance.mockReturnValue(total - nuspecBytes("1.2.4") - 1);
  const result = await inspect(squirrelSetupImage(bundle));
  expect(allowance).toHaveBeenCalledWith(bundle.length);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    retryable: false,
    message: expect.stringContaining(
      `above the ${String(total - nuspecBytes("1.2.4") - 1)}-byte allowance shared by every member of this bundle`,
    ),
  });
  // A fixed ceiling: no tool parameter is offered as its recovery.
  expect(result.error).not.toHaveProperty("limit.parameter");
});

it("reads every bundled package when their total fits the shared allowance", async () => {
  const { first, second, bundle } = await twoPackageBundle();
  const total =
    first.length + nuspecBytes("1.2.3") + second.length + nuspecBytes("1.2.4");
  allowance.mockReturnValue(total);
  const result = await inspect(squirrelSetupImage(bundle));
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  expect(
    squirrelPackageSchema.parse(result.value).packages.map((p) => p.bytes),
  ).toEqual([first.length, second.length]);
});

it("charges each package's expanded metadata to the shared allowance", async () => {
  const { first, second, bundle } = await twoPackageBundle();
  const total =
    first.length + nuspecBytes("1.2.3") + second.length + nuspecBytes("1.2.4");
  // Every package fits; the last package's .nuspec is one byte over.
  allowance.mockReturnValue(total - 1);
  const result = await inspect(squirrelSetupImage(bundle));
  if (result.ok) throw new Error("Expected the shared allowance to refuse");
  expect(result.error.message).toContain(
    `need at least ${String(total)} expanded bytes, above the ${String(total - 1)}-byte allowance`,
  );
  expect(result.error).not.toHaveProperty("limit.parameter");
});

it("leaves a RELEASES line unchecked when its member exceeds what the allowance has left", async () => {
  const pkg = await squirrelFullPackage();
  const extra = Buffer.alloc(64, 1);
  const releases = releasesText([
    {
      sha1: sha1Hex(pkg),
      filename: "DemoApp-1.2.3-full.nupkg",
      size: pkg.length,
    },
    { sha1: sha1Hex(extra), filename: "notes.bin", size: extra.length },
  ]);
  const bundle = await zipOf([
    { name: "Update.exe", data: "MZ synthetic Update.exe" },
    { name: "RELEASES", data: releases },
    { name: "DemoApp-1.2.3-full.nupkg", data: pkg, stored: true },
    { name: "notes.bin", data: extra, stored: true },
  ]);
  // The package and RELEASES fit; the 64-byte member does not.
  allowance.mockReturnValue(
    pkg.length + nuspecBytes("1.2.3") + Buffer.byteLength(releases) + 63,
  );
  const result = await inspect(squirrelSetupImage(bundle));
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const checks = squirrelPackageSchema
    .parse(result.value)
    .releases?.entries.map((entry) => [entry.filename, entry.check.status]);
  expect(checks).toEqual([
    ["DemoApp-1.2.3-full.nupkg", "match"],
    ["notes.bin", "not-checked"],
  ]);
});
