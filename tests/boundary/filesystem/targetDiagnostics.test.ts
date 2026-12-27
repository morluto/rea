import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import {
  runDoctor,
  systemDoctorHost,
} from "../../../src/application/Doctor.js";
import { createDoctorHostFixture } from "../../../src/application/Doctor.fixture.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { binaryTargetSummary } from "../../../src/application/binary/BinaryTargetSummary.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { buildIso9660Image } from "../../../src/domain/iso9660/iso9660.fixture.js";
import { WABT_RELEASE_LINE } from "../../../src/domain/wasm/wasmArtifact.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { rawLoadAtEntry } from "../../../src/domain/rawBinary.fixture.js";

const rawX86At = (entryPoint: string) =>
  ({ format: "raw-binary", architecture: "x86", entryPoint }) as const;

const RAW_LOAD_PARAMETERS = [
  "format",
  "architecture",
  "architecture_variant",
  "entry_point",
  "base_address",
  "vector_table_address",
];

const execFileAsync = promisify(execFile);
const onDarwin = process.platform === "darwin";

const compilePairFixture = async (directory: string, name: string) => {
  const source = join(directory, `${name}.c`);
  await writeFile(
    source,
    [
      "#include <stdio.h>",
      "typedef struct { int a; int b; } Pair;",
      "__attribute__((noinline)) int pair_sum(Pair p) { return p.a + p.b; }",
      'int main(void) { Pair p = {19, 23}; printf("%d\\n", pair_sum(p)); return 0; }',
      "",
    ].join("\n"),
  );
  const object = join(directory, `${name}.o`);
  const binary = join(directory, name);
  await execFileAsync("/usr/bin/xcrun", [
    "clang",
    "-O0",
    "-g",
    "-c",
    source,
    "-o",
    object,
  ]);
  await execFileAsync("/usr/bin/xcrun", ["clang", object, "-o", binary]);
  await execFileAsync("/usr/bin/xcrun", [
    "dsymutil",
    binary,
    "-o",
    `${binary}.dSYM`,
  ]);
  return binary;
};

const thinUuidMacho = (
  uuidHex = "11111111222233334444555555555555",
): Buffer => {
  const bytes = Buffer.alloc(56);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x01000007, 4);
  bytes.writeUInt32LE(3, 8);
  bytes.writeUInt32LE(2, 12);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(24, 20);
  bytes.writeUInt32LE(0x1b, 32);
  bytes.writeUInt32LE(24, 36);
  Buffer.from(uuidHex, "hex").copy(bytes, 40);
  return bytes;
};

describe("executable format refusal diagnostics", () => {
  it.each([
    [0x01a6, "0x01a6"],
    [0x0000, "0x0000"],
    [0xffff, "0xffff"],
  ] as const)(
    "retains unsupported PE machine %i in the refusal",
    async (machine, expectedMachine) => {
      const directory = await createTestTempDirectory("rea-target-pe-machine-");
      const path = join(directory, "unsupported.exe");
      const bytes = pe(0x014c);
      bytes.writeUInt16LE(machine, 0x44);
      await writeFile(path, bytes);

      const result = await parseBinaryTarget(path);
      if (result.ok) throw new Error("unsupported PE target was admitted");
      const reason = `unsupported PE architecture (COFF machine ${expectedMachine})`;
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "target_unavailable",
        category: "unsupported_target",
        message: `Cannot open artifact: ${reason}.`,
        details: { reason, constraint: "file_format_rejected" },
      });
    },
  );

  it.each(["NE", "LE", "LX"] as const)(
    "reports unsupported %s executables without path advice",
    async (signature) => {
      const directory = await createTestTempDirectory(
        `rea-target-${signature.toLowerCase()}-`,
      );
      const path = join(directory, "unsupported.exe");
      const bytes = Buffer.alloc(0x80 + 24);
      bytes.write("MZ", 0, "ascii");
      bytes.writeUInt32LE(0x80, 0x3c);
      bytes.write(signature, 0x80, "ascii");
      await writeFile(path, bytes);

      const result = await parseBinaryTarget(path);
      if (result.ok)
        throw new Error(`unsupported ${signature} target was admitted`);
      const reason = `unsupported ${signature} executable in MZ image`;
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "target_unavailable",
        category: "unsupported_target",
        retryable: false,
        message: `Cannot open artifact: ${reason}.`,
        details: {
          reason,
          constraint: "file_format_rejected",
        },
      });

      expect(await systemDoctorHost().inspectTarget(path)).toMatchObject({
        classification: "unsupported_target",
        details: { constraint: "file_format_rejected" },
        remediation: projected.remediation.action,
      });
    },
  );
});

it("identifies the directory opening constraint and gives the direct analysis route", async () => {
  const directory = await createTestTempDirectory("rea-js-target-");
  await writeFile(join(directory, "index.js"), "export const answer = 42;\n");
  const result = await parseBinaryTarget(directory);
  if (result.ok) throw new Error("directory was admitted as a file");
  const projected = projectAnalysisError(result.error);
  expect(projected).toMatchObject({
    code: "target_unavailable",
    details: {
      path: await realpath(directory),
      constraint: "directory_requires_file",
      related_operations: [
        "inspect_desktop_application",
        "audit_release_exposure",
        "analyze_javascript_application",
      ],
    },
  });
  expect(projected.remediation.action).toContain("input_path");
  const doctor = systemDoctorHost();
  const host = createDoctorHostFixture({
    inspectTarget: doctor.inspectTarget,
  });
  expect(await runDoctor(directory, host, {})).toMatchObject({
    healthy: false,
    scope_checks: expect.arrayContaining([
      expect.objectContaining({
        name: "target",
        ok: false,
        classification: "unsupported_target",
        detail: directory,
        details: expect.objectContaining({
          constraint: "directory_requires_file",
        }),
        remediation: projected.remediation.action,
      }),
    ]),
  });
  const missing = await parseBinaryTarget(join(directory, "missing"));
  if (missing.ok) throw new Error("missing target was admitted");
  const missingProjection = projectAnalysisError(missing.error);
  expect(missingProjection).toMatchObject({
    code: "target_unavailable",
    details: { reason: expect.stringContaining("does not exist") },
  });
  expect(missingProjection.details).not.toHaveProperty("constraint");
  expect(missingProjection.details).not.toHaveProperty("related_operations");
  expect(await doctor.inspectTarget(join(directory, "missing"))).toMatchObject({
    ok: false,
    classification: "config_drift",
    details: { reason: expect.stringContaining("does not exist") },
  });

  const executable = join(directory, "supported.exe");
  await writeFile(executable, pe(0x8664));
  expect(await runDoctor(executable, host, {})).toMatchObject({
    healthy: true,
    scope_checks: expect.arrayContaining([
      {
        name: "target",
        ok: true,
        classification: "healthy",
        detail: executable,
      },
    ]),
  });
});

describe("target route diagnostics", () => {
  it.each(["module.wasm", "module.bin", "misleading.js", "misleading.hop"])(
    "identifies a WASM v1 header in %s without suggesting native provider installation",
    async (name) => {
      const directory = await createTestTempDirectory("rea-wasm-target-");
      const path = join(directory, name);
      const bytes = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
      await writeFile(path, bytes);
      const result = await parseBinaryTarget(path);
      if (result.ok) throw new Error("WASM was admitted to native opening");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "target_unavailable",
        category: "unsupported_target",
        retryable: false,
        details: {
          path: await realpath(path),
          constraint: "wasm_requires_static_inspection",
          related_operations: ["inspect_wasm_artifact"],
        },
      });
      expect(projected.remediation.action).toContain("REA_WABT_BIN_DIRECTORY");
      expect(projected.remediation.action).toContain(WABT_RELEASE_LINE);
      expect(await systemDoctorHost().inspectTarget(path)).toMatchObject({
        ok: false,
        classification: "unsupported_target",
        details: { constraint: "wasm_requires_static_inspection" },
        remediation: projected.remediation.action,
      });
    },
  );

  it.each([
    [0, 0x61, 0x73, 0x6d],
    [0, 0x61, 0x73, 0x6d, 2, 0, 0, 0],
    [1, 2, 3, 4, 5, 6, 7, 8],
  ])(
    "does not infer supported WASM encoding from a suffix or incomplete header",
    async (...bytes) => {
      const directory = await createTestTempDirectory("rea-wasm-unknown-");
      const path = join(directory, "module.wasm");
      await writeFile(path, Buffer.from(bytes));
      const result = await parseBinaryTarget(path);
      if (result.ok) throw new Error("unknown header was admitted");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        category: "unsupported_target",
        retryable: false,
        details: { constraint: "file_format_rejected" },
      });
      expect(projected.details).not.toHaveProperty("related_operations");
    },
  );

  it("preserves an explicit raw-binary selection even when the bytes have a WASM header", async () => {
    const directory = await createTestTempDirectory("rea-wasm-explicit-raw-");
    const path = join(directory, "module.wasm");
    await writeFile(path, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    expect(
      await parseBinaryTarget(path, {
        loadSelection: rawX86At("0x001000"),
      }),
    ).toMatchObject({
      ok: true,
      value: {
        path: await realpath(path),
        format: "raw-binary",
        architecture: "x86",
        rawLoad: rawLoadAtEntry("0x001000"),
      },
    });
  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "preserves a real filesystem permission denial",
    async () => {
      const directory = await createTestTempDirectory("rea-target-denied-");
      const path = join(directory, "index.js");
      await writeFile(path, "export const answer = 42;");
      await chmod(path, 0o000);
      try {
        const result = await parseBinaryTarget(path);
        if (result.ok) throw new Error("unreadable target was admitted");
        const projected = projectAnalysisError(result.error);
        expect(projected).toMatchObject({
          details: { reason: expect.stringContaining("permission denied") },
          message: expect.stringContaining("permission denied"),
        });
        expect(await systemDoctorHost().inspectTarget(path)).toMatchObject({
          ok: false,
          classification: "config_drift",
          details: { reason: expect.stringContaining("permission denied") },
        });
      } finally {
        await chmod(path, 0o600);
      }
    },
  );
});

describe("raw-binary load rejection diagnostics", () => {
  const rawBinaryRejection = async (
    options: Parameters<typeof parseBinaryTarget>[1],
    bytes = Buffer.alloc(64),
  ) => {
    const directory = await createTestTempDirectory("rea-raw-load-");
    const path = join(directory, "image.bin");
    await writeFile(path, bytes);
    const result = await parseBinaryTarget(path, options);
    if (result.ok) throw new Error("invalid raw-binary load was admitted");
    return projectAnalysisError(result.error);
  };

  it("projects a misaligned arm entry as caller input without path advice", async () => {
    const projected = await rawBinaryRejection({
      loadSelection: {
        format: "raw-binary",
        architecture: "arm",
        entryPoint: "0x1",
      },
    });
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      details: {
        reason: expect.stringMatching(
          /raw-binary.*arm.*entry_point.*0x1.*4.byte.*align/i,
        ),
        constraint: "load_selection_rejected",
        related_parameters: RAW_LOAD_PARAMETERS,
      },
    });
  });

  it("projects an x86 entry beyond the address width as caller input", async () => {
    const projected = await rawBinaryRejection({
      loadSelection: {
        format: "raw-binary",
        architecture: "x86",
        entryPoint: "0xffffffffff",
      },
    });
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        constraint: "load_selection_rejected",
        related_parameters: RAW_LOAD_PARAMETERS,
      },
    });
    expect(projected.message).toContain("x86 address width");
  });

  it("projects architecture and entry without raw-binary format as caller input", async () => {
    const projected = await rawBinaryRejection({
      loadSelection: { architecture: "arm", entryPoint: "0x0" },
    });
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      message: expect.stringMatching(
        /architecture.*entry_point.*format=raw-binary/i,
      ),
      details: { constraint: "load_selection_rejected" },
    });
  });

  it("keeps an empty raw-binary file a target refusal", async () => {
    const projected = await rawBinaryRejection(
      {
        loadSelection: {
          format: "raw-binary",
          architecture: "arm",
          entryPoint: "0x8000000",
        },
      },
      Buffer.alloc(0),
    );
    expect(projected).toMatchObject({
      code: "target_unavailable",
      category: "unsupported_target",
      details: {
        reason: "raw-binary requires at least one file byte",
        constraint: "file_format_rejected",
      },
    });
  });

  it("projects the raw-binary target-kind pairing as caller input", async () => {
    const projected = await rawBinaryRejection({
      loadSelection: {
        format: "raw-binary",
        architecture: "x86",
        entryPoint: "0x1000",
      },
      targetKind: "database",
    });
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        reason: "raw-binary format requires an executable target kind",
        constraint: "load_selection_rejected",
      },
    });
  });

  it("projects the DOS COM target-kind pairing as caller input too", async () => {
    const projected = await rawBinaryRejection({
      loadSelection: { format: "dos-com" },
      targetKind: "database",
    });
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        reason: "DOS COM format requires an executable target kind",
        constraint: "load_selection_rejected",
      },
    });
  });
});

describe("component route diagnostics", () => {
  it("routes a WebAssembly component header to the in-process component decoder", async () => {
    const directory = await createTestTempDirectory(
      "rea-wasm-component-target-",
    );
    const path = join(directory, "component.wasm");
    await writeFile(path, Buffer.from([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0]));
    const result = await parseBinaryTarget(path);
    if (result.ok)
      throw new Error("A component was admitted to native opening");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "target_unavailable",
      category: "unsupported_target",
      retryable: false,
      details: {
        path: await realpath(path),
        constraint: "wasm_component_requires_static_inspection",
      },
    });
    expect(projected.message).toContain("in-process component decoder");
    expect(projected.remediation.action).toContain("inspect_wasm_component");
    expect(projected.remediation.action).not.toContain(
      "REA_WABT_BIN_DIRECTORY",
    );
    expect(await systemDoctorHost().inspectTarget?.(path)).toMatchObject({
      ok: false,
      classification: "unsupported_target",
      details: { constraint: "wasm_component_requires_static_inspection" },
      remediation: projected.remediation.action,
    });
  });
});

describe("debug companion admission diagnostics", () => {
  it.each([
    {
      formatHint: "raw-binary" as const,
      extra: { architecture: "arm64" as const, entryPoint: "0x100000000" },
    },
    { formatHint: "dos-com" as const, extra: {} },
    { formatHint: "gamecube-dol" as const, extra: {} },
    { formatHint: "esp-flash-image" as const, extra: {} },
  ])(
    "rejects dsym_path paired with explicit formatHint=$formatHint",
    async ({ formatHint, extra }) => {
      const directory = await createTestTempDirectory("rea-dsym-pairing-");
      const path = join(directory, "image.bin");
      const dsymPath = join(directory, "image.dSYM");
      await writeFile(path, Buffer.alloc(64));
      const result = await parseBinaryTarget(path, {
        loadSelection: { format: formatHint, ...extra },
        dsymPath,
      });
      if (result.ok) throw new Error(`dsym with ${formatHint} was admitted`);
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        details: {
          path,
          constraint: "debug_companion_rejected",
          diagnostics: {
            dsym_path: dsymPath,
            format_hint: formatHint,
            rejection: "explicit_format_hint",
          },
        },
      });
    },
  );

  it("rejects dsym_path on an artifact target instead of discarding it", async () => {
    const directory = await createTestTempDirectory("rea-dsym-artifact-");
    const path = join(directory, "bundle.zip");
    const dsymPath = join(directory, "bundle.dSYM");
    await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
    const result = await parseBinaryTarget(path, {
      dsymPath,
    });
    if (result.ok) throw new Error("dsym on a zip target was admitted");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        path,
        constraint: "debug_companion_rejected",
        diagnostics: {
          dsym_path: dsymPath,
          target_format: "zip",
          rejection: "non_macho_target",
        },
      },
    });
  });

  it("rejects dsym_path on a trailing-ZIP archive target instead of discarding it", async () => {
    const directory = await createTestTempDirectory("rea-dsym-zip-tail-");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("a.txt", new TextReader("hello\n"));
    const zip = Buffer.from(await writer.close());
    const path = join(directory, "selfextractor.tool");
    const dsymPath = join(directory, "selfextractor.dSYM");
    await writeFile(
      path,
      Buffer.concat([Buffer.from("#!/bin/sh\nexit 0\n"), zip]),
    );
    const result = await parseBinaryTarget(path, {
      dsymPath,
    });
    if (result.ok)
      throw new Error("dsym with a trailing-ZIP archive was admitted");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        path,
        constraint: "debug_companion_rejected",
        diagnostics: {
          dsym_path: dsymPath,
          target_kind: "archive",
          target_format: "zip",
          rejection: "trailing_zip_archive",
        },
      },
    });
  });

  it("accepts .dSYM paths with trailing slash or dot segments and rejects non-.dSYM directory names", async () => {
    const directory = await createTestTempDirectory("rea-dsym-naming-");
    const target = join(directory, "pair");
    await writeFile(target, thinUuidMacho());
    const validBundle = join(directory, "selected.dSYM");
    await mkdir(join(validBundle, "Contents", "Resources", "DWARF"), {
      recursive: true,
    });
    await writeFile(
      join(validBundle, "Contents", "Resources", "DWARF", "pair"),
      thinUuidMacho(),
    );
    for (const candidate of [`${validBundle}/`, `${validBundle}/.`]) {
      const admitted = await parseBinaryTarget(target, { dsymPath: candidate });
      expect(admitted).toMatchObject({
        ok: true,
        value: {
          format: "mach-o",
          debugCompanion: {
            sourcePath: candidate,
            uuid: "11111111-2222-3333-4444-555555555555",
          },
        },
      });
    }
    const nonDsymDir = join(directory, "pair-nosuffix");
    await mkdir(join(nonDsymDir, "Contents", "Resources", "DWARF"), {
      recursive: true,
    });
    await writeFile(
      join(nonDsymDir, "Contents", "Resources", "DWARF", "pair"),
      thinUuidMacho(),
    );
    const rejected = await parseBinaryTarget(target, { dsymPath: nonDsymDir });
    if (rejected.ok) throw new Error("non-.dSYM directory was admitted");
    expect(projectAnalysisError(rejected.error)).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        path: target,
        constraint: "debug_companion_rejected",
        reason: `dsym_path is not a .dSYM bundle directory: ${nonDsymDir}`,
        diagnostics: {
          dsym_path: nonDsymDir,
          rejection: "not_dsym_bundle",
        },
      },
    });
  });
});

describe("debug companion database rejection", () => {
  it.each([
    { name: "saved.hop", bytes: Buffer.from("hopper-placeholder") },
    { name: "saved.i64", bytes: Buffer.from("IDA2\x00\x00\x00\x00") },
  ])(
    "rejects dsym_path on an analysis database ($name) instead of discarding it",
    async ({ name, bytes }) => {
      const directory = await createTestTempDirectory("rea-dsym-database-");
      const path = join(directory, name);
      const dsymPath = join(directory, `${name}.dSYM`);
      await writeFile(path, bytes);
      const result = await parseBinaryTarget(path, { dsymPath });
      if (result.ok) throw new Error(`dsym on ${name} was admitted`);
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        details: {
          path,
          constraint: "debug_companion_rejected",
          diagnostics: {
            dsym_path: dsymPath,
            target_kind: "database",
            target_format: "analysis-database",
            rejection: "non_macho_target",
          },
        },
      });
    },
  );
});

describe("debug companion fixture admission", () => {
  it.skipIf(!onDarwin)(
    "admits a matching dSYM with its UUID and member digest",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-admit-");
      const binary = await compilePairFixture(directory, "pair");
      const result = await parseBinaryTarget(binary, {
        dsymPath: `${binary}.dSYM`,
      });
      if (!result.ok)
        throw new Error(
          `matching dSYM was rejected: ${JSON.stringify(projectAnalysisError(result.error))}`,
        );
      expect(
        result.value.format === "mach-o" ||
          result.value.format === "mach-o-universal",
      ).toBe(true);
      const companion =
        result.value.format === "mach-o" ||
        result.value.format === "mach-o-universal"
          ? result.value.debugCompanion
          : undefined;
      expect(companion).toMatchObject({
        sourcePath: `${binary}.dSYM`,
        uuid: expect.stringMatching(
          /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u,
        ),
        memberSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      expect(companion?.memberPath).toContain(
        join("Contents", "Resources", "DWARF"),
      );
      expect(binaryTargetSummary(result.value)).toMatchObject({
        debug_companion: {
          source_path: `${binary}.dSYM`,
          uuid: companion?.uuid,
          member_sha256: companion?.memberSha256,
        },
      });
    },
  );

  it.skipIf(!onDarwin)(
    "skips a non-Mach-O DWARF member such as .DS_Store during admission",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-junk-");
      const binary = await compilePairFixture(directory, "pair");
      await writeFile(
        join(`${binary}.dSYM`, "Contents", "Resources", "DWARF", ".DS_Store"),
        Buffer.alloc(64),
      );
      const result = await parseBinaryTarget(binary, {
        dsymPath: `${binary}.dSYM`,
      });
      if (!result.ok)
        throw new Error(
          `bundle with a junk member was rejected: ${JSON.stringify(projectAnalysisError(result.error))}`,
        );
      expect(
        result.value.format === "mach-o" ||
          result.value.format === "mach-o-universal",
      ).toBe(true);
    },
  );
});

describe("debug companion resource limits and mismatch", () => {
  it.skipIf(!onDarwin)(
    "rejects a DWARF directory with too many entries",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-count-");
      const binary = await compilePairFixture(directory, "pair");
      const dwarfDirectory = join(
        `${binary}.dSYM`,
        "Contents",
        "Resources",
        "DWARF",
      );
      for (let index = 0; index < 16; index += 1)
        await writeFile(
          join(dwarfDirectory, `extra-${String(index)}`),
          Buffer.alloc(16),
        );
      const result = await parseBinaryTarget(binary, {
        dsymPath: `${binary}.dSYM`,
      });
      if (result.ok) throw new Error("oversized member count was admitted");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        remediation: {
          action: expect.stringContaining("no runtime override"),
        },
        details: {
          path: binary,
          constraint: "debug_companion_rejected",
          reason: expect.stringContaining(
            "more than 16 DWARF directory entries",
          ),
          diagnostics: {
            limit: "dsym_dwarf_directory_entries",
            maximum_entries: 16,
            runtime_override: false,
          },
        },
      });
    },
  );

  it.skipIf(!onDarwin)(
    "rejects an oversized DWARF member before hashing or staging it",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-size-");
      const binary = await compilePairFixture(directory, "pair");
      const dwarfDirectory = join(
        `${binary}.dSYM`,
        "Contents",
        "Resources",
        "DWARF",
      );
      const huge = join(dwarfDirectory, "pair");
      const truncate = (await import("node:fs/promises")).truncate;
      await truncate(huge, 1024 * 1024 * 1024 + 1);
      const result = await parseBinaryTarget(binary, {
        dsymPath: `${binary}.dSYM`,
      });
      if (result.ok) throw new Error("oversized member was admitted");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        remediation: {
          action: expect.stringContaining("no runtime override"),
        },
        details: {
          path: binary,
          constraint: "debug_companion_rejected",
          reason: expect.stringContaining("exceeds the supported size"),
          diagnostics: {
            limit: "dsym_member_size_bytes",
            maximum_bytes: 1024 * 1024 * 1024,
            observed_bytes: 1024 * 1024 * 1024 + 1,
            member_path: huge,
            runtime_override: false,
          },
        },
      });
    },
  );

  it("rejects distinct matching DWARF members that exceed the 1 GiB aggregate digest budget while deduplicating hard links", async () => {
    const directory = await createTestTempDirectory("rea-dsym-agg-budget-");
    const target = join(directory, "pair");
    await writeFile(target, thinUuidMacho());
    const dsymPath = join(directory, "pair.dSYM");
    const dwarfDirectory = join(dsymPath, "Contents", "Resources", "DWARF");
    await mkdir(dwarfDirectory, { recursive: true });
    const first = join(dwarfDirectory, "a-first");
    await writeFile(first, thinUuidMacho());
    const { link, open, unlink } = await import("node:fs/promises");
    const hardlink = join(dwarfDirectory, "b-hardlink");
    await link(first, hardlink);
    expect(await parseBinaryTarget(target, { dsymPath })).toMatchObject({
      ok: true,
    });
    await unlink(hardlink);

    const second = join(dwarfDirectory, "b-second");
    await writeFile(second, thinUuidMacho());
    const handle = await open(second, "r+");
    try {
      await handle.truncate(1024 * 1024 * 1024);
    } finally {
      await handle.close();
    }
    const rejected = await parseBinaryTarget(target, { dsymPath });
    if (rejected.ok)
      throw new Error("aggregate digest budget overflow was admitted");
    expect(projectAnalysisError(rejected.error)).toMatchObject({
      code: "invalid_request",
      remediation: {
        action: expect.stringContaining("no runtime override"),
      },
      details: {
        path: target,
        constraint: "debug_companion_rejected",
        reason: expect.stringContaining("exceed the aggregate digest budget"),
        diagnostics: {
          limit: "dsym_aggregate_digest_bytes",
          maximum_bytes: 1024 * 1024 * 1024,
          runtime_override: false,
        },
      },
    });
  });
});

describe("debug companion UUID mismatch", () => {
  it.skipIf(!onDarwin)(
    "rejects a mismatched dSYM as caller input with structured UUID mismatch facts",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-mismatch-");
      const pair = await compilePairFixture(directory, "pair");
      const other = await compilePairFixture(directory, "other");
      const result = await parseBinaryTarget(pair, {
        dsymPath: `${other}.dSYM`,
      });
      if (result.ok) throw new Error("mismatched dSYM was admitted");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        details: {
          path: pair,
          constraint: "debug_companion_rejected",
          diagnostics: {
            dsym_path: `${other}.dSYM`,
            target_uuid: expect.stringMatching(
              /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u,
            ),
            rejection: "uuid_mismatch",
          },
        },
      });
    },
  );
});

describe("debug companion universal slice selection", () => {
  it("honors a UUID-less first slice over a UUID-bearing same-family sibling", async () => {
    const directory = await createTestTempDirectory("rea-dsym-nouuid-");
    const target = join(directory, "target.macho");
    const filler = Buffer.alloc(28 + 8);
    filler.writeUInt32LE(0xfeedface, 0);
    filler.writeUInt32LE(0x01000007, 4);
    filler.writeUInt32LE(3, 8);
    filler.writeUInt32LE(1, 16);
    filler.writeUInt32LE(8, 20);
    filler.writeUInt32LE(0x29, 28);
    filler.writeUInt32LE(8, 32);
    const siblingUuid = "55555555-5555-5555-5555-555555555555";
    const siblingBytes = Buffer.alloc(28 + 24);
    siblingBytes.writeUInt32LE(0xfeedface, 0);
    siblingBytes.writeUInt32LE(0x01000007, 4);
    siblingBytes.writeUInt32LE(8, 8);
    siblingBytes.writeUInt32LE(1, 16);
    siblingBytes.writeUInt32LE(24, 20);
    siblingBytes.writeUInt32LE(0x1b, 28);
    siblingBytes.writeUInt32LE(24, 32);
    Buffer.from(siblingUuid.replace(/-/gu, ""), "hex").copy(siblingBytes, 36);
    const headerSize = 8 + 2 * 20;
    const container = Buffer.alloc(
      headerSize + filler.length + siblingBytes.length,
    );
    container.writeUInt32BE(0xcafebabe, 0);
    container.writeUInt32BE(2, 4);
    container.writeInt32BE(0x01000007, 8);
    container.writeInt32BE(3, 8 + 4);
    container.writeUInt32BE(headerSize, 8 + 8);
    container.writeUInt32BE(filler.length, 8 + 12);
    container.writeInt32BE(0x01000007, 8 + 20);
    container.writeInt32BE(8, 8 + 20 + 4);
    container.writeUInt32BE(headerSize + filler.length, 8 + 20 + 8);
    container.writeUInt32BE(siblingBytes.length, 8 + 20 + 12);
    filler.copy(container, headerSize);
    siblingBytes.copy(container, headerSize + filler.length);
    await writeFile(target, container);
    const { readMachoFileUuidEntries } =
      await import("../../../src/application/DebugCompanionAdmission.js");
    const { mkdir, open } = await import("node:fs/promises");
    const handle = await open(target, "r");
    try {
      const entries = await readMachoFileUuidEntries(handle, container.length);
      expect(entries).toMatchObject({
        ok: true,
        value: [
          { cpuType: 0x01000007, cpuSubtypeBase: 3, uuid: null },
          { cpuType: 0x01000007, cpuSubtypeBase: 8, uuid: siblingUuid },
        ],
      });
    } finally {
      await handle.close();
    }
    const bundle = join(directory, "sibling-only.dSYM");
    const dwarfDirectory = join(bundle, "Contents", "Resources", "DWARF");
    await mkdir(dwarfDirectory, { recursive: true });
    await writeFile(join(dwarfDirectory, "member"), siblingBytes);
    const result = await parseBinaryTarget(target, {
      dsymPath: bundle,
      hostArchitecture: "x64",
    });
    if (result.ok) throw new Error("uuid-less target admitted a companion");
    expect(projectAnalysisError(result.error).details).toMatchObject({
      path: target,
      constraint: "debug_companion_rejected",
      diagnostics: {
        dsym_path: bundle,
        architecture: "x86_64",
        rejection: "target_uuid_absent",
      },
    });
  });
  it.skipIf(!onDarwin || process.arch !== "arm64")(
    "rejects a companion that matches only the unselected universal slice",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-universal-");
      const source = join(directory, "universal.c");
      await writeFile(
        source,
        '#include <stdio.h>\ntypedef struct { int a; int b; } Pair;\n__attribute__((noinline)) int pair_sum(Pair p) { return p.a + p.b; }\nint main(void) { Pair p = {19, 23}; printf("%d\\n", pair_sum(p)); return 0; }\n',
      );
      const object = join(directory, "universal.o");
      const binary = join(directory, "universal");
      const archFlags = ["-arch", "arm64", "-arch", "x86_64"];
      await execFileAsync("/usr/bin/xcrun", [
        "clang",
        "-O0",
        "-g",
        "-c",
        source,
        "-o",
        object,
        ...archFlags,
      ]);
      await execFileAsync("/usr/bin/xcrun", [
        "clang",
        object,
        "-o",
        binary,
        ...archFlags,
      ]);
      await execFileAsync("/usr/bin/xcrun", [
        "dsymutil",
        binary,
        "-o",
        `${binary}.dSYM`,
      ]);
      const member = `${binary}.dSYM/Contents/Resources/DWARF/universal`;
      const x86Only = join(directory, "x86-only.dSYM");
      await execFileAsync("mkdir", [
        "-p",
        `${x86Only}/Contents/Resources/DWARF`,
      ]);
      await execFileAsync("/usr/bin/xcrun", [
        "lipo",
        "-thin",
        "x86_64",
        member,
        "-output",
        `${x86Only}/Contents/Resources/DWARF/universal`,
      ]);
      const result = await parseBinaryTarget(binary, { dsymPath: x86Only });
      if (result.ok) throw new Error("unselected-slice companion was admitted");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        details: {
          path: binary,
          constraint: "debug_companion_rejected",
          diagnostics: {
            dsym_path: x86Only,
            architecture: "arm64",
            target_uuid: expect.stringMatching(
              /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u,
            ),
            rejection: "uuid_mismatch",
          },
        },
      });
    },
  );
});

it("rejects duplicate host-CPU base subtypes through parseBinaryTarget even when the first slice matches", async () => {
  const directory = await createTestTempDirectory("rea-dsym-dup-host-");
  const target = join(directory, "dup-x64.macho");
  const firstUuid = "11111111-2222-3333-4444-555555555555";
  const secondUuid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
  const makeThinX64 = (cpuSubtype: number, uuid: string): Buffer => {
    const bytes = Buffer.alloc(32 + 24);
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(0x01000007, 4);
    bytes.writeUInt32LE(cpuSubtype >>> 0, 8);
    bytes.writeUInt32LE(2, 12);
    bytes.writeUInt32LE(1, 16);
    bytes.writeUInt32LE(24, 20);
    bytes.writeUInt32LE(0x1b, 32);
    bytes.writeUInt32LE(24, 36);
    Buffer.from(uuid.replace(/-/gu, ""), "hex").copy(bytes, 40);
    return bytes;
  };
  const firstSlice = makeThinX64(3, firstUuid);
  const secondSlice = makeThinX64(0x80000003, secondUuid);
  const container = Buffer.alloc(4096 * 3);
  container.writeUInt32BE(0xcafebabe, 0);
  container.writeUInt32BE(2, 4);
  container.writeUInt32BE(0x01000007, 8);
  container.writeUInt32BE(3, 8 + 4);
  container.writeUInt32BE(4096, 8 + 8);
  container.writeUInt32BE(firstSlice.length, 8 + 12);
  container.writeUInt32BE(12, 8 + 16);
  container.writeUInt32BE(0x01000007, 8 + 20);
  container.writeUInt32BE(0x80000003, 8 + 20 + 4);
  container.writeUInt32BE(8192, 8 + 20 + 8);
  container.writeUInt32BE(secondSlice.length, 8 + 20 + 12);
  container.writeUInt32BE(12, 8 + 20 + 16);
  firstSlice.copy(container, 4096);
  secondSlice.copy(container, 8192);
  await writeFile(target, container);

  const { mkdir } = await import("node:fs/promises");
  const bundle = join(directory, "first-slice.dSYM");
  const dwarfDirectory = join(bundle, "Contents", "Resources", "DWARF");
  await mkdir(dwarfDirectory, { recursive: true });
  await writeFile(join(dwarfDirectory, "member"), firstSlice);

  const withoutCompanion = await parseBinaryTarget(target, {
    hostArchitecture: "x64",
  });
  expect(withoutCompanion).toMatchObject({
    ok: true,
    value: {
      format: "mach-o-universal",
      architecture: "x86_64",
      universalSlice: { offset: 4096, size: firstSlice.length },
    },
  });

  const withCompanion = await parseBinaryTarget(target, {
    dsymPath: bundle,
    hostArchitecture: "x64",
  });
  if (withCompanion.ok)
    throw new Error("duplicate host-CPU FAT target admitted a companion");
  expect(projectAnalysisError(withCompanion.error)).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: {
      path: target,
      constraint: "debug_companion_rejected",
      diagnostics: {
        dsym_path: bundle,
        architecture: "x86_64",
        rejection: "ambiguous_target_slice",
      },
    },
  });
});

describe("debug companion slice selection", () => {
  it.skipIf(!onDarwin)(
    "admits only the first slice of a CPU family, not a same-family sibling",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-sibling-");
      const source = join(directory, "sibling.c");
      await writeFile(
        source,
        [
          "#include <stdio.h>",
          "__attribute__((noinline)) int twice(int x) { return x * 2; }",
          'int main(void) { printf("%d\\n", twice(21)); return 0; }',
          "",
        ].join("\n"),
      );
      const object = join(directory, "sibling.o");
      const binary = join(directory, "sibling");
      await execFileAsync("/usr/bin/xcrun", [
        "clang",
        "-O0",
        "-g",
        "-c",
        source,
        "-o",
        object,
        "-arch",
        "x86_64",
        "-arch",
        "x86_64h",
      ]);
      await execFileAsync("/usr/bin/xcrun", [
        "clang",
        object,
        "-o",
        binary,
        "-arch",
        "x86_64",
        "-arch",
        "x86_64h",
      ]);
      await execFileAsync("/usr/bin/xcrun", [
        "dsymutil",
        binary,
        "-o",
        `${binary}.dSYM`,
      ]);
      const member = `${binary}.dSYM/Contents/Resources/DWARF/sibling`;
      const siblingOnly = join(directory, "sibling-only.dSYM");
      await execFileAsync("mkdir", [
        "-p",
        `${siblingOnly}/Contents/Resources/DWARF`,
      ]);
      await execFileAsync("/usr/bin/xcrun", [
        "lipo",
        "-thin",
        "x86_64h",
        member,
        "-output",
        `${siblingOnly}/Contents/Resources/DWARF/sibling`,
      ]);
      const result = await parseBinaryTarget(binary, {
        dsymPath: siblingOnly,
        hostArchitecture: "x64",
      });
      if (result.ok)
        throw new Error("same-family sibling companion was admitted");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "invalid_request",
        details: {
          path: binary,
          constraint: "debug_companion_rejected",
          diagnostics: {
            dsym_path: siblingOnly,
            architecture: "x86_64",
            target_uuid: expect.stringMatching(
              /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u,
            ),
            rejection: "uuid_mismatch",
          },
        },
      });
    },
  );

  it("admits a watchOS arm64_32 companion by its own cputype", async () => {
    const directory = await createTestTempDirectory("rea-dsym-arm6432-");
    const uuid = "0123456789abcdef0123456789abcdef";
    const thinArm64_32 = (): Buffer => {
      const bytes = Buffer.alloc(28 + 24);
      bytes.writeUInt32LE(0xfeedface, 0);
      bytes.writeInt32LE(0x0200000c, 4);
      bytes.writeUInt32LE(1, 16);
      bytes.writeUInt32LE(24, 20);
      bytes.writeUInt32LE(0x1b, 28);
      bytes.writeUInt32LE(24, 32);
      Buffer.from(uuid, "hex").copy(bytes, 36);
      return bytes;
    };
    const target = join(directory, "watch.macho");
    await writeFile(target, thinArm64_32());
    const bundle = join(directory, "watch.dSYM");
    await mkdir(`${bundle}/Contents/Resources/DWARF`, { recursive: true });
    await writeFile(`${bundle}/Contents/Resources/DWARF/watch`, thinArm64_32());
    const result = await parseBinaryTarget(target, { dsymPath: bundle });
    if (!result.ok) {
      throw new Error(
        `arm64_32 companion was rejected: ${JSON.stringify(result.error)}`,
      );
    }
    expect(result.value).toMatchObject({
      format: "mach-o",
      architecture: "arm64_32",
      debugCompanion: { uuid: "01234567-89AB-CDEF-0123-456789ABCDEF" },
    });
  });
});

describe("caller-selected and inferred target interpretation", () => {
  it.each(["archive.hop", "archive.HOP"])(
    "preserves inferred database routing for ZIP content named %s",
    async (name) => {
      const directory = await createTestTempDirectory("rea-zip-database-");
      const bytes = Buffer.alloc(22);
      bytes.writeUInt32LE(0x06054b50, 0);
      const zipPath = join(directory, "archive.zip");
      const databasePath = join(directory, name);
      await writeFile(zipPath, bytes);
      await writeFile(databasePath, bytes);
      expect(await parseBinaryTarget(zipPath)).toMatchObject({
        ok: true,
        value: { kind: "archive", format: "zip" },
      });
      expect(await parseBinaryTarget(databasePath)).toMatchObject({
        ok: true,
        value: { kind: "database", format: "analysis-database" },
      });
      expect((await readFile(databasePath)).equals(bytes)).toBe(true);
    },
  );

  it("preserves explicit DOS COM interpretation for bytes with a WASM header", async () => {
    const directory = await createTestTempDirectory("rea-wasm-explicit-com-");
    const path = join(directory, "module.hop");
    await writeFile(path, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    expect(
      await parseBinaryTarget(path, { loadSelection: { format: "dos-com" } }),
    ).toMatchObject({
      ok: true,
      value: { kind: "executable", format: "dos-com", architecture: "x86" },
    });
  });
  it.each(["module.wasm", "misleading.hop"])(
    "preserves explicitly selected database routing for %s",
    async (name) => {
      const directory = await createTestTempDirectory(
        "rea-wasm-explicit-database-",
      );
      const path = join(directory, name);
      await writeFile(path, Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
      expect(
        await parseBinaryTarget(path, { targetKind: "database" }),
      ).toMatchObject({
        ok: true,
        value: { kind: "database", format: "analysis-database" },
      });
    },
  );

  it.each(["ordinary.hop", "ordinary.HOP"])(
    "retains automatic database routing for non-WASM %s",
    async (name) => {
      const directory = await createTestTempDirectory("rea-ordinary-database-");
      const path = join(directory, name);
      await writeFile(path, "existing database content");
      expect(await parseBinaryTarget(path)).toMatchObject({
        ok: true,
        value: { kind: "database", format: "analysis-database" },
      });
    },
  );

  it.each(["installer.hop", "installer.HOP"])(
    "routes ISO 9660 content named %s as an archive unless a database is selected",
    async (name) => {
      const directory = await createTestTempDirectory("rea-iso9660-database-");
      const path = join(directory, name);
      await writeFile(path, buildIso9660Image().bytes);
      expect(await parseBinaryTarget(path)).toMatchObject({
        ok: true,
        value: { kind: "archive", format: "iso9660" },
      });
      expect(
        await parseBinaryTarget(path, { targetKind: "database" }),
      ).toMatchObject({
        ok: true,
        value: { kind: "database", format: "analysis-database" },
      });
    },
  );
});
