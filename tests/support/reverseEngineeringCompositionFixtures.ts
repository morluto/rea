import type { ReverseEngineeringCommandPort } from "../../src/application/reverse/ReverseEngineeringCommandPort.js";
import { ok } from "../../src/domain/result.js";
import { writeFile } from "node:fs/promises";
import { OwnedCommandFailure } from "../../src/process/OwnedCommand.js";
import type { ProviderProcessSnapshot } from "../../src/process/ProviderProcess.js";
import { join } from "node:path";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

export const createArtifact = async (): Promise<{
  directory: string;
  path: string;
}> => {
  const directory = await createTestTempDirectory("rea-reverse-edge-");
  const path = join(directory, "sample.bin");
  await writeFile(path, "initial artifact");
  return { directory, path };
};

export const providerSnapshot = (
  overrides: Partial<ProviderProcessSnapshot> = {},
): ProviderProcessSnapshot => ({
  stdout: { text: "captured owned output", bytes: 21, observedBytes: 21 },
  stderr: { text: "diagnostic", bytes: 10, observedBytes: 10 },
  exitCode: 0,
  signal: null,
  ...overrides,
});

export const ownedOutput = (
  stdout = "",
  stderr = "",
  overrides: Partial<ProviderProcessSnapshot> = {},
): ProviderProcessSnapshot => {
  const stdoutBytes = Buffer.byteLength(stdout);
  const stderrBytes = Buffer.byteLength(stderr);
  return {
    stdout: { text: stdout, bytes: stdoutBytes, observedBytes: stdoutBytes },
    stderr: { text: stderr, bytes: stderrBytes, observedBytes: stderrBytes },
    exitCode: 0,
    signal: null,
    ...overrides,
  };
};

export const ownedFailure = (
  reason: OwnedCommandFailure["reason"],
  snapshot: ProviderProcessSnapshot | null,
  options?: ConstructorParameters<typeof OwnedCommandFailure>[4],
): OwnedCommandFailure =>
  new OwnedCommandFailure(
    reason,
    `owned command ${reason}`,
    snapshot,
    null,
    options,
  );

export const fixtureCommandRepair = {
  provider: "fixture",
  setting: "REA_FIXTURE_COMMAND",
  remediationAction: "Configure the fixture command.",
} as const;

export const unusedReverseEngineeringCommands = (
  path: string,
): ReverseEngineeringCommandPort => ({
  objdump: () =>
    ok({
      executable: "unused-objdump",
      arguments: [path],
      repair: fixtureCommandRepair,
      identity: { id: "test.objdump", name: "Test objdump", version: null },
    }),
  rizin: () =>
    ok({
      executable: "unused-rizin",
      arguments: [path],
      repair: fixtureCommandRepair,
      identity: { id: "test.rizin", name: "Test Rizin", version: null },
    }),
  rizinSuite: () =>
    ok({
      executable: "unused-rizin",
      arguments: [],
      repair: fixtureCommandRepair,
      identity: { id: "test.rizin", name: "Test Rizin", version: null },
    }),
});
