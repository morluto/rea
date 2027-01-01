import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createLinkedIl2cppMetadataFixture } from "../../fixtures/il2cpp/metadata.js";
import {
  createElfFixture,
  createIl2cppBinaryFixture,
} from "../../fixtures/il2cpp/binary.js";

it("accepts an uppercase 0X prefix in --seed-base", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-seed-base-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "libil2cpp.so");
  const seeds = join(root, "seeds.tsv");
  await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
  await writeFile(binaryPath, createElfFixture(createIl2cppBinaryFixture()));
  const result = await serveInProcessCli(createCli({}), [
    "inspect-il2cpp-metadata",
    path,
    "--binary",
    binaryPath,
    "--ghidra-seeds",
    seeds,
    "--seed-base",
    "0X100000",
    "--json",
  ]);
  expect(result.exitCode, result.stdout).toBe(0);
  expect((await readFile(seeds, "utf8")).split("\n")[0]).toBe(
    "0x100200\tfunction\tGame.Player$$.ctor",
  );
});
