import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareJdkJavaOptions } from "../../../../src/ghidra/GhidraJavaOptions.js";
import { ArtifactResourceScope } from "../../../../src/resources/index.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

const scopes: ArtifactResourceScope[] = [];
afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => scope.close()));
});

describe("Ghidra JVM argument-file admission", () => {
  it("admits a literal @ argument after the file disables expansion", async () => {
    const root = await createTestTempDirectory("rea-ghidra-options-disabled-");
    const optionsFile = join(root, "options.args");
    const directory = join(root, "prepared");
    const content = "--disable-@files\n--class-path @literal\n-Dnote=kept\n";
    await mkdir(directory);
    await writeFile(optionsFile, content);
    const resources = new ArtifactResourceScope();
    scopes.push(resources);

    const prepared = await prepareJdkJavaOptions(`@${optionsFile}`, {
      resources,
      directory,
      platform: process.platform,
    });

    expect(prepared).toContain("@");
    const snapshots = await readdir(directory);
    expect(snapshots).toHaveLength(1);
    expect(await readFile(join(directory, snapshots[0]!), "utf8")).toBe(
      content,
    );
  });

  it("keeps an @ value supplied by an argument file literal", async () => {
    const root = await createTestTempDirectory("rea-ghidra-options-literal-");
    const optionsFile = join(root, "options.args");
    const directory = join(root, "prepared");
    const content = "--class-path\n@literal-paths\n-Dnote=kept\n";
    await mkdir(directory);
    await writeFile(optionsFile, content);
    const resources = new ArtifactResourceScope();
    scopes.push(resources);

    const prepared = await prepareJdkJavaOptions(`@${optionsFile}`, {
      resources,
      directory,
      platform: process.platform,
    });

    expect(prepared).toContain("@");
    const snapshots = await readdir(directory);
    expect(snapshots).toHaveLength(1);
    expect(await readFile(join(directory, snapshots[0]!), "utf8")).toBe(
      content,
    );
  });
});
