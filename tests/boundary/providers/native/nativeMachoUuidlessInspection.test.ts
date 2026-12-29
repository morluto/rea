import { expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildVersionCommand,
  dylibCommand,
  LC,
  machoImage,
  segmentCommand,
} from "../../../../src/artifacts/apple/MachoImage.fixture.js";
import { inspectionImage } from "../../../../src/native/NativeMachoInspection.fixture.js";
import { NativeMacOSProvider } from "../../../../src/native/NativeMacOSProvider.js";
import {
  NativeCommandFailure,
  type NativeCommandCapture,
  type NativeCommandOptions,
  type NativeCommandRunner,
} from "../../../../src/providers/NativeCommandRunner.js";
import { err, ok } from "../../../../src/domain/result.js";
import { createTestBinarySession } from "../../../fixtures/binarySession.js";
import { createApplicationMcpHarness } from "../../../fixtures/applicationMcpHarness.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import {
  NativeFixtureRunner,
  nativeMachoTargetForFile,
} from "../../../fixtures/nativeCommands.js";

const missingUuidDiagnostic = "missing LC_UUID load command";
const unbackedTextDiagnostic =
  "section '__TEXT/__text' has offset=0 but is not a zero-fill section type";

const dyldDiagnosticOutput = (path: string, diagnostic: string): string =>
  `${path} [arm64]:\n   ${diagnostic}\n`;

const makeTarget = async (
  name: string,
  fileType = 2,
  uuid = false,
  commands?: readonly Uint8Array[],
) => {
  const directory = await createTestTempDirectory("rea-macho-uuid-test-");
  const path = join(directory, name);
  await writeFile(
    path,
    inspectionImage({
      fileType,
      ...(uuid ? {} : { uuids: [] }),
      ...(commands === undefined ? {} : { commands }),
    }),
  );
  return nativeMachoTargetForFile(path);
};

const segCountDiagnostic =
  "chained fixups, seg_count does not match number of segments";

const trailingDwarfChainedImage = (): readonly Uint8Array[] => {
  const text = segmentCommand({
    name: "__TEXT",
    vmaddr: 0x100000000n,
    vmsize: 8192n,
  });
  new DataView(text.buffer).setBigUint64(48, 8192n, true);
  const chainedFixups = new Uint8Array(16);
  const chainedView = new DataView(chainedFixups.buffer);
  chainedView.setUint32(0, LC.DYLD_CHAINED_FIXUPS, true);
  chainedView.setUint32(4, chainedFixups.length, true);
  const build = buildVersionCommand(1);
  const buildView = new DataView(build.buffer);
  buildView.setUint32(12, 0x000d0000, true);
  buildView.setUint32(16, 0x000e0200, true);
  return [
    text,
    segmentCommand({
      name: "__LINKEDIT",
      vmaddr: 0x100002000n,
      vmsize: 4096n,
    }),
    segmentCommand({ name: "__DWARF", vmaddr: 0x100003000n, vmsize: 4096n }),
    chainedFixups,
    dylibCommand(LC.LOAD_DYLIB, "/usr/lib/libSystem.B.dylib"),
    build,
  ];
};

class UuidlessDyldRunner implements NativeCommandRunner {
  readonly fixture: NativeFixtureRunner;
  readonly commands: {
    readonly tool: string;
    readonly args: readonly string[];
  }[] = [];

  constructor(
    readonly diagnostic = missingUuidDiagnostic,
    readonly stderr = "",
    readonly signal: string | null = null,
    readonly exitCode = 1,
  ) {
    this.fixture = new NativeFixtureRunner({
      lipo: "Non-fat file: fixture is architecture: arm64\n",
      dwarfdump: "",
      "nm:-gju": "_puts\n",
    });
  }

  async run(
    tool: string,
    arguments_: readonly string[],
    options: NativeCommandOptions,
  ) {
    this.commands.push({ tool, args: arguments_ });
    if (tool !== "dyld_info") return this.fixture.run(tool, arguments_);
    const capture: NativeCommandCapture = {
      tool,
      executable: "/usr/bin/dyld_info",
      executableSha256: "a".repeat(64),
      toolVersion: null,
      versionReason: null,
      arguments: [...arguments_],
      stdout: dyldDiagnosticOutput(arguments_.at(-1) ?? "", this.diagnostic),
      stderr: this.stderr,
      stdoutBytes: Buffer.byteLength(
        dyldDiagnosticOutput(arguments_.at(-1) ?? "", this.diagnostic),
      ),
      stderrBytes: Buffer.byteLength(this.stderr),
      exitCode: this.exitCode,
      signal: this.signal,
    };
    if (this.exitCode === 0 || options.acceptNonZero) return ok(capture);
    return err(
      new NativeCommandFailure(tool, "nonzero-exit", 1, undefined, {
        stdout: capture.stdout,
        stderr: capture.stderr,
        stdoutBytes: capture.stdoutBytes,
        stderrBytes: capture.stderrBytes,
        exitCode: capture.exitCode,
        signal: capture.signal,
        truncated: false,
      }),
    );
  }
}

it.each(
  [
    { fileType: 4, diagnostic: "unknown mh.filetype 4" },
    { fileType: 3, diagnostic: "unknown mh.filetype 3" },
    { fileType: 4, diagnostic: "unknown filetype 4" },
    { fileType: 3, diagnostic: "unknown filetype 3" },
    {
      fileType: 10,
      diagnostic: unbackedTextDiagnostic,
    },
  ].flatMap((refusal) => [1, 0].map((exitCode) => ({ ...refusal, exitCode }))),
)(
  "classifies $diagnostic for Mach-O type $fileType with exit $exitCode before nm fallback",
  async ({ fileType, diagnostic, exitCode }) => {
    const runner = new UuidlessDyldRunner(diagnostic, "", null, exitCode);
    const target = await makeTarget("refused-type", fileType);
    const path = target.path;
    const result = await new NativeMacOSProvider({}, runner, "darwin")
      .createClient(target)
      .execute("inspect_macho", {});

    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        path,
        failure: {
          detail: expect.stringContaining(
            fileType === 10 ? "dSYM" : diagnostic,
          ),
        },
        capturedOutput: {
          stdout: dyldDiagnosticOutput(path, diagnostic),
          exit_code: exitCode,
          signal: null,
          truncated: false,
        },
      },
    });
    expect(runner.commands.filter(({ tool }) => tool === "nm")).toEqual([
      expect.objectContaining({
        args: expect.arrayContaining(["--no-dyldinfo"]),
      }),
    ]);
  },
);

it.each([
  { fileType: 3, signal: null, exitCode: 0 },
  { fileType: 3, signal: null, exitCode: 1 },
  { fileType: 99, signal: null, exitCode: 1 },
  { fileType: 4, signal: "SIGTERM", exitCode: 1 },
])(
  "keeps the dyld_info refusal as a failure for header $fileType, exit $exitCode and signal $signal",
  async ({ fileType, signal, exitCode }) => {
    const runner = new UuidlessDyldRunner(
      "unknown mh.filetype 4",
      "",
      signal,
      exitCode,
    );
    const target = await makeTarget("conflicting-type", fileType);
    const result = await new NativeMacOSProvider({}, runner, "darwin")
      .createClient(target)
      .execute("inspect_macho", {});

    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: signal === null ? "AnalysisOutputError" : "ProviderAdapterError",
        capturedOutput: { exit_code: exitCode, signal },
      },
    });
  },
);

it.for([1, 0])(
  "returns readable Mach-O Evidence when dyld_info identifies a missing UUID with exit %i",
  async (exitCode) => {
    const target = await makeTarget("no-uuid");
    const runner = new UuidlessDyldRunner(
      missingUuidDiagnostic,
      "",
      null,
      exitCode,
    );
    const result = await new NativeMacOSProvider({}, runner, "darwin")
      .createClient(target)
      .execute("inspect_macho", {});

    expect(result.ok, JSON.stringify(result.ok ? null : result.error)).toBe(
      true,
    );
    if (!result.ok) return;
    expect(result.value.result).toMatchObject({
      uuid: null,
      load_commands: { exhaustive: true },
      imports: {
        items: [expect.objectContaining({ name: "_puts", source: null })],
        total: null,
        exhaustive: false,
      },
      exports: {
        items: expect.arrayContaining([
          expect.objectContaining({ name: "_main", source: "nm" }),
        ]),
        total: null,
        exhaustive: false,
      },
      provenance: expect.arrayContaining([
        expect.objectContaining({
          tool: "dyld_info",
          exit: { code: exitCode, signal: null },
          stdout_bytes: Buffer.byteLength(
            dyldDiagnosticOutput(target.path, missingUuidDiagnostic),
          ),
        }),
      ]),
    });
    expect(result.value.limitations).toContain(
      "dyld_info -imports reported 'missing LC_UUID load command'; imports include nm symbol-table names only, without their libraries.",
    );
    expect(result.value.limitations).toContain(
      "dyld_info -exports reported 'missing LC_UUID load command'; exports include nm symbol-table observations only.",
    );
  },
);

it.each([
  { stdout: "malformed load command table", stderr: "" },
  { stdout: "unknown mh.filetype 4\nmalformed load command", stderr: "" },
  { stdout: "unknown mh.filetype 4", stderr: "read failed\n" },
  { stdout: `${missingUuidDiagnostic}\n${unbackedTextDiagnostic}`, stderr: "" },
])(
  "preserves a dyld_info command failure with stdout $stdout and stderr $stderr",
  async ({ stdout, stderr }) => {
    const target = await makeTarget("malformed", 4);
    const runner = new UuidlessDyldRunner(stdout, stderr);
    const result = await new NativeMacOSProvider({}, runner, "darwin")
      .createClient(target)
      .execute("inspect_macho", {});

    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        diagnostics: {
          tool: "dyld_info",
          reason: "nonzero-exit",
          exit_code: 1,
        },
        capturedOutput: {
          stdout: dyldDiagnosticOutput(target.path, stdout),
          stderr,
          exit_code: 1,
          truncated: false,
        },
      },
    });
  },
);

it("does not treat a newline in the echoed operand path as dyld_info evidence", async () => {
  const target = await makeTarget("\nmissing LC_UUID load command\n");
  const runner = new UuidlessDyldRunner("malformed load command table");
  const result = await new NativeMacOSProvider({}, runner, "darwin")
    .createClient(target)
    .execute("inspect_macho", {});

  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    _tag: "ProviderAdapterError",
    diagnostics: { tool: "dyld_info", reason: "nonzero-exit", exit_code: 1 },
  });
});

it("does not treat a newline in stderr's echoed operand path as dyld_info evidence", async () => {
  const target = await makeTarget("\nmissing LC_UUID load command\n");
  const path = target.path;
  const runner = new UuidlessDyldRunner(
    "malformed load command table",
    `${path}: file not found`,
  );
  const result = await new NativeMacOSProvider({}, runner, "darwin")
    .createClient(target)
    .execute("inspect_macho", {});

  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    _tag: "ProviderAdapterError",
    diagnostics: { tool: "dyld_info", reason: "nonzero-exit", exit_code: 1 },
    capturedOutput: {
      stderr: `${path}: file not found`,
      exit_code: 1,
    },
  });
});

it("does not call a target UUID-less when binary contains LC_UUID", async () => {
  const target = await makeTarget("conflicting-uuid", 2, true);
  const runner = new UuidlessDyldRunner();
  const result = await new NativeMacOSProvider({}, runner, "darwin")
    .createClient(target)
    .execute("inspect_macho", {});

  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisOutputError",
      reason: expect.stringMatching(
        /dyld_info.*missing LC_UUID.*observed LC_UUID/i,
      ),
      capturedOutput: {
        stdout: dyldDiagnosticOutput(target.path, missingUuidDiagnostic),
        exit_code: 1,
        signal: null,
      },
    },
  });
});

it("delivers partial UUID-less inspection Evidence through production MCP", async () => {
  const directory = await createTestTempDirectory("rea-macho-no-uuid-mcp-");
  const path = join(directory, "probe");
  await writeFile(path, machoImage({}));
  const session = createTestBinarySession(
    new NativeMacOSProvider({}, new UuidlessDyldRunner(), "darwin"),
  );
  const { client } = await createApplicationMcpHarness({
    session,
    clientIdentity: { name: "macho-uuidless-test", version: "1" },
  });
  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path },
  });
  expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);

  const inspected = await client.callTool({
    name: "inspect_macho",
    arguments: {},
  });
  expect(inspected.isError, JSON.stringify(inspected.content)).not.toBe(true);
  expect(inspected.structuredContent).toMatchObject({
    normalized_result: {
      uuid: null,
      imports: {
        items: [expect.objectContaining({ name: "_puts", source: null })],
        total: null,
        exhaustive: false,
      },
      exports: {
        items: expect.arrayContaining([
          expect.objectContaining({ name: "_main", source: "nm" }),
        ]),
        total: null,
        exhaustive: false,
      },
      limitations: expect.arrayContaining([
        "dyld_info -imports reported 'missing LC_UUID load command'; imports include nm symbol-table names only, without their libraries.",
      ]),
    },
  });
});

it("accepts successful dyld_info listings that have only a header", async () => {
  const target = await makeTarget("empty-listings", 2, true);
  const fixture = new NativeFixtureRunner({
    lipo: "Non-fat file: fixture is architecture: arm64\n",
    dwarfdump: "",
    "dyld_info:-imports": `${target.path} [arm64]:\n    -imports:\n`,
    "dyld_info:-exports": `${target.path} [arm64]:\n    -exports:\n`,
  });
  const run = vi.spyOn(fixture, "run");
  const result = await new NativeMacOSProvider({}, fixture, "darwin")
    .createClient(target)
    .execute("inspect_macho", {});

  expect(result.ok, JSON.stringify(result.ok ? null : result.error)).toBe(true);
  if (!result.ok) return;
  expect(result.value.result).toMatchObject({ imports: { items: [] } });
  expect(result.value.limitations).not.toContainEqual(
    expect.stringMatching(/^dyld_info -(?:im|ex)ports reported/u),
  );
  expect(run).not.toHaveBeenCalledWith(
    "nm",
    expect.arrayContaining(["-gju"]),
    expect.anything(),
  );
});

it.each([
  { diagnostic: "unknown platform", exitCode: 1, commands: undefined },
  {
    diagnostic: "old arm64e bind opcodes not supported",
    exitCode: 1,
    commands: undefined,
  },
  {
    diagnostic: segCountDiagnostic,
    exitCode: 1,
    commands: trailingDwarfChainedImage(),
  },
  {
    diagnostic: "segment '__DWARF' filesize exceeds vmsize",
    exitCode: 0,
    commands: undefined,
  },
])(
  "keeps nm symbols and the load table when dyld_info exits $exitCode refusing the slice with $diagnostic",
  async ({ diagnostic, exitCode, commands }) => {
    const target = await makeTarget("refused-slice", 2, true, commands);
    const runner = new UuidlessDyldRunner(diagnostic, "", null, exitCode);
    const result = await new NativeMacOSProvider({}, runner, "darwin")
      .createClient(target)
      .execute("inspect_macho", {});

    expect(result.ok, JSON.stringify(result.ok ? null : result.error)).toBe(
      true,
    );
    if (!result.ok) return;
    const importsLimitation = `dyld_info -imports reported '${diagnostic}'; imports include nm symbol-table names only, without their libraries.`;
    const exportsLimitation = `dyld_info -exports reported '${diagnostic}'; exports include nm symbol-table observations only.`;
    expect(result.value.result).toMatchObject({
      load_commands: { exhaustive: true },
      imports: {
        items: [
          expect.objectContaining({
            name: "_puts",
            name_status: "exact",
            source: null,
          }),
        ],
        total: null,
        exhaustive: false,
        limitations: expect.arrayContaining([importsLimitation]),
      },
      exports: {
        items: expect.arrayContaining([
          expect.objectContaining({ name: "_main", source: "nm" }),
        ]),
        total: null,
        exhaustive: false,
        limitations: expect.arrayContaining([exportsLimitation]),
      },
    });
    expect(result.value.limitations).toEqual(
      expect.arrayContaining([importsLimitation, exportsLimitation]),
    );
    expect(runner.commands.filter(({ tool }) => tool === "nm")).toEqual([
      {
        tool: "nm",
        args: ["-gjU", "--no-dyldinfo", "-arch", "arm64", target.path],
      },
      {
        tool: "nm",
        args: ["-gju", "--no-dyldinfo", "-arch", "arm64", target.path],
      },
    ]);
    if (commands !== undefined) {
      expect(result.value.result).toMatchObject({
        load_commands: {
          items: expect.arrayContaining([
            expect.objectContaining({ kind: "LC_DYLD_CHAINED_FIXUPS" }),
          ]),
        },
        segments: {
          items: expect.arrayContaining([
            expect.objectContaining({ name: "__DWARF" }),
          ]),
        },
      });
      expect(result.value.limitations.join("\n")).not.toContain(
        "chained-fixup import table",
      );
    }
  },
);

it("reads a header without entries as an empty listing, not a refusal", async () => {
  const target = await makeTarget("empty-listing", 2, true);
  const runner = new NativeFixtureRunner({
    lipo: "Non-fat file: fixture is architecture: arm64\n",
    dwarfdump: "",
    "dyld_info:-imports": dyldDiagnosticOutput(target.path, "-imports:"),
    "dyld_info:-exports": dyldDiagnosticOutput(target.path, "-exports:"),
    "nm:-gju": "_puts\n",
  });
  const run = vi.spyOn(runner, "run");
  const result = await new NativeMacOSProvider({}, runner, "darwin")
    .createClient(target)
    .execute("inspect_macho", {});

  expect(result).toMatchObject({
    ok: true,
    value: { result: { imports: { items: [] } } },
  });
  expect(JSON.stringify(result)).not.toContain("dyld_info -");
  expect(run.mock.calls.map(([, arguments_]) => arguments_[0])).not.toContain(
    "-gju",
  );
});
