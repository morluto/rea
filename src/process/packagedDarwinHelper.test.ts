import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  findPackagedDarwinHelper,
  PackagedDarwinHelperError,
} from "./packagedDarwinHelper.js";

it.skipIf(process.platform === "win32")(
  "falls back for an absent helper and follows a symlink to an executable file",
  async () => {
    const root = await createTestTempDirectory("packaged-darwin-helper-");
    const packaged = join(root, "packaged");
    const executable = join(root, "executable");
    expect(findPackagedDarwinHelper(packaged)).toBeUndefined();

    await symlink(executable, packaged);
    expect(findPackagedDarwinHelper(packaged)).toBeUndefined();

    await writeFile(executable, "", { mode: 0o755 });
    expect(findPackagedDarwinHelper(packaged)).toBe(packaged);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a directory or a file without execute permission",
  async () => {
    const root = await createTestTempDirectory("packaged-darwin-helper-");
    const file = join(root, "file");
    await writeFile(file, "", { mode: 0o644 });
    expect(() => findPackagedDarwinHelper(root)).toThrow(
      PackagedDarwinHelperError,
    );
    expect(() => findPackagedDarwinHelper(file)).toThrow(
      PackagedDarwinHelperError,
    );
  },
);
