import { spawnFailure } from "../support/process/spawnFailure.js";
import type { Stats } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../support/closedAfterTest.js";

import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { ReverseEngineeringService } from "../../src/application/reverse/ReverseEngineeringService.js";
import { findsNoExecutable } from "../support/reverseEngineeringService.js";
import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";
import { REVERSE_ENGINEERING_TOOL_CONTRACTS } from "../../src/contracts/reverseEngineeringToolContracts.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { ok } from "../../src/domain/result.js";
import { commandObservationSchema } from "../../src/domain/commandObservation.js";
import { createReverseEngineeringCommandPort } from "../../src/composition/reverseEngineering.js";
import type { runOwnedCommand } from "../../src/process/OwnedCommand.js";
import {
  fixtureCommandRepair,
  ownedOutput,
  unusedReverseEngineeringCommands,
} from "../support/reverseEngineeringCompositionFixtures.js";

it("uses provider profiles supplied through the application port", async () => {
  const directory = await createTestTempDirectory("rea-reverse-port-");
  const path = join(directory, "fixture.bin");
  await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  const run = vi.fn<typeof runOwnedCommand>(async () =>
    ownedOutput("injected"),
  );
  const service = new ReverseEngineeringService({
    environment: { REA_OBJDUMP_COMMAND: "ambient-objdump" },
    commands: {
      objdump: () =>
        ok({
          executable: "injected-objdump",
          arguments: ["--injected", path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.objdump",
            name: "Injected objdump",
            version: null,
          },
          environmentOverrides: { INJECTED_PROFILE: "yes" },
        }),
      rizin: () =>
        ok({
          executable: "injected-rizin",
          arguments: ["--injected", path],
          repair: fixtureCommandRepair,
          identity: { id: "test.rizin", name: "Injected Rizin", version: null },
        }),
      radare2: () =>
        ok({
          executable: "injected-radare2",
          arguments: ["--injected", path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.radare2",
            name: "Injected Radare2",
            version: null,
          },
        }),
      radare2Inspect: () =>
        ok({
          executable: "injected-radare2",
          arguments: ["--injected", path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.radare2",
            name: "Injected Radare2",
            version: null,
          },
        }),
      radiff2: () =>
        ok({
          executable: "injected-radiff2",
          arguments: ["--injected", path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.radiff2",
            name: "Injected radiff2",
            version: null,
          },
        }),
      rabin2: () =>
        ok({
          executable: "injected-rabin2",
          arguments: ["--injected", path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rabin2",
            name: "Injected rabin2",
            version: null,
          },
        }),
      rasm2: () =>
        ok({
          executable: "injected-rasm2",
          arguments: ["--injected", "90"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rasm2",
            name: "Injected rasm2",
            version: null,
          },
        }),
      rafind2: () =>
        ok({
          executable: "injected-rafind2",
          arguments: ["--injected", "needle"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rafind2",
            name: "Injected rafind2",
            version: null,
          },
        }),
      rahash2: () =>
        ok({
          executable: "injected-rahash2",
          arguments: ["--injected", "sha256"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rahash2",
            name: "Injected rahash2",
            version: null,
          },
        }),
      rasign2: () =>
        ok({
          executable: "injected-rasign2",
          arguments: ["--injected", "sig"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rasign2",
            name: "Injected rasign2",
            version: null,
          },
        }),
    },
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  const result = await service.inspectWithObjdump({
    path,
    operation: "file_headers",
  });
  expect(result.ok).toBe(true);
  const spawn = run.mock.calls[0]?.[0];
  expect(spawn?.command).toBe("injected-objdump");
  expect(spawn?.arguments).toEqual(["--injected", path]);
  expect(spawn?.env?.INJECTED_PROFILE).toBe("yes");
  if (result.ok) expect(result.value.provider.id).toBe("test.objdump");
});

it("does not reintroduce ambient variables absent from the captured provider environment", async () => {
  const directory = await createTestTempDirectory("rea-reverse-env-");
  const path = join(directory, "fixture.bin");
  const variable = "REA_TEST_LATE_PROVIDER_ENV";
  const previous = process.env[variable];
  await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  process.env[variable] = "late-ambient-value";
  const run = vi.fn<typeof runOwnedCommand>(async () =>
    ownedOutput("captured"),
  );
  const service = new ReverseEngineeringService({
    environment: { REA_OBJDUMP_COMMAND: "captured-objdump" },
    commands: {
      objdump: () =>
        ok({
          executable: "captured-objdump",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.objdump",
            name: "Captured objdump",
            version: null,
          },
          environmentOverrides: { PROFILE_VALUE: "explicit" },
        }),
      rizin: () =>
        ok({
          executable: "captured-rizin",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: { id: "test.rizin", name: "Captured Rizin", version: null },
        }),
      radare2: () =>
        ok({
          executable: "captured-radare2",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.radare2",
            name: "Captured Radare2",
            version: null,
          },
        }),
      radare2Inspect: () =>
        ok({
          executable: "captured-radare2",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.radare2",
            name: "Captured Radare2",
            version: null,
          },
        }),
      radiff2: () =>
        ok({
          executable: "captured-radiff2",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.radiff2",
            name: "Captured radiff2",
            version: null,
          },
        }),
      rabin2: () =>
        ok({
          executable: "captured-rabin2",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rabin2",
            name: "Captured rabin2",
            version: null,
          },
        }),
      rasm2: () =>
        ok({
          executable: "captured-rasm2",
          arguments: ["90"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rasm2",
            name: "Captured rasm2",
            version: null,
          },
        }),
      rafind2: () =>
        ok({
          executable: "captured-rafind2",
          arguments: ["needle"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rafind2",
            name: "Captured rafind2",
            version: null,
          },
        }),
      rahash2: () =>
        ok({
          executable: "captured-rahash2",
          arguments: ["sha256"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rahash2",
            name: "Captured rahash2",
            version: null,
          },
        }),
      rasign2: () =>
        ok({
          executable: "captured-rasign2",
          arguments: ["sig"],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.rasign2",
            name: "Captured rasign2",
            version: null,
          },
        }),
    },
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  try {
    await service.inspectWithObjdump({ path, operation: "file_headers" });
    expect(run.mock.calls[0]?.[0].env).toEqual({
      REA_OBJDUMP_COMMAND: "captured-objdump",
      PROFILE_VALUE: "explicit",
    });
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

it("projects missing and non-file objdump targets with actionable path reasons", async () => {
  const directory = await createTestTempDirectory(
    "rea-reverse-invalid-target-",
  );
  const missing = join(directory, "missing.bin");
  const run = vi.fn(async () => ownedOutput());
  const service = new ReverseEngineeringService({
    commands: {
      objdump: () =>
        ok({
          executable: "unused-objdump",
          arguments: [missing],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.objdump",
            name: "Test objdump",
            version: null,
          },
        }),
      rizin: ({ path }) =>
        ok({
          executable: "unused-rizin",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: { id: "test.rizin", name: "Test Rizin", version: null },
        }),
      radare2: ({ path }) =>
        ok({
          executable: "unused-radare2",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: { id: "test.radare2", name: "Test Radare2", version: null },
        }),
      radare2Inspect: ({ path }) =>
        ok({
          executable: "unused-radare2",
          arguments: ["-c", "iSj", path],
          repair: fixtureCommandRepair,
          identity: { id: "test.radare2", name: "Test Radare2", version: null },
        }),
      radiff2: () =>
        ok({
          executable: "unused-radiff2",
          arguments: [missing],
          repair: fixtureCommandRepair,
          identity: { id: "test.radiff2", name: "Test radiff2", version: null },
        }),
      rabin2: () =>
        ok({
          executable: "unused-rabin2",
          arguments: ["-Ij", missing],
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
          arguments: ["-j", "-s", "needle", missing],
          repair: fixtureCommandRepair,
          identity: { id: "test.rafind2", name: "Test rafind2", version: null },
        }),
      rahash2: () =>
        ok({
          executable: "unused-rahash2",
          arguments: ["-j", "-a", "sha256", missing],
          repair: fixtureCommandRepair,
          identity: { id: "test.rahash2", name: "Test rahash2", version: null },
        }),
      rasign2: () =>
        ok({
          executable: "unused-rasign2",
          arguments: ["-j", missing],
          repair: fixtureCommandRepair,
          identity: { id: "test.rasign2", name: "Test rasign2", version: null },
        }),
    },
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  for (const [path, reason, code] of [
    [missing, "not found", "ENOENT"],
    [directory, "not a regular file", "EINVAL"],
  ] as const) {
    const result = await service.inspectWithObjdump({
      path,
      operation: "symbols",
    });
    if (result.ok) throw new Error("Expected target validation failure");
    expect(result.error.cause).toMatchObject({ code });
    const projection = projectAnalysisError(result.error);
    expect(analysisErrorProjectionSchema.safeParse(projection).success).toBe(
      true,
    );
    expect(projection).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      message: expect.stringContaining(path),
      recovery: {
        kind: "inspect_input_contract",
        operation: "inspect_with_objdump",
      },
      details: {
        operation: "inspect_with_objdump",
        issues: [
          {
            path: ["path"],
            reason: "invalid_value",
            message: expect.stringContaining(reason),
          },
        ],
      },
    });
  }
  expect(run).not.toHaveBeenCalled();
});

it("keeps target preflight I/O failures out of invalid-input classification", async () => {
  const directory = await createTestTempDirectory(
    "rea-reverse-target-io-failure-",
  );
  const path = join(directory, "fixture.bin");
  await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  const ioFailure = Object.assign(new Error("device I/O failure"), {
    code: "EIO",
  });
  const stat = vi.fn(async () => {
    throw ioFailure;
  });
  const run = vi.fn(async () => ownedOutput());
  const service = new ReverseEngineeringService({
    stat,
    commands: {
      objdump: () =>
        ok({
          executable: "unused-objdump",
          arguments: [path],
          repair: fixtureCommandRepair,
          identity: {
            id: "test.objdump",
            name: "Test objdump",
            version: null,
          },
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
    },
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  const result = await service.inspectWithObjdump({
    path,
    operation: "symbols",
  });
  if (result.ok) throw new Error("Expected target preflight I/O failure");
  expect(result.error).toMatchObject({
    _tag: "ProviderAdapterError",
    cause: ioFailure,
    diagnostics: { phase: "target_preflight", system_code: "EIO" },
  });
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "execution_failure",
    category: "execution_failure",
    retryable: false,
    details: {
      provider_id: "test.objdump",
      operation: "inspect_with_objdump",
      diagnostics: { phase: "target_preflight", system_code: "EIO" },
    },
  });
  expect(run).not.toHaveBeenCalled();
  expect(stat).toHaveBeenCalledOnce();
});

it("preflights both compare operands before launching radiff2", async () => {
  const directory = await createTestTempDirectory("rea-compare-preflight-");
  const pathA = join(directory, "a.bin");
  await writeFile(pathA, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  const run = vi.fn(async () => ownedOutput());
  const service = new ReverseEngineeringService({
    stat: vi.fn(
      async () =>
        ({
          isFile: () => true,
          size: 4,
        }) as unknown as Stats,
    ),
    commands: {
      objdump: () =>
        ok({
          executable: "unused-objdump",
          arguments: [pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.objdump", name: "Test objdump", version: null },
        }),
      rizin: () =>
        ok({
          executable: "unused-rizin",
          arguments: [pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.rizin", name: "Test Rizin", version: null },
        }),
      radare2: () =>
        ok({
          executable: "unused-radare2",
          arguments: [pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.radare2", name: "Test Radare2", version: null },
        }),
      radare2Inspect: () =>
        ok({
          executable: "unused-radare2",
          arguments: ["-c", "iSj", pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.radare2", name: "Test Radare2", version: null },
        }),
      radiff2: () =>
        ok({
          executable: "unused-radiff2",
          arguments: [pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.radiff2", name: "Test radiff2", version: null },
        }),
      rabin2: () =>
        ok({
          executable: "unused-rabin2",
          arguments: ["-Ij", pathA],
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
          arguments: ["-j", "-s", "needle", pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.rafind2", name: "Test rafind2", version: null },
        }),
      rahash2: () =>
        ok({
          executable: "unused-rahash2",
          arguments: ["-j", "-a", "sha256", pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.rahash2", name: "Test rahash2", version: null },
        }),
      rasign2: () =>
        ok({
          executable: "unused-rasign2",
          arguments: ["-j", pathA],
          repair: fixtureCommandRepair,
          identity: { id: "test.rasign2", name: "Test rasign2", version: null },
        }),
    },
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  const result = await service.compareWithRadiff2({
    path_a: pathA,
    path_b: join(directory, "missing.bin"),
    operation: "bytes",
  });
  if (result.ok) throw new Error("Expected a path_b preflight refusal");
  expect(run).not.toHaveBeenCalled();
  expect(JSON.stringify(result.error)).toContain("path_b");
});

it("reports a path_b operand the run replaced", async () => {
  const directory = await createTestTempDirectory("rea-compare-swap-");
  const pathA = join(directory, "a.bin");
  const pathB = join(directory, "b.bin");
  await writeFile(pathA, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  await writeFile(pathB, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  const run = vi.fn<typeof runOwnedCommand>(async () => {
    await writeFile(pathB, Buffer.from([1, 2, 3]));
    return ownedOutput();
  });
  const service = new ReverseEngineeringService({
    commands: unusedReverseEngineeringCommands(pathA),
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  const result = await service.compareWithRadiff2({
    path_a: pathA,
    path_b: pathB,
    operation: "bytes",
  });
  if (!result.ok) throw new Error("Expected the comparison to complete");
  const observation = commandObservationSchema.parse(
    result.value.normalized_result,
  );
  expect(observation.path_b_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(observation.path_b_sha256_after).not.toEqual(
    observation.path_b_sha256,
  );
  expect(observation.path_b_changed).toBe(true);
  expect(observation.artifact_changed).toBe(false);
});

it("reports an unknown path_b change when its post-run digest fails", async () => {
  const directory = await createTestTempDirectory("rea-compare-unreadable-");
  const pathA = join(directory, "a.bin");
  const pathB = join(directory, "b.bin");
  await writeFile(pathA, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  await writeFile(pathB, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  const run = vi.fn<typeof runOwnedCommand>(async () => {
    await rm(pathB);
    return ownedOutput();
  });
  const service = new ReverseEngineeringService({
    commands: unusedReverseEngineeringCommands(pathA),
    processes: { lookup: findsNoExecutable, runOwned: run },
  });

  const result = await service.compareWithRadiff2({
    path_a: pathA,
    path_b: pathB,
    operation: "bytes",
  });
  if (!result.ok) throw new Error("Expected the comparison to complete");
  const observation = commandObservationSchema.parse(
    result.value.normalized_result,
  );
  expect(observation.path_b_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(observation.path_b_sha256_after).toBeNull();
  expect(observation.path_b_changed).toBeNull();
  expect(result.value.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining(
        "The post-run digest of path_b could not be captured",
      ),
    ]),
  );
});

it.each([
  { code: "ELOOP", reason: "symbolic-link loop" },
  { code: "ENAMETOOLONG", reason: "path is too long" },
])(
  "classifies selected target $code as correctable input",
  async ({ code, reason }) => {
    const directory = await createTestTempDirectory(
      "rea-reverse-target-path-error-",
    );
    const path = join(directory, "fixture.bin");
    const pathFailure = Object.assign(new Error(`stat failed: ${code}`), {
      code,
    });
    const stat = vi.fn(async () => {
      throw pathFailure;
    });
    const run = vi.fn(async () => ownedOutput());
    const service = new ReverseEngineeringService({
      stat,
      commands: unusedReverseEngineeringCommands(path),
      processes: { lookup: findsNoExecutable, runOwned: run },
    });

    const result = await service.inspectWithObjdump({
      path,
      operation: "symbols",
    });
    if (result.ok) throw new Error(`Expected ${code} target path failure`);
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      cause: pathFailure,
    });
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      message: expect.stringContaining(path),
      details: {
        operation: "inspect_with_objdump",
        issues: [
          {
            path: ["path"],
            reason: "invalid_value",
            message: expect.stringContaining(reason),
          },
        ],
      },
    });
    expect(run).not.toHaveBeenCalled();
    expect(stat).toHaveBeenCalledOnce();
  },
);

it.each([
  {
    operation: "inspect_with_objdump",
    environment: { PATH: "", REA_OBJDUMP_COMMAND: "rea-missing-objdump" },
    run: (service: ReverseEngineeringService, signal?: AbortSignal) =>
      service.inspectWithObjdump(
        { path: "artifact", operation: "file_headers" },
        signal === undefined ? {} : { signal },
      ),
    command: "rea-missing-objdump",
    reason: { lookup_failure: "not_found" },
  },
  {
    operation: "execute_rizin_command",
    environment: { PATH: "C:\\tools", PATHEXT: ".EXE;C:\\bad" },
    run: (service: ReverseEngineeringService, signal?: AbortSignal) =>
      service.executeRizinCommand(
        { path: "artifact", command: "i" },
        signal === undefined ? {} : { signal },
      ),
    command: "rizin",
  },
  {
    operation: "execute_radare2_command",
    environment: { PATH: "", REA_R2_COMMAND: "rea-missing-r2" },
    run: (service: ReverseEngineeringService, signal?: AbortSignal) =>
      service.executeRadare2Command(
        { path: "artifact", command: "iI" },
        signal === undefined ? {} : { signal },
      ),
    command: "rea-missing-r2",
    reason: { lookup_failure: "not_found" },
  },
  {
    operation: "compare_with_radiff2",
    environment: { PATH: "", REA_R2_COMMAND: "rea-missing-r2" },
    run: (service: ReverseEngineeringService, signal?: AbortSignal) =>
      service.compareWithRadiff2(
        { path_a: "a", path_b: "b", operation: "bytes" },
        signal === undefined ? {} : { signal },
      ),
    command: "radiff2",
    reason: { lookup_failure: "not_found" },
  },
])(
  "refuses $operation on Windows when the bare command is not found on PATH, launching nothing",
  async ({ operation, environment, run: execute, command, reason }) => {
    const run = vi.fn(async () => ownedOutput());
    const service = new ReverseEngineeringService({
      environment,
      commands: createReverseEngineeringCommandPort(environment, "win32"),
      processes: { lookup: findsNoExecutable, runOwned: run },
    });
    const result = await execute(service);
    if (result.ok) throw new Error("Expected a lookup refusal");
    const projection = projectAnalysisError(result.error);
    expect(analysisErrorProjectionSchema.safeParse(projection).success).toBe(
      true,
    );
    expect(projection).toMatchObject({
      code: "capability_unavailable",
      details: {
        operation,
        diagnostics: { boundary: "provider-lookup", command, ...reason },
      },
    });
    expect(service.observedLaunchFailures()).toEqual({
      [operation]: {
        reason: projection.message,
        remediation: projection.remediation.action,
      },
    });
    const controller = new AbortController();
    const abortReason = new Error("caller stopped");
    controller.abort(abortReason);
    const cancelled = await execute(service, controller.signal);
    expect(cancelled).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", cause: abortReason },
    });
    expect(run).not.toHaveBeenCalled();
  },
);

it("reports a launch refusal with the repair the command port names", async () => {
  const profile = {
    executable: "fixture-command",
    arguments: [],
    repair: fixtureCommandRepair,
    identity: { id: "test.fixture", name: "Fixture", version: null },
  };
  const service = closedAfterTest(
    new ReverseEngineeringService({
      commands: {
        objdump: () => ok(profile),
        rizin: () => ok(profile),
        radare2: () => ok(profile),
        radiff2: () => ok(profile),
        radare2Inspect: () => ok(profile),
        rabin2: () => ok(profile),
        rasm2: () => ok(profile),
        rafind2: () => ok(profile),
        rahash2: () => ok(profile),
        rasign2: () => ok(profile),
      },
      processes: {
        lookup: findsNoExecutable,
        runOwned: async (spawn) => {
          throw spawnFailure("ENOENT", spawn.command);
        },
      },
    }),
  );
  const result = await service.inspectWithObjdump({
    operation: "architectures",
  });
  if (result.ok) throw new Error("Expected a launch refusal");
  const projection = projectAnalysisError(result.error);
  expect(projection.message).toContain(
    'selected fixture executable "fixture-command"',
  );
  expect(projection.remediation.action).toBe(
    fixtureCommandRepair.remediationAction,
  );
  expect(service.observedLaunchFailures()).toEqual({
    inspect_with_objdump: {
      reason: projection.message,
      remediation: fixtureCommandRepair.remediationAction,
    },
  });
});

it("builds the default radare2 provider profile", () => {
  const port = createReverseEngineeringCommandPort({}, "linux");
  const profile = port.radare2({ path: "a", command: "iI" });
  expect(profile.ok).toBe(true);
  if (!profile.ok) throw new Error("expected a resolved profile");
  expect(profile.value.executable).toBe("radare2");
  expect(profile.value.arguments).toEqual([
    "-N",
    "-q",
    "-e",
    "scr.color=0",
    "-e",
    "scr.utf8=0",
    "-c",
    "iI",
    resolve("a"),
  ]);
  expect(profile.value.identity).toEqual({
    id: "radare2",
    name: "Radare2",
    version: null,
  });
  expect(profile.value.environmentOverrides).toBeUndefined();
});

it("resolves the radare2 executable from REA_R2_COMMAND", () => {
  const port = createReverseEngineeringCommandPort(
    { REA_R2_COMMAND: "/selected/r2" },
    "linux",
  );
  const selected = port.radare2({ path: "a", command: "ij" });
  expect(selected.ok && selected.value.executable).toBe("/selected/r2");
});

it("keeps the radare2 profile free of environment overrides", () => {
  const port = createReverseEngineeringCommandPort(
    { PATH: "/selected/bin" },
    "linux",
  );
  const profile = port.radare2({ path: "a", command: "ij" });
  expect(profile.ok && profile.value.environmentOverrides).toBeUndefined();
});

it("exposes execute_radare2_command with the same authority as the rizin tool", () => {
  const contract = (name: string) =>
    REVERSE_ENGINEERING_TOOL_CONTRACTS.find(
      (candidate) => candidate.name === name,
    );
  expect(contract("execute_radare2_command")).toBeDefined();
  expect(contract("execute_radare2_command")?.effects).toEqual(
    contract("execute_rizin_command")?.effects,
  );
});

it("builds the radiff2 provider profile for function and byte diffs", () => {
  const port = createReverseEngineeringCommandPort({}, "linux");
  const functions = port.radiff2({
    path_a: "a",
    path_b: "b",
    operation: "functions",
  });
  expect(functions.ok).toBe(true);
  if (!functions.ok) throw new Error("expected a resolved profile");
  expect(functions.value.executable).toBe("radiff2");
  expect(functions.value.arguments).toEqual([
    "-Cj",
    "-A",
    resolve("a"),
    resolve("b"),
  ]);
  expect(functions.value.identity).toEqual({
    id: "radiff2",
    name: "radiff2",
    version: null,
  });
  const bytes = port.radiff2({ path_a: "a", path_b: "b", operation: "bytes" });
  expect(bytes.ok && bytes.value.arguments).toEqual([
    "-A",
    resolve("a"),
    resolve("b"),
  ]);
});

it("derives the radiff2 executable from REA_R2_COMMAND", () => {
  const linux = createReverseEngineeringCommandPort(
    { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
    "linux",
  );
  const selected = linux.radiff2({
    path_a: "a",
    path_b: "b",
    operation: "bytes",
  });
  expect(selected.ok && selected.value.executable).toBe("/opt/r2/bin/radiff2");

  const windows = createReverseEngineeringCommandPort(
    { REA_R2_COMMAND: "C:\\tools\\radare2.exe" },
    "win32",
  );
  const selectedWindows = windows.radiff2({
    path_a: "a",
    path_b: "b",
    operation: "bytes",
  });
  expect(selectedWindows.ok && selectedWindows.value.executable).toBe(
    "C:\\tools\\radiff2.exe",
  );

  const bare = createReverseEngineeringCommandPort(
    { REA_R2_COMMAND: "radare2" },
    "linux",
  );
  const selectedBare = bare.radiff2({
    path_a: "a",
    path_b: "b",
    operation: "bytes",
  });
  expect(selectedBare.ok && selectedBare.value.executable).toBe("radiff2");
});
