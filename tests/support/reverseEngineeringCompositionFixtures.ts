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
  radare2: () =>
    ok({
      executable: "unused-radare2",
      arguments: [path],
      repair: fixtureCommandRepair,
      identity: { id: "test.radare2", name: "Test Radare2", version: null },
    }),
  radare2Inspect: () =>
    ok({
      executable: "unused-radare2",
      arguments: ["-c", "iSj", path],
      repair: fixtureCommandRepair,
      identity: { id: "test.radare2", name: "Test Radare2", version: null },
    }),
  radiff2: () =>
    ok({
      executable: "unused-radiff2",
      arguments: [path],
      repair: fixtureCommandRepair,
      identity: { id: "test.radiff2", name: "Test radiff2", version: null },
    }),
  rabin2: () =>
    ok({
      executable: "unused-rabin2",
      arguments: ["-Ij", path],
      repair: fixtureCommandRepair,
      identity: { id: "test.rabin2", name: "Test rabin2", version: null },
    }),
  rasm2: () =>
    ok({
      executable: "unused-rasm2",
      arguments: ["-d", "90"],
      repair: fixtureCommandRepair,
      identity: { id: "test.rasm2", name: "Test rasm2", version: null },
    }),
  rafind2: () =>
    ok({
      executable: "unused-rafind2",
      arguments: ["-j", "-s", "needle", path],
      repair: fixtureCommandRepair,
      identity: { id: "test.rafind2", name: "Test rafind2", version: null },
    }),
  rahash2: () =>
    ok({
      executable: "unused-rahash2",
      arguments: ["-j", "-a", "sha256", path],
      repair: fixtureCommandRepair,
      identity: { id: "test.rahash2", name: "Test rahash2", version: null },
    }),
  rasign2: () =>
    ok({
      executable: "unused-rasign2",
      arguments: ["-j", path],
      repair: fixtureCommandRepair,
      identity: { id: "test.rasign2", name: "Test rasign2", version: null },
    }),
});
