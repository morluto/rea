import { spawnFailure } from "../../tests/support/process/spawnFailure.js";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { moduleWasmBytes } from "../../tests/fixtures/wasm/artifact.js";
import { processHasStopped } from "../../tests/support/process/observePosixProcess.js";
import { WasmToolsArtifactProvider } from "./WasmToolsArtifactProvider.js";
import { WasmArtifactService } from "../application/wasm/WasmArtifactService.js";
import {
  DEFAULT_WASM_ARTIFACT_PATHS,
  wasmArtifactSchema,
  WASM_RESOURCE_DEFAULTS,
  WASM_TOOLS_RELEASE_LINE,
  WASM_TOOLS_SOURCE_COMMIT,
  WASM_TOOLS_VERSION,
} from "../domain/wasm/wasmArtifact.js";
import { WASM_TOOLS_COMMAND_ARGUMENTS } from "./WasmToolsInvocation.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { PrivateRuntimeRootUnavailableError } from "../domain/privateRuntimeRootUnavailableError.js";
import { spawnOwnedProviderProcess } from "../process/ProviderProcess.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { primaryAnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import {
  admitWasmToolsVersion,
  wasmToolsReleaseLimitation,
} from "./WasmToolsRelease.js";
import { wasmToolsFailureDialect } from "./WasmToolsFailures.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { wasmToolsInstallSteps } from "../process/wasmToolsCommand.js";

const VERIFIED_BANNER = `wasm-tools ${WASM_TOOLS_VERSION}\n`;
const SUFFIX = process.platform === "win32" ? ".exe" : "";

const fixtureText = (name: string) =>
  readFile(
    new URL(`../../tests/fixtures/wasm/${name}`, import.meta.url),
    "utf8",
  );
const DUMP = await fixtureText("objdump.txt");
const WAT = await fixtureText("decoded.wat");
const SKELETON = await fixtureText("skeleton.wat");
const MODULE_BYTES = moduleWasmBytes();
const INVALID_STDERR =
  "error: magic header not detected: bad magic number (at offset 0x0)\n";

const wasmToolsFailure = (
  cause: unknown,
  ...dialect: Parameters<typeof wasmToolsFailureDialect>
) => classifyProviderFailure(cause, wasmToolsFailureDialect(...dialect));

it("admits later patches of the verified wasm-tools release but no other release line", () => {
  expect(admitWasmToolsVersion("wasm-tools 1.263.0\n").status).toBe(
    "unsupported",
  );
  expect(admitWasmToolsVersion(VERIFIED_BANNER)).toEqual({
    status: "verified",
    version: WASM_TOOLS_VERSION,
  });
  expect(
    admitWasmToolsVersion(
      `wasm-tools ${WASM_TOOLS_VERSION} (9929c14cf 2026-01-01)\n`,
    ).status,
  ).toBe("verified");
  expect(admitWasmToolsVersion("wasm-tools 1.264.1\n")).toEqual({
    status: "compatible",
    version: "1.264.1",
    limitation: wasmToolsReleaseLimitation("1.264.1"),
  });
  expect(admitWasmToolsVersion("wasm-tools 1.265.0\n").status).toBe(
    "unsupported",
  );
  expect(
    admitWasmToolsVersion(`wasm-tools ${WASM_TOOLS_VERSION}-dev\n`).status,
  ).toBe("unsupported");
  expect(admitWasmToolsVersion("1.0.42\n").status).toBe("unsupported");
  expect(admitWasmToolsVersion("").status).toBe("unsupported");
});

const nodeHostEnvironment = (
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv => ({
  ...environment,
  ...(process.env.SystemRoot === undefined
    ? {}
    : { SystemRoot: process.env.SystemRoot }),
});

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : left === right;
}

const fileCloseFailure = vi.hoisted(() => ({
  selectedPath: "",
  attempts: 0,
  failFirst: false,
  toolCloseFailures: new Set<string>(),
  failRead: undefined as (() => Error) | undefined,
  abortSnapshotWrite: undefined as AbortController | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      const [, , options] = args;
      const abort = fileCloseFailure.abortSnapshotWrite;
      if (
        abort !== undefined &&
        typeof options === "object" &&
        options?.flag === "wx"
      ) {
        fileCloseFailure.abortSnapshotWrite = undefined;
        abort.abort({ source: "caller cancelled the snapshot write" });
      }
      return fs.writeFile(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const toolPath = [...fileCloseFailure.toolCloseFailures].find((path) =>
        samePath(String(args[0]), path),
      );
      if (toolPath !== undefined) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          if (fileCloseFailure.toolCloseFailures.delete(toolPath))
            throw new Error("injected wasm-tools executable close failure");
          return close();
        };
        return handle;
      }
      if (!samePath(String(args[0]), fileCloseFailure.selectedPath))
        return handle;
      const close = handle.close.bind(handle);
      const failure = fileCloseFailure.failRead;
      if (failure !== undefined) {
        fileCloseFailure.failRead = undefined;
        vi.spyOn(handle, "stat").mockImplementationOnce(() => {
          throw failure();
        });
      }
      handle.close = async () => {
        fileCloseFailure.attempts += 1;
        if (fileCloseFailure.failFirst) {
          fileCloseFailure.failFirst = false;
          throw new Error("injected WASM input close failure");
        }
        return close();
      };
      return handle;
    },
  };
});

type WasmToolsCommand =
  | "version"
  | "validate"
  | "validate-custom"
  | "objdump"
  | "print"
  | "skeleton";
const commandOf = (args: readonly string[]): WasmToolsCommand => {
  if (args[0] === "--version") return "version";
  if (args[0] === "validate")
    return args.includes("--validate-custom") ? "validate-custom" : "validate";
  if (args[0] === "objdump") return "objdump";
  if (args[0] === "print")
    return args.includes("--skeleton") ? "skeleton" : "print";
  throw new Error(`Unexpected wasm-tools arguments: ${args.join(" ")}`);
};

type LaunchInput = Parameters<typeof spawnOwnedProviderProcess>[0];
type Reply = {
  readonly stdout?: string | Buffer;
  readonly stderr?: string | Buffer;
  readonly exitCode?: number;
};
const reply = (input: LaunchInput, { stdout, stderr, exitCode }: Reply) => {
  const bytes = (value: string | Buffer | undefined) =>
    JSON.stringify([...Buffer.from(value ?? "")]);
  return spawnOwnedProviderProcess({
    ...input,
    hostEnvironment: nodeHostEnvironment(input.hostEnvironment),
    command: process.execPath,
    arguments: [
      "-e",
      `process.stdout.write(Buffer.from(${bytes(stdout)})); process.stderr.write(Buffer.from(${bytes(stderr)})); process.exitCode = ${String(exitCode ?? 0)};`,
    ],
  });
};
const hang = (input: LaunchInput) =>
  spawnOwnedProviderProcess({
    ...input,
    hostEnvironment: nodeHostEnvironment(input.hostEnvironment),
    command: process.execPath,
    arguments: ["-e", "setInterval(() => undefined, 1_000)"],
  });

type Outputs = {
  readonly dump: string;
  readonly wat: string;
  readonly skeleton: string;
};
const MODULE_OUTPUTS: Outputs = { dump: DUMP, wat: WAT, skeleton: SKELETON };
const successfulReply = (
  command: WasmToolsCommand,
  outputs: Outputs = MODULE_OUTPUTS,
): Reply =>
  command === "version"
    ? { stdout: VERIFIED_BANNER }
    : command === "objdump"
      ? { stdout: outputs.dump }
      : command === "print"
        ? { stdout: outputs.wat }
        : command === "skeleton"
          ? { stdout: outputs.skeleton }
          : {};

const createWasmToolsFixture = async (bytes: Buffer = MODULE_BYTES) => {
  const selectedRoot = await realpath(
    await createTestTempDirectory("rea-wasm-tools-seam-"),
  );
  const path = join(selectedRoot, "selected.wasm");
  await writeFile(path, bytes);
  const tool = join(selectedRoot, `wasm-tools${SUFFIX}`);
  await writeFile(tool, "source-owned executable seam", { mode: 0o700 });
  return {
    selectedRoot,
    path,
    bytes,
    tool,
    environment: { REA_WASM_TOOLS_PATH: tool },
    ...MODULE_OUTPUTS,
  };
};

const sha256 = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

const outcomeModes = [
  "success",
  "invalid-close",
  "invalid-close-failure",
  "snapshot-close-failure",
  "snapshot-read-failure-late-abort",
  "malformed",
  "malformed-close",
  "malformed-close-failure",
  "cancelled",
  "cancelled-close",
  "cancelled-close-failure",
  "cleanup",
  "changed-snapshot",
  "malformed-wat",
  "wat-warning",
] as const;
type OutcomeMode = (typeof outcomeModes)[number];

const failureTags: Readonly<Record<Exclude<OutcomeMode, "success">, string>> = {
  "invalid-close": "AnalysisInputError",
  "invalid-close-failure": "ProviderAdapterError",
  "snapshot-close-failure": "AnalysisOutputError",
  "snapshot-read-failure-late-abort": "AnalysisOutputError",
  cancelled: "AnalysisCancelledError",
  "cancelled-close": "AnalysisCancelledError",
  "cancelled-close-failure": "ProviderAdapterError",
  "changed-snapshot": "AnalysisArtifactChangedError",
  cleanup: "ProviderAdapterError",
  malformed: "AnalysisOutputError",
  "malformed-close": "AnalysisOutputError",
  "malformed-close-failure": "ProviderAdapterError",
  "malformed-wat": "AnalysisOutputError",
  "wat-warning": "AnalysisOutputError",
};

const assertCleanupRecovery = async (options: {
  readonly provider: WasmToolsArtifactProvider;
  readonly result: Awaited<ReturnType<WasmToolsArtifactProvider["inspect"]>>;
  readonly path: string;
  readonly runtimePath: string;
  readonly cleanupAttempts: () => number;
  readonly runtimeCreations: () => number;
}): Promise<void> => {
  expect(options.result).toMatchObject({
    error: {
      cleanupIncomplete: true,
      cleanupResources: [options.runtimePath],
      partialObservation: { normalized_result: { validation: "valid" } },
    },
  });
  await expect(access(options.runtimePath)).resolves.toBeUndefined();
  const blocked = await options.provider.inspect({
    path: options.path,
    glue_paths: [],
    candidate_paths: [],
  });
  expect(blocked).toMatchObject({
    ok: false,
    error: {
      cleanupIncomplete: true,
      cleanupResources: [options.runtimePath],
    },
  });
  expect(options.cleanupAttempts()).toBe(2);
  expect(options.runtimeCreations()).toBe(1);
  await options.provider.close();
  expect(options.cleanupAttempts()).toBe(3);
  await expect(access(options.runtimePath)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(options.result).toMatchObject({
    error: { cleanupIncomplete: false, cleanupResources: [] },
  });
  expect(blocked).toMatchObject({
    error: { cleanupIncomplete: false, cleanupResources: [] },
  });
};

const assertCancellationDuringRootRelease = async (options: {
  readonly mode: "cancelled-close" | "cancelled-close-failure";
  readonly result: Awaited<ReturnType<WasmToolsArtifactProvider["inspect"]>>;
  readonly provider: WasmToolsArtifactProvider;
  readonly runtimePath: string;
  readonly cleanupAttempts: () => number;
  readonly cancellationReason: unknown;
}): Promise<void> => {
  if (options.mode === "cancelled-close") {
    expect(options.result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        partialObservation: { normalized_result: { validation: "valid" } },
        cleanupIncomplete: false,
      },
    });
    if (!options.result.ok)
      expect(options.result.error.cause).toBe(options.cancellationReason);
    return;
  }
  expect(options.result).toMatchObject({
    ok: false,
    error: {
      _tag: "ProviderAdapterError",
      cleanupIncomplete: true,
      cleanupResources: [options.runtimePath],
      partialObservation: { normalized_result: { validation: "valid" } },
      diagnostics: { primary_error: { code: "cancelled" } },
    },
  });
  expect(options.cleanupAttempts()).toBe(1);
  if (!options.result.ok)
    expect(options.result.error.cleanupPrimary?.cause).toBe(
      options.cancellationReason,
    );
  await expect(access(options.runtimePath)).resolves.toBeUndefined();
  await options.provider.close();
  expect(options.cleanupAttempts()).toBe(2);
  expect(options.result).toMatchObject({
    error: { cleanupIncomplete: false, cleanupResources: [] },
  });
};

it("runs every command through the one admitted executable with logging off", async () => {
  const fixture = await createWasmToolsFixture();
  const launches: {
    command: string;
    arguments: readonly string[];
    cwd: string | undefined;
    rustLog: string | undefined;
  }[] = [];
  const provider = new WasmToolsArtifactProvider(
    { ...fixture.environment, RUST_LOG: "trace" },
    (input) => {
      launches.push({
        command: input.command,
        arguments: [...input.arguments],
        cwd: input.cwd,
        rustLog: input.hostEnvironment?.RUST_LOG,
      });
      return reply(input, successfulReply(commandOf(input.arguments)));
    },
  );
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: fixture.path,
    glue_paths: [],
    candidate_paths: [],
  });
  if (!result.ok) throw result.error;
  expect(launches.map((launch) => launch.arguments)).toEqual([
    ["--version"],
    ...WASM_TOOLS_COMMAND_ARGUMENTS,
  ]);
  for (const launch of launches) {
    expect(launch.command).toBe(fixture.tool);
    expect(launch.rustLog).toBe("off");
  }
  const analysisDirectories = new Set(
    launches.slice(1).map((launch) => launch.cwd),
  );
  expect(analysisDirectories.size).toBe(1);
  const report = wasmArtifactSchema.parse(result.value.result);
  expect(report.tool_profile).toMatchObject({
    release: WASM_TOOLS_VERSION,
    source_commit: WASM_TOOLS_SOURCE_COMMIT,
  });
  expect(report.tool_profile.commands).toEqual(
    WASM_TOOLS_COMMAND_ARGUMENTS.map((args) => ({
      tool: "wasm-tools",
      path: fixture.tool,
      sha256: sha256("source-owned executable seam"),
      version_banner: VERIFIED_BANNER,
      arguments: [...args],
    })),
  );
  expect(report).toMatchObject({
    artifact: {
      path: fixture.path,
      sha256: sha256(MODULE_BYTES),
      bytes: MODULE_BYTES.length,
    },
    validation: "valid",
    debug_name_metadata: "complete",
    custom_section_warnings: [],
    headers: DUMP,
    details: SKELETON,
    wat: { text: WAT, sha256: sha256(WAT) },
  });
  expect(result.value.provider).toMatchObject({
    id: "wasm-tools-artifact",
    version: `wasm-tools@${WASM_TOOLS_VERSION}`,
  });
});

it.skipIf(process.platform === "win32")(
  "ignores the retired WABT directory and discovers wasm-tools on PATH",
  async () => {
    const root = await realpath(
      await createTestTempDirectory("rea-wasm-tools-discovery-"),
    );
    const wabtDirectory = join(root, "wabt-bin");
    const pathDirectory = join(root, "path-bin");
    for (const directory of [wabtDirectory, pathDirectory]) {
      await mkdir(directory);
      await writeFile(join(directory, "wasm-tools"), "executable seam", {
        mode: 0o700,
      });
    }
    const modulePath = join(root, "selected.wasm");
    await writeFile(modulePath, MODULE_BYTES);
    const commands = new Set<string>();
    const provider = new WasmToolsArtifactProvider(
      { REA_WABT_BIN_DIRECTORY: wabtDirectory, PATH: pathDirectory },
      (input) => {
        commands.add(input.command);
        return reply(input, successfulReply(commandOf(input.arguments)));
      },
    );
    onTestFinished(() => provider.close());
    const result = await provider.inspect({
      path: modulePath,
      glue_paths: [],
      candidate_paths: [],
    });
    if (!result.ok) throw result.error;
    expect([...commands]).toEqual([join(pathDirectory, "wasm-tools")]);
  },
);

it.each([
  {
    selection: "relative",
    environment: { REA_WASM_TOOLS_PATH: "bin/wasm-tools" },
    selectCommand: undefined,
    code: "path_not_absolute",
    userMessage:
      "REA_WASM_TOOLS_PATH must be an absolute path to the wasm-tools executable.",
    diagnostics: {
      code: "path_not_absolute",
      setting: "REA_WASM_TOOLS_PATH",
      configured: "bin/wasm-tools",
    },
  },
  {
    selection: "absent",
    environment: {},
    selectCommand: () => ({
      status: "missing" as const,
      checked: ["/no/bin/wasm-tools", "/opt/homebrew/bin/wasm-tools"],
    }),
    code: "executable_not_found",
    userMessage: `wasm-tools was not found. ${wasmToolsInstallSteps()}`,
    diagnostics: {
      code: "executable_not_found",
      setting: "REA_WASM_TOOLS_PATH",
      checked: "/no/bin/wasm-tools\n/opt/homebrew/bin/wasm-tools",
    },
  },
])(
  "refuses $selection wasm-tools selection before workspace creation",
  async ({ environment, selectCommand, code, userMessage, diagnostics }) => {
    const createRuntime = vi.fn(() => {
      throw new Error("Unavailable tools must not create a workspace");
    });
    const provider = new WasmToolsArtifactProvider(
      environment,
      undefined,
      createRuntime,
      selectCommand,
    );
    onTestFinished(() => provider.close());
    const result = await provider.inspect({
      path: "/module.wasm",
      glue_paths: [],
      candidate_paths: [],
    });
    if (result.ok) throw new Error("Expected wasm-tools selection refusal");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      reason: code,
      userMessage,
    });
    expect(result.error.diagnostics).toEqual(diagnostics);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      remediation: {
        action: expect.stringContaining(wasmToolsInstallSteps()),
      },
    });
    expect(createRuntime).not.toHaveBeenCalled();
  },
);

it("refuses a configured wasm-tools path that does not exist before workspace creation", async () => {
  const root = await realpath(
    await createTestTempDirectory("rea-wasm-tools-missing-"),
  );
  const configured = join(root, `wasm-tools${SUFFIX}`);
  const createRuntime = vi.fn(() => {
    throw new Error("Unavailable tools must not create a workspace");
  });
  const launcher = vi.fn();
  const provider = new WasmToolsArtifactProvider(
    { REA_WASM_TOOLS_PATH: configured },
    launcher,
    createRuntime,
  );
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: "/module.wasm",
    glue_paths: [],
    candidate_paths: [],
  });
  if (result.ok) throw new Error("Expected a missing executable refusal");
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "capability_unavailable",
    remediation: {
      action: expect.stringContaining(wasmToolsInstallSteps()),
    },
  });
  expect(createRuntime).not.toHaveBeenCalled();
  expect(launcher).not.toHaveBeenCalled();
});

it.each([
  { label: "an earlier release", stdout: "wasm-tools 1.263.0\n", stderr: "" },
  { label: "a later minor", stdout: "wasm-tools 1.265.0\n", stderr: "" },
  { label: "a WABT banner", stdout: "1.0.42\n", stderr: "" },
  { label: "an empty banner", stdout: "", stderr: "" },
  {
    label: "a banner with stderr",
    stdout: VERIFIED_BANNER,
    stderr: "launcher warning\n",
  },
  {
    label: "a failed probe",
    stdout: "",
    stderr: "version launcher failed\n",
    exitCode: 2,
  },
])(
  "retains the exact rejected version probe for $label and its configuration recovery",
  async ({ stdout, stderr, exitCode = 0 }) => {
    const fixture = await createWasmToolsFixture();
    const launched: string[][] = [];
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) => {
        launched.push([...input.arguments]);
        return reply(input, { stdout, stderr, exitCode });
      },
    );
    try {
      const result = await provider.inspect({
        path: "/must-not-read-before-configuration.wasm",
        glue_paths: [],
        candidate_paths: [],
      });
      if (result.ok) throw new Error("Expected wasm-tools version rejection");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "capability_unavailable",
        retryable: false,
        remediation: {
          action: expect.stringContaining(wasmToolsInstallSteps()),
        },
        details: {
          diagnostics: {
            configuration_key: "REA_WASM_TOOLS_PATH",
            selected_by: "setting",
            executable_path: fixture.tool,
            tool: "wasm-tools",
            expected_version: WASM_TOOLS_VERSION,
            accepted_releases: WASM_TOOLS_RELEASE_LINE,
          },
          captured_output: { stdout, stderr, truncated: false },
        },
      });
      expect(launched).toEqual([["--version"]]);
    } finally {
      await provider.close();
    }
  },
);

it("preserves a pre-aborted caller reason without acquiring WASM facts", async () => {
  const reason = { source: "caller cancelled before provider admission" };
  const controller = new AbortController();
  controller.abort(reason);
  const createRuntime = vi.fn(() => {
    throw new Error("Pre-aborted inspection must not create a workspace");
  });
  const provider = new WasmToolsArtifactProvider({}, undefined, createRuntime);
  try {
    const result = await provider.inspect(
      { path: "/not-read.wasm", glue_paths: [], candidate_paths: [] },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(result.error.partialObservation).toBeUndefined();
    expect(createRuntime).not.toHaveBeenCalled();
  } finally {
    await provider.close();
  }
});

it("reports a snapshot write the caller cancelled as that caller's cancellation", async () => {
  const fixture = await createWasmToolsFixture();
  const commands: string[][] = [];
  const provider = new WasmToolsArtifactProvider(
    fixture.environment,
    (input) => {
      commands.push([...input.arguments]);
      return reply(input, { stdout: VERIFIED_BANNER });
    },
  );
  const controller = new AbortController();
  fileCloseFailure.abortSnapshotWrite = controller;
  try {
    const result = await provider.inspect(
      { path: fixture.path, glue_paths: [], candidate_paths: [] },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(controller.signal.aborted).toBe(true);
    expect(result.error.cause).toBe(controller.signal.reason);
    expect(commands).toEqual([["--version"]]);
  } finally {
    fileCloseFailure.abortSnapshotWrite = undefined;
    await provider.close();
  }
});

it("admits a compatible wasm-tools release and records the observed banner", async () => {
  const fixture = await createWasmToolsFixture();
  const provider = new WasmToolsArtifactProvider(
    fixture.environment,
    (input) => {
      const command = commandOf(input.arguments);
      return reply(
        input,
        command === "version"
          ? { stdout: "wasm-tools 1.264.1\n" }
          : successfulReply(command),
      );
    },
  );
  try {
    const result = await provider.inspect({
      path: fixture.path,
      glue_paths: [],
      candidate_paths: [],
    });
    if (!result.ok) throw result.error;
    const report = wasmArtifactSchema.parse(result.value.result);
    expect(report.tool_profile.release).toBe("1.264.1");
    expect(report.tool_profile.source_commit).toBeNull();
    expect(
      report.tool_profile.commands.map((command) => command.version_banner),
    ).toEqual(WASM_TOOLS_COMMAND_ARGUMENTS.map(() => "wasm-tools 1.264.1\n"));
    expect(report.limitations).toContainEqual(
      wasmToolsReleaseLimitation("1.264.1"),
    );
    expect(result.value.provider.version).toBe("wasm-tools@1.264.1");
  } finally {
    await provider.close();
  }
});

it("keeps the compatible-release warning when validation rejects the input", async () => {
  const fixture = await createWasmToolsFixture(Buffer.alloc(76, 1));
  const provider = new WasmToolsArtifactProvider(
    fixture.environment,
    (input) => {
      const command = commandOf(input.arguments);
      return reply(
        input,
        command === "version"
          ? { stdout: "wasm-tools 1.264.1\n" }
          : { stderr: INVALID_STDERR, exitCode: 1 },
      );
    },
  );
  try {
    const result = await provider.inspect({
      path: fixture.path,
      glue_paths: [],
      candidate_paths: [],
    });
    if (result.ok) throw new Error("Expected validation rejection");
    expect(result.error.partialObservation).toMatchObject({
      normalized_result: { validation: "rejected-by-selected-profile" },
      limitations: expect.arrayContaining([
        wasmToolsReleaseLimitation("1.264.1"),
      ]),
    });
  } finally {
    await provider.close();
  }
});

it("reports a core-module validation rejection with the selected feature profile", async () => {
  const component = Buffer.from("0061736d0d000100", "hex");
  const fixture = await createWasmToolsFixture(component);
  const stderr =
    "error: unknown binary version and encoding combination: 0xd and 0x1, note: encoded as a component but the WebAssembly component model feature is not enabled (at offset 0x4)\n";
  const launched: WasmToolsCommand[] = [];
  const provider = new WasmToolsArtifactProvider(
    fixture.environment,
    (input) => {
      const command = commandOf(input.arguments);
      launched.push(command);
      return reply(
        input,
        command === "version"
          ? { stdout: VERIFIED_BANNER }
          : { stderr, exitCode: 1 },
      );
    },
  );
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: fixture.path,
    glue_paths: [],
    candidate_paths: [],
  });
  if (result.ok) throw new Error("Expected validation rejection");
  expect(launched).toEqual(["version", "validate"]);
  expect(result.error).toMatchObject({
    _tag: "AnalysisInputError",
    issues: [
      {
        path: ["path"],
        reason: "invalid_format",
        message: expect.stringContaining("--features all,-component-model"),
      },
    ],
    capturedOutput: { stderr, exit_code: 1 },
    partialObservation: {
      normalized_result: {
        validation: "rejected-by-selected-profile",
        exit_code: 1,
        stderr,
        artifact: { sha256: sha256(component), bytes: component.length },
      },
      limitations: expect.arrayContaining([
        expect.stringContaining(
          "component is outside this core-module profile",
        ),
      ]),
    },
  });
  expect(projectAnalysisError(result.error).code).toBe("invalid_request");
});

it.each([
  { label: "WebAssembly text", bytes: Buffer.from("(module)") },
  {
    label: "exporting WebAssembly text",
    bytes: Buffer.from('(module (func (export "f")))'),
  },
  { label: "an empty file", bytes: Buffer.alloc(0) },
  {
    label: "a three-byte prefix",
    bytes: Buffer.from("0061736d", "hex").subarray(0, 3),
  },
])(
  "rejects $label as not a binary module without running wasm-tools on it",
  async ({ bytes }) => {
    const fixture = await createWasmToolsFixture(bytes);
    const launched: WasmToolsCommand[] = [];
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) => {
        const command = commandOf(input.arguments);
        launched.push(command);
        return reply(input, successfulReply(command));
      },
    );
    onTestFinished(() => provider.close());
    const result = await provider.inspect({
      path: fixture.path,
      glue_paths: [],
      candidate_paths: [],
    });
    if (result.ok) throw new Error("Expected a binary-format rejection");
    expect(launched).toEqual(["version"]);
    expect(result.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["path"],
          reason: "invalid_format",
          message: expect.stringContaining("not a binary WebAssembly module"),
        },
      ],
      partialObservation: {
        normalized_result: {
          validation: "rejected-by-selected-profile",
          binary_magic: "absent",
          artifact: { sha256: sha256(bytes), bytes: bytes.length },
        },
      },
    });
    expect(projectAnalysisError(result.error).code).toBe("invalid_request");
  },
);

it("retries a retained input descriptor before admitting the next wasm-tools operation", async () => {
  const fixture = await createWasmToolsFixture();
  const path = fixture.path;
  const provider = new WasmToolsArtifactProvider(fixture.environment, (input) =>
    reply(input, successfulReply(commandOf(input.arguments))),
  );
  fileCloseFailure.selectedPath = path;
  fileCloseFailure.attempts = 0;
  fileCloseFailure.failFirst = true;
  try {
    const first = await provider.inspect({
      path,
      candidate_paths: [],
      glue_paths: [],
    });
    expect(first).toMatchObject({
      ok: false,
      error: {
        cleanupIncomplete: true,
        cleanupResources: [path],
        cause: { message: "injected WASM input close failure" },
        partialObservation: {
          normalized_result: {
            artifact: {
              path,
              sha256: sha256(MODULE_BYTES),
              bytes: MODULE_BYTES.length,
            },
            candidates: [{ path }],
            glue: [],
            validation: "unknown",
            tool_profile: { release: WASM_TOOLS_VERSION },
          },
        },
      },
    });
    expect(fileCloseFailure.attempts).toBe(1);

    const retried = await provider.inspect({
      path,
      candidate_paths: [],
      glue_paths: [],
    });
    expect(retried.ok).toBe(true);
    expect(fileCloseFailure.attempts).toBeGreaterThan(1);
    expect(first).toMatchObject({
      error: { cleanupIncomplete: false, cleanupResources: [] },
    });

    fileCloseFailure.failFirst = true;
    const closeRetry = await provider.inspect({
      path,
      candidate_paths: [],
      glue_paths: [],
    });
    expect(closeRetry).toMatchObject({
      ok: false,
      error: { cleanupIncomplete: true, cleanupResources: [path] },
    });
    const beforeClose = fileCloseFailure.attempts;
    await provider.close();
    expect(fileCloseFailure.attempts).toBeGreaterThan(beforeClose);
    expect(closeRetry).toMatchObject({
      error: { cleanupIncomplete: false, cleanupResources: [] },
    });
  } finally {
    fileCloseFailure.selectedPath = "";
    fileCloseFailure.failFirst = false;
    await provider.close();
  }
});

it("tracks the executable identity descriptor until release when it cannot close", async () => {
  const fixture = await createWasmToolsFixture();
  fileCloseFailure.toolCloseFailures.add(fixture.tool);
  const launcher = vi.fn((input: LaunchInput) =>
    reply(input, successfulReply(commandOf(input.arguments))),
  );
  const provider = new WasmToolsArtifactProvider(fixture.environment, launcher);
  try {
    const result = await provider.inspect({
      path: fixture.path,
      candidate_paths: [],
      glue_paths: [],
    });
    if (result.ok) throw new Error("Expected the retained descriptor failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual([fixture.tool]);
    expect(launcher).not.toHaveBeenCalled();

    await provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupResources).toEqual([]);
  } finally {
    fileCloseFailure.toolCloseFailures.clear();
    await provider.close();
  }
});

it.each([false, true])(
  "reports an unavailable private runtime root with retryable=%s without a misleading wasm-tools remediation",
  async (retryable) => {
    const fixture = await createWasmToolsFixture();
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      undefined,
      () => {
        throw new PrivateRuntimeRootUnavailableError(
          "REA Windows native controls are unavailable: probe failure",
          { retryable },
        );
      },
    );
    const result = await provider.inspect({
      path: "/module.wasm",
      glue_paths: [],
      candidate_paths: [],
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        retryable,
        userMessage: undefined,
        message: expect.stringContaining(
          "REA Windows native controls are unavailable",
        ),
      },
    });
    if (result.ok)
      throw new Error("Unavailable runtime must refuse inspection");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "capability_unavailable",
      retryable,
      category: retryable ? "unavailable" : "unsupported_provider",
    });
  },
);

const NAME_SECTION_MODULES = {
  module: { bytes: MODULE_BYTES, ...MODULE_OUTPUTS },
  truncatedName: {
    bytes: Buffer.from(
      "0061736d01000000010401600000030201000a040102000b000c046e616d6501050100036162",
      "hex",
    ),
    dump:
      "  types                                  |        0xa -        0xe |         4 bytes | 1 count\n" +
      "  functions                              |       0x10 -       0x12 |         2 bytes | 1 count\n" +
      "  code                                   |       0x14 -       0x18 |         4 bytes | 1 count\n" +
      '  custom "name"                          |       0x1f -       0x26 |         7 bytes | 1 count\n',
    wat: "(module\n  (type (;0;) (func))\n  (func (;0;) (type 0))\n)\n",
    skeleton:
      "(module\n  (type (;0;) (func))\n  (func (;0;) (type 0) ...)\n)\n",
  },
  nameEndsEarly: {
    bytes: Buffer.from(
      "0061736d010000000010046e616d6500060568656c6c6f010101",
      "hex",
    ),
    dump: '  custom "name"                          |        0xf -       0x1a |        11 bytes | 1 count\n',
    wat: "(module $hello)\n",
    skeleton: "(module $hello)\n",
  },
  repeatedName: {
    bytes: Buffer.from(
      "0061736d010000000008046e616d6500010000b501046e616d6500ad01ab01756e69636f64652dc3a9203e0a0a53656374696f6e733a0a0a612d6c6f6e672d7061636b6167652d706174682f612d6c6f6e672d7061636b6167652d706174682f612d6c6f6e672d7061636b6167652d706174682f612d6c6f6e672d7061636b6167652d706174682f612d6c6f6e672d7061636b6167652d706174682f612d6c6f6e672d7061636b6167652d706174682f612d6c6f6e672d7061636b6167652d706174682f696e736964650016046e616d65000f0e76697369626c650068696464656e",
      "hex",
    ),
    dump:
      '  custom "name"                          |        0xf -       0x12 |         3 bytes | 1 count\n' +
      '  custom "name"                          |       0x1a -       0xca |       176 bytes | 1 count\n' +
      '  custom "name"                          |       0xd1 -       0xe2 |        17 bytes | 1 count\n',
    wat: '(module $"visible\\u{0}hidden")\n',
    skeleton: '(module $"visible\\u{0}hidden")\n',
  },
  truncatedProducers: {
    bytes: Buffer.from("0061736d01000000000c0970726f6475636572730501", "hex"),
    dump: '  custom "producers"                     |       0x14 -       0x16 |         2 bytes | 1 count\n',
    wat:
      "(module\n" +
      "  ;; failed to parse custom section `producers`: unexpected end-of-file (at offset 0x16)\n" +
      '  (@custom "producers" (before first) "\\05\\01")\n' +
      ")\n",
    skeleton:
      "(module\n" +
      "  ;; failed to parse custom section `producers`: unexpected end-of-file (at offset 0x16)\n" +
      '  (@custom "producers" (before first) ...)\n' +
      ")\n",
  },
} as const;

const NAME_LIMITATION =
  "could not fully interpret the optional WebAssembly name";
const UNKNOWN_LIMITATION = "stopped custom-section validation outside the name";
const WARNING_LIMITATION =
  "reported optional custom-section interpretation warnings";

it.each([
  {
    label: "well-formed",
    module: "module",
    custom: {},
    metadata: "complete",
    warnings: [],
  },
  {
    label: "cut short inside the name section",
    module: "truncatedName",
    custom: {
      stderr: "error: unexpected end-of-file (at offset 0x24)\n",
      exitCode: 1,
    },
    metadata: "uninterpretable",
    warnings: ["error: unexpected end-of-file (at offset 0x24)\n"],
  },
  {
    label: "cut short at the name section's last byte",
    module: "nameEndsEarly",
    custom: {
      stderr: "error: unexpected end-of-file (at offset 0x1a)\n",
      exitCode: 1,
    },
    metadata: "uninterpretable",
    warnings: ["error: unexpected end-of-file (at offset 0x1a)\n"],
  },
  {
    label: "repeated",
    module: "repeatedName",
    custom: {
      stderr: "error: duplicate name section (at offset 0x1a)\n",
      exitCode: 1,
    },
    metadata: "uninterpretable",
    warnings: ["error: duplicate name section (at offset 0x1a)\n"],
  },
  {
    label: "followed by a custom-section failure elsewhere",
    module: "module",
    custom: {
      stderr: "error: invalid branch hint (at offset 0x46)\n",
      exitCode: 1,
    },
    metadata: "unknown",
    warnings: ["error: invalid branch hint (at offset 0x46)\n"],
  },
  {
    label: "followed by a custom-section failure without an offset",
    module: "module",
    custom: { stderr: "error: custom section failure\n", exitCode: 1 },
    metadata: "unknown",
    warnings: ["error: custom section failure\n"],
  },
  {
    label: "absent beside a producers section print cannot interpret",
    module: "truncatedProducers",
    custom: {},
    metadata: "not-present",
    warnings: [
      "failed to parse custom section `producers`: unexpected end-of-file (at offset 0x16)",
    ],
  },
] as const)(
  "keeps core WASM usable when optional name metadata is $label",
  async ({ module, custom, metadata, warnings }) => {
    const { bytes, ...outputs } = NAME_SECTION_MODULES[module];
    const fixture = await createWasmToolsFixture(bytes);
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) => {
        const command = commandOf(input.arguments);
        return reply(
          input,
          command === "validate-custom"
            ? custom
            : successfulReply(command, outputs),
        );
      },
    );
    try {
      const result = await provider.inspect({
        path: fixture.path,
        glue_paths: [],
        candidate_paths: [],
      });
      if (!result.ok) throw result.error;
      const report = wasmArtifactSchema.parse(result.value.result);
      expect(report).toMatchObject({
        validation: "valid",
        debug_name_metadata: metadata,
        custom_section_warnings: warnings.map((text) => ({
          tool: "wasm-tools",
          text,
        })),
        headers: outputs.dump,
        details: outputs.skeleton,
        wat: { text: outputs.wat },
      });
      expect(report.artifact.sha256).toBe(sha256(bytes));
      expect(Buffer.compare(await readFile(fixture.path), bytes)).toBe(0);
      const limitationText = report.limitations.join("\n");
      expect(limitationText.includes(NAME_LIMITATION)).toBe(
        metadata === "uninterpretable",
      );
      expect(limitationText.includes(UNKNOWN_LIMITATION)).toBe(
        metadata === "unknown",
      );
      expect(limitationText.includes(WARNING_LIMITATION)).toBe(
        warnings.length > 0,
      );
    } finally {
      await provider.close();
    }
  },
);

it("reports the byte ranges of every name section objdump lists", async () => {
  const { bytes, ...outputs } = NAME_SECTION_MODULES.repeatedName;
  const fixture = await createWasmToolsFixture(bytes);
  const provider = new WasmToolsArtifactProvider(fixture.environment, (input) =>
    reply(input, successfulReply(commandOf(input.arguments), outputs)),
  );
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: fixture.path,
    glue_paths: [],
    candidate_paths: [],
  });
  if (!result.ok) throw result.error;
  expect(wasmArtifactSchema.parse(result.value.result).sections).toEqual([
    { kind: "Custom", start: 0xa, end: 0x12, bytes: 8, description: '"name"' },
    {
      kind: "Custom",
      start: 0x15,
      end: 0xca,
      bytes: 181,
      description: '"name"',
    },
    {
      kind: "Custom",
      start: 0xcc,
      end: 0xe2,
      bytes: 22,
      description: '"name"',
    },
  ]);
});

it.each([
  {
    label: "validation that succeeds with stderr",
    command: "validate",
    output: { stderr: "warning: unexpected\n" },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "validation that succeeds with stdout",
    command: "validate",
    output: { stdout: "ok\n" },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "custom-section validation that succeeds with stderr",
    command: "validate-custom",
    output: { stderr: "warning: unexpected\n" },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "custom-section validation that fails without an error line",
    command: "validate-custom",
    output: {
      stderr: "thread 'main' panicked at src/main.rs:1:1\n",
      exitCode: 101,
    },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "custom-section validation that writes stdout",
    command: "validate-custom",
    output: {
      stdout: "partial\n",
      stderr: "error: bad (at offset 0x46)\n",
      exitCode: 1,
    },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "objdump with stderr",
    command: "objdump",
    output: { stdout: DUMP, stderr: "warning: unexpected\n" },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "a skeleton with stderr",
    command: "skeleton",
    output: { stdout: SKELETON, stderr: "warning: unexpected\n" },
    reason: "Unexpected wasm-tools diagnostic output.",
  },
  {
    label: "a printed component",
    command: "print",
    output: { stdout: "(component)\n" },
    reason: "Unexpected wasm-tools decoding output.",
  },
  {
    label: "a skeleton component",
    command: "skeleton",
    output: { stdout: "(component)\n" },
    reason: "Unexpected wasm-tools decoding output.",
  },
] as const)(
  "rejects $label after validation instead of reporting partial facts",
  async ({ command: failing, output }) => {
    const fixture = await createWasmToolsFixture();
    const launched: WasmToolsCommand[] = [];
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) => {
        const command = commandOf(input.arguments);
        launched.push(command);
        return reply(
          input,
          command === failing ? output : successfulReply(command),
        );
      },
    );
    onTestFinished(() => provider.close());
    const result = await provider.inspect({
      path: fixture.path,
      glue_paths: [],
      candidate_paths: [],
    });
    if (result.ok) throw new Error("Expected unexpected output to fail");
    expect(result.error).toMatchObject({
      _tag: "AnalysisOutputError",
      capturedOutput: {
        stdout: output.stdout ?? "",
        stderr: "stderr" in output ? output.stderr : "",
        exit_code: "exitCode" in output ? output.exitCode : 0,
      },
      partialObservation: {
        normalized_result: {
          validation: failing === "validate" ? "unknown" : "valid",
          artifact: { sha256: sha256(MODULE_BYTES) },
        },
      },
    });
    expect(projectAnalysisError(result.error).code).toBe("unreadable_output");
    expect(launched.at(-1)).toBe(failing === "print" ? "skeleton" : failing);
  },
);

it.each([
  { stream: "stdout", command: "print", exitCode: 0 },
  { stream: "stderr", command: "validate-custom", exitCode: 1 },
] as const)(
  "rejects malformed UTF-8 in wasm-tools $stream while retaining literal replacement characters",
  async ({ stream, command: malformedCommand, exitCode }) => {
    const fixture = await createWasmToolsFixture();
    const literal = {
      stdout:
        '(module (import "env" "literal�" (func)) (@custom "test" "payload"))\n',
      stderr: "error: literal� (at offset 0x46)\n",
    }[stream];
    const encoded = Buffer.from(literal);
    const replacement = encoded.indexOf(Buffer.from("�"));
    const malformedBytes = Buffer.concat([
      encoded.subarray(0, replacement),
      Buffer.from([0xff]),
      encoded.subarray(replacement + 3),
    ]);
    let malformed = true;
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) => {
        const command = commandOf(input.arguments);
        if (command !== malformedCommand)
          return reply(input, successfulReply(command));
        return reply(input, {
          [stream]: malformed ? malformedBytes : literal,
          exitCode,
        });
      },
    );
    try {
      const input = { path: fixture.path, glue_paths: [], candidate_paths: [] };
      const rejected = await provider.inspect(input);
      expect(rejected).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisOutputError",
          diagnostics: {
            tool: "wasm-tools",
            arguments: [
              ...WASM_TOOLS_COMMAND_ARGUMENTS[
                malformedCommand === "print" ? 3 : 1
              ],
            ],
            invalid_utf8_streams: [stream],
          },
          capturedOutput: {
            [stream]: expect.stringContaining("�"),
            exit_code: exitCode,
            signal: null,
            truncated: false,
          },
          partialObservation: {
            normalized_result: {
              artifact: {
                path: fixture.path,
                sha256: sha256(fixture.bytes),
                bytes: fixture.bytes.length,
              },
              validation: "valid",
            },
          },
        },
      });
      malformed = false;
      const corrected = await provider.inspect(input);
      if (!corrected.ok) throw corrected.error;
      const report = wasmArtifactSchema.parse(corrected.value.result);
      if (stream === "stdout")
        expect(report).toMatchObject({
          interface: { entries: [{ name: "literal�" }] },
          custom_section_warnings: [],
        });
      else
        expect(report).toMatchObject({
          debug_name_metadata: "unknown",
          custom_section_warnings: [{ tool: "wasm-tools", text: literal }],
        });
    } finally {
      await provider.close();
    }
  },
);

it("preserves physical validation rejection when its diagnostics contain malformed UTF-8", async () => {
  const fixture = await createWasmToolsFixture();
  const provider = new WasmToolsArtifactProvider(fixture.environment, (input) =>
    reply(
      input,
      commandOf(input.arguments) === "version"
        ? { stdout: VERIFIED_BANNER }
        : {
            stderr: Buffer.from([105, 110, 118, 97, 108, 105, 100, 32, 255]),
            exitCode: 7,
          },
    ),
  );
  try {
    const result = await provider.inspect({
      path: fixture.path,
      glue_paths: [],
      candidate_paths: [],
    });
    if (result.ok) throw new Error("Expected validation rejection");
    expect(result.error.capturedOutput).toEqual({
      stdout: "",
      stderr: "invalid �",
      stdout_bytes: 0,
      stderr_bytes: 9,
      exit_code: 7,
      signal: null,
      truncated: false,
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        partialObservation: {
          normalized_result: {
            artifact: {
              path: fixture.path,
              sha256: sha256(fixture.bytes),
              bytes: fixture.bytes.length,
            },
            validation: "rejected-by-selected-profile",
            exit_code: 7,
          },
        },
      },
    });
  } finally {
    await provider.close();
  }
});

it.each([
  "max_input_bytes",
  "max_tool_bytes",
  "max_output_bytes",
  "max_interface_bytes",
  "max_artifact_paths",
] as const)(
  "recovers the same complete artifact by changing only %s",
  async (parameter) => {
    const fixture = await createWasmToolsFixture();
    const wat = parameter === "max_output_bytes" ? WAT.padEnd(2048) : WAT;
    const limitedBudget = parameter === "max_output_bytes" ? 1024 : 1;
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) =>
        reply(
          input,
          successfulReply(commandOf(input.arguments), {
            ...MODULE_OUTPUTS,
            wat,
          }),
        ),
    );
    onTestFinished(() => provider.close());
    const service = new WasmArtifactService(provider);
    const candidatePaths: string[] = [];
    if (parameter === "max_artifact_paths") {
      for (let i = 0; i <= DEFAULT_WASM_ARTIFACT_PATHS; i++) {
        const candidate = join(
          fixture.selectedRoot,
          `candidate-${String(i)}.wasm`,
        );
        await writeFile(candidate, fixture.bytes);
        candidatePaths.push(candidate);
      }
    }
    const input = {
      path: fixture.path,
      glue_paths: [],
      candidate_paths: candidatePaths,
    };
    const rejected = await service.inspect({
      ...input,
      ...(parameter === "max_artifact_paths"
        ? {}
        : { [parameter]: limitedBudget }),
    });
    if (parameter === "max_interface_bytes") {
      if (!rejected.ok) throw rejected.error;
      expect(rejected.value.normalized_result).toMatchObject({
        interface: { state: "partial" },
      });
    } else {
      if (rejected.ok) throw new Error("Expected byte admission to fail");
      const projected = projectAnalysisError(rejected.error);
      if (parameter === "max_tool_bytes")
        expect(projected.code).toBe("capability_unavailable");
      expect(projected.details?.limit).toMatchObject({
        control_kind: "parameter",
        parameter,
        effective_value:
          parameter === "max_artifact_paths"
            ? DEFAULT_WASM_ARTIFACT_PATHS
            : limitedBudget,
      });
      if (parameter === "max_output_bytes") {
        expect(projected).toMatchObject({
          code: "resource_constraint",
          details: {
            captured_output: {
              stdout: wat.slice(0, limitedBudget),
              stderr: "",
              stderr_bytes: 0,
              truncated: true,
            },
          },
        });
        expect(rejected.error.capturedOutput?.stdout_bytes).toBeGreaterThan(
          limitedBudget,
        );
        expect(rejected.error.partialObservation).toMatchObject({
          normalized_result: {
            validation: "valid",
            artifact: {
              path: fixture.path,
              sha256: sha256(fixture.bytes),
              bytes: fixture.bytes.length,
            },
          },
        });
      }
    }
    const requestedBudget =
      parameter === "max_artifact_paths"
        ? DEFAULT_WASM_ARTIFACT_PATHS + 1
        : 10_000;
    const recovered = await service.inspect({
      ...input,
      [parameter]: requestedBudget,
    });
    if (!recovered.ok) throw recovered.error;
    const report = wasmArtifactSchema.parse(recovered.value.normalized_result);
    expect(report.artifact.sha256).toBe(sha256(fixture.bytes));
    expect(report.wat.text).toBe(wat);
    expect(report.interface?.state).toBe("complete");
    expect(report.candidates).toHaveLength(candidatePaths.length + 1);
    expect(recovered.value.parameters[parameter]).toBe(requestedBudget);
    expect(report.tool_profile.output_budget_bytes).toBe(
      parameter === "max_output_bytes"
        ? 10_000
        : WASM_RESOURCE_DEFAULTS.outputBytes,
    );
  },
);

const assertModeOutcome = (
  mode: OutcomeMode,
  result: Awaited<ReturnType<WasmToolsArtifactProvider["inspect"]>>,
  path: string,
): void => {
  if (mode.startsWith("invalid"))
    expect(result).toMatchObject({
      error: {
        partialObservation: {
          parameters: { command_timeout_ms: 42_000 },
          normalized_result: {
            tool_profile: {
              timeout_ms: 42_000,
              output_budget_bytes: WASM_RESOURCE_DEFAULTS.outputBytes,
            },
          },
        },
      },
    });
  if (mode === "success")
    expect(result).toMatchObject({
      ok: true,
      value: {
        result: {
          artifact: { path, bytes: MODULE_BYTES.length },
          validation: "valid",
          runtime_execution: "not-performed",
        },
      },
    });
  else
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag:
          process.platform === "win32" &&
          (mode === "snapshot-close-failure" ||
            mode === "snapshot-read-failure-late-abort")
            ? "ProviderAdapterError"
            : failureTags[mode],
      },
    });
  if (mode === "invalid-close")
    expect(result).toMatchObject({
      error: { capturedOutput: { stderr: INVALID_STDERR } },
    });
  if (mode === "malformed")
    expect(result).toMatchObject({
      error: { capturedOutput: { stdout: "unexpected producer output" } },
    });
  if (mode === "malformed-wat" || mode === "wat-warning")
    expect(result).toMatchObject({
      error: {
        capturedOutput: {
          stdout:
            mode === "malformed-wat" ? "unexpected decoder output\n" : WAT,
          stderr: mode === "wat-warning" ? "decoder warning\n" : "",
        },
      },
    });
};

const assertFailedInspectionCleanupRecovery = async (
  provider: WasmToolsArtifactProvider,
  result: Awaited<ReturnType<WasmToolsArtifactProvider["inspect"]>>,
  cleanupAttempts: () => number,
  mode: OutcomeMode,
): Promise<void> => {
  expect(result).toMatchObject({ error: { cleanupIncomplete: true } });
  await provider.close();
  expect(cleanupAttempts()).toBe(2);
  if (result.ok) throw new Error("Expected inspection failure");
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(projectAnalysisError(result.error)).toMatchObject({
    code:
      mode === "invalid-close-failure"
        ? "invalid_request"
        : "unreadable_output",
    details: {
      captured_output:
        mode === "invalid-close-failure"
          ? { stderr: INVALID_STDERR }
          : { stdout: "unexpected producer output" },
      cleanup_history: expect.any(Object),
    },
  });
};

const assertGlueObservations = (
  value: unknown,
  inputs: readonly {
    readonly path: string;
    readonly source: string;
    readonly line: number;
    readonly column: number;
  }[],
  selectedPath: string,
): void => {
  const glue = wasmArtifactSchema.parse(value).glue;
  expect(glue).toHaveLength(inputs.length);
  for (const [index, { path, source, line, column }] of inputs.entries()) {
    expect(glue[index]).toMatchObject({
      artifact: {
        path,
        sha256: sha256(source),
        bytes: Buffer.byteLength(source),
      },
      parse_status: "complete",
      references: [
        {
          value: "./selected.wasm",
          line,
          column,
          candidate_paths: [selectedPath],
          association: "local-path-candidate",
          evidence_kind: "static-literal",
        },
      ],
    });
  }
};

const launchOutcome = async (
  input: LaunchInput,
  mode: OutcomeMode | "invalid",
  fixture: { bytes: Buffer; controller: AbortController },
) => {
  const { bytes, controller } = fixture;
  const command = commandOf(input.arguments);
  const version = command === "version";
  if (!version) {
    expect(
      Buffer.compare(
        await readFile(join(input.cwd ?? "", "module.wasm")),
        bytes,
      ),
    ).toBe(0);
    if (mode === "changed-snapshot") {
      const snapshot = join(input.cwd ?? "", "module.wasm");
      await chmod(snapshot, 0o600);
      await writeFile(snapshot, Buffer.alloc(bytes.length, 2));
    }
  }
  if (!version && mode === "cancelled") {
    const launched = await hang(input);
    setImmediate(() => controller.abort());
    return launched;
  }
  const invalid =
    command === "validate" &&
    (mode === "invalid" ||
      mode === "invalid-close" ||
      mode === "invalid-close-failure");
  if (invalid) return reply(input, { stderr: INVALID_STDERR, exitCode: 1 });
  if (
    command === "objdump" &&
    (mode === "malformed" || mode.startsWith("malformed-close"))
  )
    return reply(input, { stdout: "unexpected producer output" });
  if (command === "print" && mode === "malformed-wat")
    return reply(input, { stdout: "unexpected decoder output\n" });
  if (command === "print" && mode === "wat-warning")
    return reply(input, { stdout: WAT, stderr: "decoder warning\n" });
  return reply(input, successfulReply(command));
};

it("enforces a selected command deadline and completes a corrected retry after cleanup", async () => {
  const fixture = await createWasmToolsFixture();
  let first = true;
  let runtimePath = "";
  const provider = new WasmToolsArtifactProvider(
    fixture.environment,
    async (input) => {
      if (first) {
        first = false;
        return hang(input);
      }
      return launchOutcome(input, "success", {
        ...fixture,
        controller: new AbortController(),
      });
    },
    async () => {
      const root = await PrivateRuntimeRoot.create({
        prefix: "rea-wasm-tools-budget-",
      });
      runtimePath = root.path;
      return root;
    },
  );
  onTestFinished(() => provider.close());
  const input = { path: fixture.path, glue_paths: [], candidate_paths: [] };
  const timed = await provider.inspect({ ...input, command_timeout_ms: 20 });
  if (timed.ok) throw new Error("Selected 20 ms deadline was not enforced");
  expect(projectAnalysisError(timed.error)).toMatchObject({
    code: "provider_timeout",
    details: {
      timeout_ms: 20,
      limit: {
        setting: "wasm.command_timeout_ms",
        effective_value: 20,
        source: "request",
        update_mode: "parameter",
      },
    },
  });
  expect(timed.error.cleanupIncomplete).toBe(false);
  await expect(access(runtimePath)).rejects.toMatchObject({ code: "ENOENT" });
  const corrected = await provider.inspect({
    ...input,
    command_timeout_ms: 2_000,
  });
  if (!corrected.ok) throw corrected.error;
  const report = wasmArtifactSchema.parse(corrected.value.result);
  expect(report.tool_profile.timeout_ms).toBe(2_000);
  expect(Buffer.compare(await readFile(fixture.path), fixture.bytes)).toBe(0);
});

const glueSourcesForOutcome = (mode: OutcomeMode) => {
  const literal = 'fetch("./selected.wasm");';
  return mode === "success"
    ? [
        { source: literal, line: 1, column: 6 },
        { source: `﻿${literal}`, line: 1, column: 7 },
        { source: `﻿\n${literal}`, line: 2, column: 6 },
        { source: `#!/usr/bin/env node\n${literal}`, line: 2, column: 6 },
        {
          source: `﻿#!/usr/bin/env node\n${literal}`,
          line: 2,
          column: 6,
        },
        {
          source: String.raw`"./selected.wasm";`,
          line: 1,
          column: 0,
        },
      ]
    : [];
};

const assertSnapshotCleanupOutcome = async (
  mode: OutcomeMode,
  result: Awaited<ReturnType<WasmToolsArtifactProvider["inspect"]>>,
  provider: WasmToolsArtifactProvider,
  runtimePath: string,
): Promise<void> => {
  if (
    mode !== "snapshot-close-failure" &&
    mode !== "snapshot-read-failure-late-abort"
  )
    return;
  try {
    expect(result).toMatchObject({
      error: {
        cleanupIncomplete: true,
        cleanupResources:
          process.platform === "win32"
            ? expect.arrayContaining([join(runtimePath, "module.wasm")])
            : [join(runtimePath, "module.wasm")],
      },
    });
  } finally {
    fileCloseFailure.failFirst = false;
    fileCloseFailure.failRead = undefined;
    await provider.close();
    fileCloseFailure.selectedPath = "";
  }
  expect(result).toMatchObject({
    error: { cleanupIncomplete: false, cleanupResources: [] },
  });
  if (!result.ok && mode === "snapshot-read-failure-late-abort") {
    if (process.platform === "win32")
      expect(result.error).toMatchObject({
        diagnostics: {
          primary_error: {
            details: {
              reason: expect.stringContaining("Authored snapshot read failure"),
            },
          },
        },
      });
    else
      expect(result.error).toMatchObject({
        _tag: "AnalysisOutputError",
        reason: expect.stringContaining("Authored snapshot read failure"),
      });
  }
};

const assertFailedInspectionCancellation = (
  mode: OutcomeMode,
  result: Awaited<ReturnType<WasmToolsArtifactProvider["inspect"]>>,
  cancellationReason: unknown,
): void => {
  if (
    [
      "invalid-close",
      "invalid-close-failure",
      "malformed-close",
      "malformed-close-failure",
    ].includes(mode)
  ) {
    if (result.ok) throw new Error("Expected retained inspection failure");
    const primary = primaryAnalysisError(result.error);
    expect(primary.secondaryFailures).toHaveLength(1);
    expect(primary.secondaryFailures[0]).toBeInstanceOf(AnalysisCancelledError);
    expect(primary.secondaryFailures[0]?.cause).toBe(cancellationReason);
    expect(primary.partialObservation).toBeDefined();
    expect(primary.capturedOutput).toMatchObject(
      mode.startsWith("invalid")
        ? { stderr: INVALID_STDERR }
        : { stdout: "unexpected producer output" },
    );
  }
};

const runOwnedArtifactOutcome = async (
  mode: OutcomeMode,
  cancellationReason: unknown = {
    source: "authored finalization cancellation",
  },
): Promise<void> => {
  const { selectedRoot, path, bytes, environment } =
    await createWasmToolsFixture();
  let runtimePath = "";
  let runtimeCreations = 0;
  let acquiredPid: number | undefined;
  let cleanupAttempts = 0;
  const controller = new AbortController();
  const provider = new WasmToolsArtifactProvider(
    environment,
    async (input) => {
      const launched = await launchOutcome(input, mode, { bytes, controller });
      if (mode === "cancelled" && input.arguments[0] !== "--version")
        acquiredPid = launched.process.pid;
      return launched;
    },
    async () => {
      runtimeCreations += 1;
      const root = await PrivateRuntimeRoot.create({
        prefix: "rea-wasm-tools-owned-test-",
      });
      runtimePath = root.path;
      if (
        mode === "snapshot-close-failure" ||
        mode === "snapshot-read-failure-late-abort"
      ) {
        fileCloseFailure.selectedPath = join(root.path, "module.wasm");
        fileCloseFailure.failFirst = true;
        fileCloseFailure.attempts = 0;
        if (mode === "snapshot-read-failure-late-abort")
          fileCloseFailure.failRead = () => {
            controller.abort("late abort after physical read failure");
            return Object.assign(new Error("Authored snapshot read failure"), {
              code: "EACCES",
            });
          };
      }
      return {
        path: root.path,
        close: async () => {
          if (mode === "cancelled-close-failure") {
            controller.abort(cancellationReason);
            if (++cleanupAttempts === 1)
              throw new Error("Source-owned cleanup uncertainty");
          }
          if (
            mode === "invalid-close-failure" ||
            mode === "malformed-close-failure"
          ) {
            controller.abort(cancellationReason);
            if (++cleanupAttempts === 1)
              throw new Error("Source-owned cleanup uncertainty");
          }
          if (mode === "cleanup" && ++cleanupAttempts <= 2)
            throw new Error("Source-owned cleanup uncertainty");
          await root.close();
          if (
            mode === "cancelled-close" ||
            mode === "invalid-close" ||
            mode === "malformed-close"
          )
            controller.abort(cancellationReason);
        },
      };
    },
  );
  const glueSources = glueSourcesForOutcome(mode);
  const glueInputs = glueSources.map(({ source, line, column }, index) => ({
    path: join(selectedRoot, `glue-${index}.js`),
    source,
    line,
    column,
  }));
  await Promise.all(
    glueInputs.map(({ path, source }) => writeFile(path, source)),
  );
  const result = await provider.inspect(
    {
      path,
      glue_paths: glueInputs.map(({ path }) => path),
      candidate_paths: [],
      ...(mode.startsWith("invalid") ? { command_timeout_ms: 42_000 } : {}),
    },
    { signal: controller.signal },
  );
  if (mode === "success" && result.ok)
    assertGlueObservations(result.value.result, glueInputs, path);
  assertModeOutcome(mode, result, path);
  if (mode === "cleanup") {
    await assertCleanupRecovery({
      provider,
      result,
      path,
      runtimePath,
      cleanupAttempts: () => cleanupAttempts,
      runtimeCreations: () => runtimeCreations,
    });
  }
  if (mode === "cancelled-close" || mode === "cancelled-close-failure")
    await assertCancellationDuringRootRelease({
      mode,
      result,
      provider,
      runtimePath,
      cleanupAttempts: () => cleanupAttempts,
      cancellationReason: controller.signal.reason,
    });
  if (mode === "invalid-close-failure" || mode === "malformed-close-failure")
    await assertFailedInspectionCleanupRecovery(
      provider,
      result,
      () => cleanupAttempts,
      mode,
    );
  assertFailedInspectionCancellation(mode, result, controller.signal.reason);
  await assertSnapshotCleanupOutcome(mode, result, provider, runtimePath);
  await expect(access(runtimePath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  if (mode === "cancelled") {
    if (acquiredPid === undefined)
      throw new Error("The cancelled command did not report an acquired PID");
    const pid = acquiredPid;
    expect(await processHasStopped(pid)).toBe(true);
  }
};

it.each(outcomeModes)(
  "owns private artifact bytes and retains %s outcome",
  (mode) => runOwnedArtifactOutcome(mode),
);

it.each([
  {
    stage: "validation rejection",
    mode: "invalid",
    validation: "rejected-by-selected-profile",
  },
  { stage: "candidate admission", mode: "success", validation: "unknown" },
  { stage: "candidate finalization", mode: "success", validation: "unknown" },
  { stage: "glue decoding", mode: "success", validation: "unknown" },
  { stage: "glue finalization", mode: "success", validation: "unknown" },
  { stage: "producer output", mode: "malformed-wat", validation: "valid" },
] as const)(
  "retains acquired file facts after $stage without claiming more module coverage",
  async ({ stage, mode, validation }) => {
    const fixture = await createWasmToolsFixture();
    const candidate = join(fixture.selectedRoot, "candidate.wasm");
    const gluePath = join(fixture.selectedRoot, "glue.js");
    const candidateFailure = stage.startsWith("candidate");
    const closingPath =
      stage === "candidate finalization"
        ? candidate
        : stage === "glue finalization"
          ? gluePath
          : undefined;
    const candidateBytes =
      stage === "candidate finalization"
        ? Buffer.alloc(1024 * 1024 + 29, 0xa5)
        : Buffer.from("independent candidate bytes");
    await writeFile(candidate, candidateBytes);
    const missing = join(fixture.selectedRoot, "missing.wasm");
    const glueSource = 'fetch("./selected.wasm");';
    const glueBytes =
      stage === "glue decoding" ? Buffer.from([0xff]) : Buffer.from(glueSource);
    await writeFile(gluePath, glueBytes);
    const provider = new WasmToolsArtifactProvider(
      fixture.environment,
      (input) =>
        launchOutcome(input, mode, {
          ...fixture,
          controller: new AbortController(),
        }),
    );
    if (closingPath !== undefined) {
      fileCloseFailure.selectedPath = closingPath;
      fileCloseFailure.attempts = 0;
      fileCloseFailure.failFirst = true;
    }
    try {
      const result = await provider.inspect(
        {
          path: fixture.path,
          candidate_paths:
            stage === "candidate admission"
              ? [fixture.path, candidate, candidate, missing, missing]
              : [candidate],
          glue_paths: candidateFailure ? [] : [gluePath],
        },
        { commandTimeoutMs: 42000 },
      );
      if (result.ok) throw new Error("Expected the selected failure stage");
      expect(result.error._tag).toBe(
        validation === "valid" ? "AnalysisOutputError" : "AnalysisInputError",
      );
      expect(result.error.partialObservation).toMatchObject({
        parameters: expect.not.objectContaining({
          command_timeout_ms: expect.anything(),
        }),
        normalized_result: {
          artifact: {
            path: fixture.path,
            sha256: sha256(fixture.bytes),
          },
          validation,
          tool_profile: { release: WASM_TOOLS_VERSION, timeout_ms: 42000 },
          candidates: [
            { path: fixture.path },
            {
              path: candidate,
              sha256: sha256(candidateBytes),
              bytes: candidateBytes.length,
            },
          ],
          glue: candidateFailure
            ? []
            : [
                {
                  artifact: {
                    path: gluePath,
                    sha256: sha256(glueBytes),
                  },
                  parse_status:
                    stage === "glue finalization"
                      ? "not-performed"
                      : stage === "glue decoding"
                        ? "failed"
                        : "complete",
                  references:
                    stage === "glue decoding" || stage === "glue finalization"
                      ? []
                      : [
                          {
                            value: "./selected.wasm",
                            candidate_paths: [fixture.path],
                          },
                        ],
                },
              ],
        },
      });
      if (validation === "rejected-by-selected-profile")
        expect(result.error.partialObservation).toMatchObject({
          normalized_result: {
            exit_code: 1,
            stderr: INVALID_STDERR,
          },
        });
      if (candidateFailure)
        expect(projectAnalysisError(result.error)).toMatchObject({
          code:
            stage === "candidate finalization"
              ? "cleanup_incomplete"
              : "invalid_request",
          details: {
            issues: [
              {
                path: [
                  "candidate_paths",
                  stage === "candidate finalization" ? 0 : 3,
                ],
              },
            ],
          },
        });
      else if (validation === "unknown")
        expect(result.error).toMatchObject({
          issues: [{ path: ["glue_paths", 0] }],
        });
      if (closingPath !== undefined) {
        expect(result.error).toMatchObject({
          cleanupIncomplete: true,
          cleanupResources: [closingPath],
        });
        expect(fileCloseFailure.attempts).toBe(1);
        await provider.close();
        expect(fileCloseFailure.attempts).toBe(2);
        expect(result.error.cleanupIncomplete).toBe(false);
      }
    } finally {
      await provider.close();
      fileCloseFailure.selectedPath = "";
      fileCloseFailure.failFirst = false;
    }
  },
);
it("preserves a null finalization abort reason through cleanup recovery", () =>
  runOwnedArtifactOutcome("cancelled-close-failure", null));
const outputLimitFailure = ({
  stdout = "(module",
  stderr = "",
  cleanupFailure = null,
}: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly cleanupFailure?: string | null;
} = {}) =>
  new OwnedCommandFailure(
    "output-limit",
    "Command diagnostic output exceeded its complete-output budget.",
    {
      diagnosticTruncated: true,
      stdout: {
        text: stdout,
        bytes: Buffer.byteLength(stdout),
        observedBytes: Buffer.byteLength(stdout) + 1000,
      },
      stderr: {
        text: stderr,
        bytes: Buffer.byteLength(stderr),
        observedBytes: Buffer.byteLength(stderr) + 1000,
      },
      exitCode: null,
      signal: "SIGKILL",
    },
    cleanupFailure,
    undefined,
    cleanupFailure === null ? [] : ["/owned/runtime"],
  );
it("reports wasm-tools output overflow with bounded UTF-8 excerpts and observed byte counts", () => {
  const error = wasmToolsFailure(
    outputLimitFailure({
      stdout: "a".repeat(4095) + "\u{1F600}b",
      stderr: "w".repeat(5000),
    }),
    "producer",
    "/module.wasm",
  );
  expect(error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "memory",
    reportedLimits: { max_output_bytes: WASM_RESOURCE_DEFAULTS.outputBytes },
  });
  const projection = projectAnalysisError(error);
  expect(projection).toMatchObject({
    code: "resource_constraint",
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "max_output_bytes",
        effective_value: WASM_RESOURCE_DEFAULTS.outputBytes,
      },
    },
  });
  expect(projection.details?.captured_output).toEqual({
    stdout: "a".repeat(4095),
    stderr: "w".repeat(4096),
    truncated: true,
    stdout_bytes: 5100,
    stderr_bytes: 6000,
    exit_code: null,
    signal: "SIGKILL",
  });
});
it("does not attribute objdump output to a print launch failure", async () => {
  const fixture = await createWasmToolsFixture();
  const provider = new WasmToolsArtifactProvider(
    fixture.environment,
    (input) => {
      const command = commandOf(input.arguments);
      if (command === "print") throw spawnFailure("E2BIG", input.command);
      return reply(input, successfulReply(command));
    },
  );
  onTestFinished(() => provider.close());
  const result = await provider.inspect({
    path: fixture.path,
    glue_paths: [],
    candidate_paths: [],
  });
  if (result.ok) throw new Error("Expected the print launch to fail");
  expect(result.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "transport",
    reportedLimits: { spawn_error: "E2BIG" },
  });
  expect(result.error.capturedOutput).toBeUndefined();
});

it("bounds the excerpt when cleanup also fails after the output budget", () => {
  expect(
    projectAnalysisError(
      wasmToolsFailure(
        outputLimitFailure({
          stderr: "w".repeat(5000),
          cleanupFailure: "Source-owned cleanup uncertainty",
        }),
        "producer",
        "/module.wasm",
      ),
    ),
  ).toMatchObject({
    code: "cleanup_incomplete",
    details: {
      limit: {
        control_kind: "parameter",
        parameter: "max_output_bytes",
        effective_value: WASM_RESOURCE_DEFAULTS.outputBytes,
      },
      captured_output: {
        stdout: "(module",
        stderr: "w".repeat(4096),
        stdout_bytes: 1007,
        stderr_bytes: 6000,
        truncated: true,
      },
      diagnostics: {
        primary_error: {
          code: "resource_constraint",
          message: expect.stringContaining(
            `wasm-tools output exceeded the ${String(WASM_RESOURCE_DEFAULTS.outputBytes)}-byte output budget`,
          ),
        },
      },
    },
  });
});
it("does not blame the input when a version probe exceeds the budget", () => {
  expect(
    wasmToolsFailure(outputLimitFailure(), "configuration", "/module.wasm"),
  ).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    reportedLimits: { max_output_bytes: WASM_RESOURCE_DEFAULTS.outputBytes },
  });
});
