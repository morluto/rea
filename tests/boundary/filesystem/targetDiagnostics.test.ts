import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  readFile,
  realpath,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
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

vi.mock(
  import("../../../src/contracts/catalog/defaultCatalogIdentity.js"),
  () =>
    import("../../../src/contracts/catalog/defaultCatalogIdentity.fixture.js"),
);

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

const GIBIBYTE = 1024 * 1024 * 1024;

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

  it.each<[string, Parameters<typeof parseBinaryTarget>[1], RegExp, object]>([
    [
      "a misaligned arm entry",
      {
        loadSelection: {
          format: "raw-binary",
          architecture: "arm",
          entryPoint: "0x1",
        },
      },
      /raw-binary.*arm.*entry_point.*0x1.*4.byte.*align/iu,
      { related_parameters: RAW_LOAD_PARAMETERS },
    ],
    [
      "an x86 entry beyond the address width",
      { loadSelection: rawX86At("0xffffffffff") },
      /x86 address width/u,
      { related_parameters: RAW_LOAD_PARAMETERS },
    ],
    [
      "architecture and entry without raw-binary format",
      { loadSelection: { architecture: "arm", entryPoint: "0x0" } },
      /architecture.*entry_point.*format=raw-binary/iu,
      {},
    ],
    [
      "a raw binary selected as a database",
      { loadSelection: rawX86At("0x1000"), targetKind: "database" },
      /raw-binary format requires an executable target kind/u,
      {},
    ],
    [
      "a DOS COM image selected as a database",
      { loadSelection: { format: "dos-com" }, targetKind: "database" },
      /DOS COM format requires an executable target kind/u,
      {},
    ],
  ])(
    "projects %s as caller input without path advice",
    async (_, options, reason, details) => {
      expect(await rawBinaryRejection(options)).toMatchObject({
        code: "invalid_request",
        category: "invalid_input",
        retryable: false,
        message: expect.stringMatching(reason),
        details: { constraint: "load_selection_rejected", ...details },
      });
    },
  );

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
});

const X86_64 = 0x01000007;
const ARM64 = 0x0100000c;
const UUID = "11111111-2222-3333-4444-555555555555";
const OTHER_UUID = "66666666-7777-8888-9999-AAAAAAAAAAAA";

const thinMacho = (
  uuid: string | null = UUID,
  cpuType = X86_64,
  cpuSubtype = 3,
): Buffer => {
  const wide = cpuType !== 0x0200000c;
  const header = wide ? 32 : 28;
  const bytes = Buffer.alloc(header + 24);
  bytes.writeUInt32LE(wide ? 0xfeedfacf : 0xfeedface, 0);
  bytes.writeUInt32LE(cpuType, 4);
  bytes.writeUInt32LE(cpuSubtype, 8);
  bytes.writeUInt32LE(2, 12);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(24, 20);
  bytes.writeUInt32LE(uuid === null ? 0x29 : 0x1b, header);
  bytes.writeUInt32LE(24, header + 4);
  if (uuid !== null)
    Buffer.from(uuid.replaceAll("-", ""), "hex").copy(bytes, header + 8);
  return bytes;
};

const universalMacho = (...slices: readonly Buffer[]): Buffer => {
  const container = Buffer.alloc(4096 * (slices.length + 1));
  container.writeUInt32BE(0xcafebabe, 0);
  container.writeUInt32BE(slices.length, 4);
  for (const [index, slice] of slices.entries()) {
    const entry = 8 + index * 20;
    const offset = 4096 * (index + 1);
    container.writeUInt32BE(slice.readUInt32LE(4), entry);
    container.writeUInt32BE(slice.readUInt32LE(8), entry + 4);
    container.writeUInt32BE(offset, entry + 8);
    container.writeUInt32BE(slice.length, entry + 12);
    container.writeUInt32BE(12, entry + 16);
    slice.copy(container, offset);
  }
  return container;
};

const companionPair = async (
  target: Uint8Array,
  members: Readonly<Record<string, Uint8Array>> = {},
  names: { readonly target?: string; readonly bundle?: string } = {},
) => {
  const directory = await createTestTempDirectory("rea-dsym-");
  const path = join(directory, names.target ?? "pair");
  const dsymPath = join(directory, names.bundle ?? "pair.dSYM");
  const dwarf = join(dsymPath, "Contents", "Resources", "DWARF");
  await writeFile(path, target);
  await mkdir(dwarf, { recursive: true });
  for (const [name, bytes] of Object.entries(members))
    await writeFile(join(dwarf, name), bytes);
  return { path, dsymPath, dwarf };
};

const companionRejection = async (
  { path, dsymPath }: { readonly path: string; readonly dsymPath: string },
  options: Parameters<typeof parseBinaryTarget>[1] = {},
) => {
  const result = await parseBinaryTarget(path, { ...options, dsymPath });
  if (result.ok) throw new Error("debug companion was admitted");
  const projected = projectAnalysisError(result.error);
  expect(projected).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    details: { path, constraint: "debug_companion_rejected" },
  });
  return projected;
};

const trailingZip = async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("a.txt", new TextReader("hello\n"));
  return Buffer.concat([
    Buffer.from("#!/bin/sh\nexit 0\n"),
    await writer.close(),
  ]);
};

describe("debug companion admission diagnostics", () => {
  it.each<{
    readonly name: string;
    readonly bytes: () => Uint8Array | Promise<Uint8Array>;
    readonly loadSelection?: NonNullable<
      Parameters<typeof parseBinaryTarget>[1]
    >["loadSelection"];
    readonly diagnostics: object;
  }>([
    {
      name: "raw.bin",
      bytes: () => Buffer.alloc(64),
      loadSelection: {
        format: "raw-binary",
        architecture: "arm64",
        entryPoint: "0x100000000",
      },
      diagnostics: {
        format_hint: "raw-binary",
        rejection: "explicit_format_hint",
      },
    },
    ...(["dos-com", "gamecube-dol", "esp-flash-image"] as const).map(
      (format) => ({
        name: `${format}.bin`,
        bytes: () => Buffer.alloc(64),
        loadSelection: { format },
        diagnostics: { format_hint: format, rejection: "explicit_format_hint" },
      }),
    ),
    {
      name: "bundle.zip",
      bytes: () => Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]),
      diagnostics: { target_format: "zip", rejection: "non_macho_target" },
    },
    {
      name: "selfextractor.tool",
      bytes: trailingZip,
      diagnostics: {
        target_kind: "archive",
        target_format: "zip",
        rejection: "trailing_zip_archive",
      },
    },
    ...[
      { name: "saved.hop", bytes: "hopper-placeholder" },
      { name: "saved.i64", bytes: "IDA2\0\0\0\0" },
    ].map(({ name, bytes }) => ({
      name,
      bytes: () => Buffer.from(bytes),
      diagnostics: {
        target_kind: "database",
        target_format: "analysis-database",
        rejection: "non_macho_target",
      },
    })),
  ])(
    "rejects dsym_path on $name instead of discarding it",
    async ({ name, bytes, loadSelection, diagnostics }) => {
      const pair = await companionPair(await bytes(), {}, { target: name });
      const { details } = await companionRejection(
        pair,
        loadSelection === undefined ? {} : { loadSelection },
      );
      expect(details?.diagnostics).toMatchObject({
        dsym_path: pair.dsymPath,
        ...diagnostics,
      });
    },
  );

  it("accepts .dSYM paths with trailing slash or dot segments and rejects non-.dSYM directory names", async () => {
    const members = { pair: thinMacho() };
    const { path, dsymPath } = await companionPair(thinMacho(), members);
    for (const candidate of [`${dsymPath}/`, `${dsymPath}/.`])
      expect(
        await parseBinaryTarget(path, { dsymPath: candidate }),
      ).toMatchObject({
        ok: true,
        value: {
          format: "mach-o",
          debugCompanion: { sourcePath: candidate, uuid: UUID },
        },
      });
    const unnamed = await companionPair(thinMacho(), members, {
      bundle: "pair-nosuffix",
    });
    expect((await companionRejection(unnamed)).details).toMatchObject({
      reason: `dsym_path is not a .dSYM bundle directory: ${unnamed.dsymPath}`,
      diagnostics: {
        dsym_path: unnamed.dsymPath,
        rejection: "not_dsym_bundle",
      },
    });
  });
});

describe("debug companion members", () => {
  it.skipIf(!onDarwin)(
    "admits a dSYM made by the platform tools with its UUID and member digest",
    async () => {
      const directory = await createTestTempDirectory("rea-dsym-admit-");
      const binary = await compilePairFixture(directory, "pair");
      const dsymPath = `${binary}.dSYM`;
      const result = await parseBinaryTarget(binary, { dsymPath });
      if (!result.ok) throw result.error;
      const companion =
        "debugCompanion" in result.value
          ? result.value.debugCompanion
          : undefined;
      expect(companion).toMatchObject({
        sourcePath: dsymPath,
        uuid: expect.stringMatching(
          /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u,
        ),
      });
      expect(companion?.memberPath).toContain(
        join("Contents", "Resources", "DWARF"),
      );
    },
  );

  it("records the matching member beside an unreadable one", async () => {
    const member = thinMacho();
    const { path, dsymPath, dwarf } = await companionPair(thinMacho(), {
      ".DS_Store": Buffer.alloc(64),
      pair: member,
    });
    const result = await parseBinaryTarget(path, { dsymPath });
    if (!result.ok) throw result.error;
    const memberSha256 = createHash("sha256").update(member).digest("hex");
    expect(result.value).toMatchObject({
      debugCompanion: {
        sourcePath: dsymPath,
        uuid: UUID,
        memberPath: join(dwarf, "pair"),
        memberSha256,
      },
    });
    expect(binaryTargetSummary(result.value)).toMatchObject({
      debug_companion: {
        source_path: dsymPath,
        uuid: UUID,
        member_sha256: memberSha256,
      },
    });
  });

  it("rejects a DWARF directory with too many entries", async () => {
    const pair = await companionPair(thinMacho(), {
      pair: thinMacho(),
      ...Object.fromEntries(
        Array.from({ length: 16 }, (_, index) => [
          `extra-${String(index)}`,
          Buffer.alloc(16),
        ]),
      ),
    });
    expect(await companionRejection(pair)).toMatchObject({
      remediation: { action: expect.stringContaining("no runtime override") },
      details: {
        reason: expect.stringContaining("more than 16 DWARF directory entries"),
        diagnostics: {
          limit: "dsym_dwarf_directory_entries",
          maximum_entries: 16,
          runtime_override: false,
        },
      },
    });
  });

  it("rejects an oversized DWARF member before hashing or staging it", async () => {
    const pair = await companionPair(thinMacho(), { pair: thinMacho() });
    const member = join(pair.dwarf, "pair");
    await truncate(member, GIBIBYTE + 1);
    expect(await companionRejection(pair)).toMatchObject({
      remediation: { action: expect.stringContaining("no runtime override") },
      details: {
        reason: expect.stringContaining("exceeds the supported size"),
        diagnostics: {
          limit: "dsym_member_size_bytes",
          maximum_bytes: GIBIBYTE,
          observed_bytes: GIBIBYTE + 1,
          member_path: member,
          runtime_override: false,
        },
      },
    });
  });

  it("rejects distinct matching DWARF members that exceed the 1 GiB aggregate digest budget while deduplicating hard links", async () => {
    const pair = await companionPair(thinMacho(), { "a-first": thinMacho() });
    const hardlink = join(pair.dwarf, "b-hardlink");
    await link(join(pair.dwarf, "a-first"), hardlink);
    expect(
      await parseBinaryTarget(pair.path, { dsymPath: pair.dsymPath }),
    ).toMatchObject({ ok: true });
    await unlink(hardlink);

    const second = join(pair.dwarf, "b-second");
    await writeFile(second, thinMacho());
    await truncate(second, GIBIBYTE);
    expect(await companionRejection(pair)).toMatchObject({
      remediation: { action: expect.stringContaining("no runtime override") },
      details: {
        reason: expect.stringContaining("exceed the aggregate digest budget"),
        diagnostics: {
          limit: "dsym_aggregate_digest_bytes",
          maximum_bytes: GIBIBYTE,
          runtime_override: false,
        },
      },
    });
  });

  it("admits a watchOS arm64_32 companion by its own cputype", async () => {
    const image = thinMacho(UUID, 0x0200000c, 0);
    const { path, dsymPath } = await companionPair(image, { watch: image });
    expect(await parseBinaryTarget(path, { dsymPath })).toMatchObject({
      ok: true,
      value: {
        format: "mach-o",
        architecture: "arm64_32",
        debugCompanion: { uuid: UUID },
      },
    });
  });
});

describe("debug companion slice selection", () => {
  const x64 = thinMacho();
  const x64h = thinMacho(OTHER_UUID, X86_64, 8);

  it.each([
    {
      name: "another build's UUID",
      target: x64,
      member: thinMacho(OTHER_UUID),
      diagnostics: { target_uuid: UUID, rejection: "uuid_mismatch" },
    },
    {
      name: "only the unselected architecture",
      target: universalMacho(thinMacho(OTHER_UUID, ARM64, 0), x64),
      member: thinMacho(OTHER_UUID, ARM64, 0),
      diagnostics: { target_uuid: UUID, rejection: "uuid_mismatch" },
    },
    {
      name: "only a later slice of the same CPU family",
      target: universalMacho(x64, x64h),
      member: x64h,
      diagnostics: { target_uuid: UUID, rejection: "uuid_mismatch" },
    },
    {
      name: "a sibling of a first slice without a UUID",
      target: universalMacho(thinMacho(null), x64h),
      member: x64h,
      diagnostics: { rejection: "target_uuid_absent" },
    },
    {
      name: "one of two slices with the same base subtype",
      target: universalMacho(x64, thinMacho(OTHER_UUID, X86_64, 0x80000003)),
      member: x64,
      diagnostics: { rejection: "ambiguous_target_slice" },
    },
  ])(
    "rejects a companion that matches $name",
    async ({ target, member, diagnostics }) => {
      const pair = await companionPair(target, { member });
      const { details } = await companionRejection(pair, {
        hostArchitecture: "x64",
      });
      expect(details?.diagnostics).toMatchObject({
        dsym_path: pair.dsymPath,
        architecture: "x86_64",
        ...diagnostics,
      });
      expect(
        await parseBinaryTarget(pair.path, { hostArchitecture: "x64" }),
      ).toMatchObject({ ok: true, value: { architecture: "x86_64" } });
    },
  );

  it("admits the companion of the selected slice", async () => {
    const { path, dsymPath } = await companionPair(universalMacho(x64, x64h), {
      member: x64,
    });
    expect(
      await parseBinaryTarget(path, { dsymPath, hostArchitecture: "x64" }),
    ).toMatchObject({
      ok: true,
      value: {
        format: "mach-o-universal",
        architecture: "x86_64",
        universalSlice: { offset: 4096, size: x64.length },
        debugCompanion: { uuid: UUID },
      },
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
