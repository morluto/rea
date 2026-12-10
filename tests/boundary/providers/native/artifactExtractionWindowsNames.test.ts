import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { beforeEach, expect, it, vi } from "vitest";

import { parseBinaryTarget } from "../../../../src/application/BinaryTargetResolver.js";
import { artifactExtractionExecutionSchema } from "../../../../src/contracts/artifactToolContracts.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { SafeOutputTree } from "../../../../src/resources/SafeOutputTree.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { withArtifactClient } from "../../../support/artifactClientScope.js";

// The output tree applies its platform's naming rules; select Windows for the
// destination only, so the refusal is exercised on every host.
beforeEach(() => {
  const create = SafeOutputTree.create.bind(SafeOutputTree);
  const spy = vi
    .spyOn(SafeOutputTree, "create")
    .mockImplementation((root, _platform, options) =>
      create(root, "win32", options),
    );
  return () => {
    spy.mockRestore();
  };
});

it.each([
  { member: "dir/name.", decoy: "dir/name" },
  { member: "dir/space ", decoy: "dir/space" },
])(
  "refuses Windows extraction of $member, which Win32 paths open as $decoy",
  async ({ member, decoy }) => {
    const root = await createTestTempDirectory("rea-artifact-win32-name-");
    const path = join(root, "fixture.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add(decoy, new TextReader("decoy"));
    await writer.add(member, new TextReader("member"));
    await writeFile(path, await writer.close());
    const parsed = await parseBinaryTarget(path);
    if (!parsed.ok) throw parsed.error;

    const output = join(root, "output");
    const extracted = await withArtifactClient(parsed.value, (client) =>
      client.execute(
        "extract_artifact",
        artifactExtractionExecutionSchema.parse({ output_root: output }),
      ),
    );
    if (extracted.ok) throw new Error(`expected a refusal of ${member}`);
    const detail = `Destination filesystem cannot represent ${JSON.stringify(member)}. Windows paths drop a trailing dot or space from a name, so other programs would open a different file or none. Leave this path out of the selection, or write the output on a non-Windows host.`;
    expect(projectAnalysisError(extracted.error)).toMatchObject({
      message: detail,
      details: { operation: "extract_artifact", reason: "path", detail },
    });
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["NUL", "NUL/inner.txt"])(
  "refuses Windows extraction of $member, which Win32 paths open as the null device",
  async (member) => {
    const root = await createTestTempDirectory("rea-artifact-win32-name-");
    const path = join(root, "fixture.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("sub/readme.txt", new TextReader("ok"));
    await writer.add(member, new TextReader("member"));
    await writeFile(path, await writer.close());
    const parsed = await parseBinaryTarget(path);
    if (!parsed.ok) throw parsed.error;

    const output = join(root, "output");
    const extracted = await withArtifactClient(parsed.value, (client) =>
      client.execute(
        "extract_artifact",
        artifactExtractionExecutionSchema.parse({ output_root: output }),
      ),
    );
    if (extracted.ok) throw new Error(`expected a refusal of ${member}`);
    const detail = `Destination filesystem cannot represent ${JSON.stringify(member)}. Windows paths open a name that is exactly NUL as the null device, so other programs would read nothing or fail to delete it. Leave this path out of the selection, or write the output on a non-Windows host.`;
    expect(projectAnalysisError(extracted.error)).toMatchObject({
      message: detail,
      details: { operation: "extract_artifact", reason: "path", detail },
    });
    await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("extracts Windows device names as ordinary files", async () => {
  const root = await createTestTempDirectory("rea-artifact-win32-device-");
  const path = join(root, "fixture.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("drivers/aux.c", new TextReader("aux"));
  await writer.add("NUL.txt", new TextReader("nul"));
  await writeFile(path, await writer.close());
  const parsed = await parseBinaryTarget(path);
  if (!parsed.ok) throw parsed.error;

  const output = join(root, "output");
  const extracted = await withArtifactClient(parsed.value, (client) =>
    client.execute(
      "extract_artifact",
      artifactExtractionExecutionSchema.parse({ output_root: output }),
    ),
  );
  if (!extracted.ok) throw extracted.error;
  expect((await lstat(join(output, "drivers", "aux.c"))).isFile()).toBe(true);
  expect((await lstat(join(output, "NUL.txt"))).isFile()).toBe(true);
});
