import { symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { isDirectEntrypoint } from "./CurrentEntrypointPath.js";

it("matches a symlinked argv path only while it resolves to the module", async () => {
  const directory = await createTestTempDirectory("rea-entrypoint-");
  const link = join(directory, "link.js");
  await symlink(fileURLToPath(import.meta.url), link);
  expect(isDirectEntrypoint(link, import.meta.url)).toBe(true);
  expect(isDirectEntrypoint(link, pathToFileURL(link).href)).toBe(false);

  await unlink(link);
  expect(isDirectEntrypoint(link, import.meta.url)).toBe(false);
  expect(isDirectEntrypoint(link, pathToFileURL(link).href)).toBe(false);
});

it("reports no direct run when no argv path was supplied", () => {
  expect(isDirectEntrypoint(undefined, import.meta.url)).toBe(false);
});
