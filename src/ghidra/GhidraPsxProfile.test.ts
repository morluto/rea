import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { isPsxExecutableTarget } from "../domain/binaryTargetTypes.js";
import { psxExe } from "../domain/psxExe.fixture.js";
import { silentLogger } from "../logger.js";
import { ghidraHeadlessArguments } from "./GhidraLauncher.js";
import { GhidraProvider } from "./GhidraProvider.js";
import {
  ghidraProfileConfig,
  ghidraProfileInstallationHost,
} from "./GhidraInstallation.fixture.js";

it("commits the admitted PS-X mappings before constructing an ephemeral Ghidra launch", async () => {
  const directory = await createTestTempDirectory("rea-psx-profile-");
  const targetPath = join(directory, "synthetic.psx");
  await writeFile(targetPath, psxExe());
  const selected = await parseBinaryTarget(targetPath);
  if (!selected.ok) throw selected.error;
  const target = selected.value;
  if (!isPsxExecutableTarget(target))
    throw new Error("Expected a PS-X executable target");
  const provider = new GhidraProvider(
    ghidraProfileConfig({}),
    silentLogger,
    {},
    ghidraProfileInstallationHost,
  );
  expect(provider.inspectTargetSupport(target).status).toBe("supported");
  const profile = await provider.resolveAnalysisProfile(target);
  if (!profile.ok) throw profile.error;
  expect(profile.value.profile?.parameters).toMatchObject({
    target_format: "psx-exe",
    import_mode: "ephemeral-source-immutable",
    loader: "BinaryLoader",
    language_id: "MIPS:LE:32:default",
    compiler_spec_id: "default",
    entry_point: "0x80010080",
    psx_exe: target.psx,
  });

  const bridgeScriptPath = join(directory, "ReaGhidraBridge.java");
  const options = {
    platform: "darwin" as const,
    projectRoot: directory,
    targetPath,
    bridgeScriptPath,
    descriptorPath: join(directory, "session.json"),
    ghidraLogPath: join(directory, "headless.log"),
    scriptLogPath: join(directory, "script.log"),
    psx: target.psx,
  };
  const args = ghidraHeadlessArguments(options);
  expect(
    args.slice(args.indexOf("-import"), args.indexOf("-readOnly")),
  ).toEqual([
    "-import",
    targetPath,
    "-loader",
    "BinaryLoader",
    "-loader-baseAddr",
    "0x0",
    "-processor",
    "MIPS:LE:32:default",
    "-cspec",
    "default",
  ]);
  const preparePath = join(directory, "ReaGhidraPreparePsx.java");
  const prepareAt = args.indexOf(preparePath);
  expect(args.slice(prepareAt - 1, prepareAt + 10)).toEqual([
    "-preScript",
    preparePath,
    "6144",
    "2048",
    "2147549184",
    "4096",
    "2147549312",
    "2147713024",
    "2149580784",
    "2147680256",
    "512",
  ]);
  expect(args).toContain("-deleteProject");
  expect(() =>
    ghidraHeadlessArguments({ ...options, dosMz: true }),
  ).toThrowError(expect.objectContaining({ code: "psx_exe_combined" }));
});
