import { cliOutcomeFromResult } from "../../../src/cliLogging.js";
import { getEventListeners } from "node:events";
import { createReadStream } from "node:fs";
import {
  open,
  readFile,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it, onTestFinished, vi } from "vitest";

import {
  aotFixtureImage,
  appendElfRanges,
  engineFixtureImage,
  buildElf64Image,
  mixedAotFixtureImage,
  REFERENCE_HASH,
  snapshotSection,
  unifiedAotFixtureImage,
} from "../../../src/flutter/FlutterBuild.fixture.js";
import { gnuBuildIdNote } from "../../../src/native/elf/ElfNotes.fixture.js";
import { FlutterBuildProvider } from "../../../src/flutter/FlutterBuildProvider.js";
import { createFlutterBuildAnalysisService } from "../../../src/application/ProviderOperationServices.js";
import { finishAnalysisCommand } from "../../../src/cli/finishAnalysisCommand.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import {
  AnalysisCancelledError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import {
  flutterResultSchemas,
  type FlutterOperation,
} from "../../../src/domain/flutter/flutterBuildAnalysis.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import {
  createFlutterApk as buildApk,
  createDuplicateFlutterApk,
  createSingleLibraryFlutterApk,
} from "../../fixtures/flutterApk.js";
import * as regularFile from "../../../src/filesystem/RegularFile.js";
import * as fsPromises from "node:fs/promises";
import * as dartElf from "../../../src/flutter/DartElf.js";
import {
  interceptFlutterRootRemoval,
  realRm,
} from "../../fixtures/flutterCleanup.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { analysisRefusalRemediation } from "../../../src/domain/analysisRefusal.js";
import { ZIP_ZSTANDARD_WINDOW_CEILING } from "../../../src/resources/ZipArtifactReader.js";
import {
  zstandardWindowFrameFixture,
  zstandardZipFixture,
} from "../../fixtures/zipZstandard.js";
import { ZipArtifactReader } from "../../../src/resources/index.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, createReadStream: vi.fn(original.createReadStream) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original };
});

const engineBuildId = "e8d907ef7c175ec4313f47111019adc9588c5f61";

const buildIdNote = (): Buffer =>
  Buffer.concat([
    Buffer.from([4, 0, 0, 0, 20, 0, 0, 0, 3, 0, 0, 0, 0x47, 0x4e, 0x55, 0]),
    Buffer.from([
      0xe8, 0xd9, 0x07, 0xef, 0x7c, 0x17, 0x5e, 0xc4, 0x31, 0x3f, 0x47, 0x11,
      0x10, 0x19, 0xad, 0xc9, 0x58, 0x8c, 0x5f, 0x61,
    ]),
  ]);

const TOOLCHAIN_LINE =
  "Android (5900059 based on r365631c) clang version 9.0.8 (based on LLVM 9.0.8svn)";

const libapp = aotFixtureImage;

const libflutter = (): Buffer =>
  engineFixtureImage({ notes: buildIdNote(), labels: [TOOLCHAIN_LINE] });

const aotImage = aotFixtureImage;

const aliasedDataImage = (): Buffer => {
  const elf = buildElf64Image([
    { name: "_kDartVmSnapshotData", value: 0x1000, size: 52 },
    { name: "_kDartIsolateSnapshotData", value: 0x1000, size: 52 },
  ]);
  return Buffer.concat([
    elf,
    Buffer.alloc(0x1000 - elf.length),
    snapshotSection(REFERENCE_HASH),
  ]);
};

const conflictingHashImage = (): Buffer => {
  const elf = buildElf64Image([
    { name: "_kDartVmSnapshotData", value: 0x1000, size: 52 },
    { name: "_kDartIsolateSnapshotData", value: 0x1200, size: 52 },
  ]);
  const vm = snapshotSection("11111111111111111111111111111111");
  const isolate = snapshotSection("22222222222222222222222222222222");
  return Buffer.concat([
    elf,
    Buffer.alloc(0x1000 - elf.length),
    vm,
    Buffer.alloc(0x1200 - 0x1000 - vm.length),
    isolate,
  ]);
};

const analyzeImage = async (
  bytes: Buffer,
  operation: FlutterOperation,
  engine = libflutter(),
) => {
  const path = await buildApk("image.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes },
    { path: "lib/arm64-v8a/libflutter.so", bytes: engine },
  ]);
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute({ operation, input: { path } });
  if (!result.ok) throw result.error;
  return result.value;
};

it("keeps byte-scanned build identification partial for a unified payload", async () => {
  const identified = await analyzeImage(
    unifiedAotFixtureImage(),
    "identify_flutter_build",
  );
  const value = flutterResultSchemas.identify_flutter_build.parse(
    identified.result,
  );
  expect(value.coverage).toBe("partial");
  expect(value.abis[0]?.libapp).toMatchObject({
    snapshot_hash: REFERENCE_HASH,
    snapshot_hash_sources: 1,
  });
  expect(identified.limitations.join(" ")).toContain(
    "supported legacy split VM/isolate profile",
  );
  expect(identified.limitations.join(" ")).not.toContain("truncated");
});

it.each([
  { includeText: false, kind: 2, expectedProfile: "unified" },
  { includeText: true, kind: 3, expectedProfile: null },
] as const)(
  "retains partial unified observations (text=$includeText, kind=$kind)",
  async ({ includeText, kind, expectedProfile }) => {
    const result = await analyzeImage(
      unifiedAotFixtureImage({ includeText, kind }),
      "inspect_dart_aot",
    );
    const report = flutterResultSchemas.inspect_dart_aot.parse(result.result);
    expect(report.libapp).toMatchObject({
      coverage: "partial",
      snapshot_profile: expectedProfile,
      snapshot_hash_sources: 1,
      sections: expect.arrayContaining([
        expect.objectContaining({ name: "_kDartSnapshotData", kind }),
      ]),
    });
    expect(report.string_pool.package_uris).toEqual([
      "package:app/unified.dart",
    ]);
  },
);

it.each([
  {
    name: "aliased unified symbols",
    image: () => unifiedAotFixtureImage({ aliases: true }),
    facts: ["complete", "unified", 1, REFERENCE_HASH],
    pool: ["package:app/unified.dart"],
  },
  {
    name: "both profiles",
    image: () => mixedAotFixtureImage(),
    facts: ["partial", null, 3, null],
    pool: [],
  },
  {
    name: "a malformed unified profile",
    image: () => mixedAotFixtureImage("unified"),
    facts: ["partial", "legacy-split", 2, REFERENCE_HASH],
    pool: [
      "package:adaptive_breakpoints/src/adaptive_breakpoints.dart",
      "package:animations/src/fade_scale_transition.dart",
    ],
    malformed: { name: "_kDartSnapshotData", size: 4, kind: null },
  },
  {
    name: "a malformed split profile",
    image: () => mixedAotFixtureImage("legacy-split"),
    facts: ["partial", "unified", 1, "a".repeat(32)],
    pool: ["package:app/mixed.dart"],
    malformed: { name: "_kDartIsolateSnapshotData", magic_valid: false },
  },
])(
  "keeps every snapshot section and qualifies its hash for $name",
  async ({ image, facts, pool, malformed }) => {
    const result = await analyzeImage(image(), "inspect_dart_aot");
    const { libapp, string_pool } = flutterResultSchemas.inspect_dart_aot.parse(
      result.result,
    );
    expect([
      libapp.coverage,
      libapp.snapshot_profile,
      libapp.snapshot_hash_sources,
      libapp.snapshot_hash,
    ]).toEqual(facts);
    expect(libapp.sections).toHaveLength(6);
    expect(string_pool.package_uris).toEqual(pool);
    if (malformed !== undefined) {
      expect(libapp.sections).toContainEqual(
        expect.objectContaining(malformed),
      );
      expect(string_pool.coverage).toBe("complete");
    }
  },
);

it("keeps an unsupported snapshot kind as partial evidence", async () => {
  const image = aotFixtureImage();
  for (const offset of [0x1000, 0x2000])
    image.writeBigUInt64LE(4n, offset + 12);
  const result = await analyzeImage(image, "inspect_dart_aot");
  const report = flutterResultSchemas.inspect_dart_aot.parse(result.result);
  expect(report).toMatchObject({
    coverage: "partial",
    libapp: { coverage: "partial", snapshot_hash: REFERENCE_HASH },
    string_pool: { coverage: "complete" },
  });
  expect(
    report.libapp.sections
      .filter((section) => section.name.endsWith("Data"))
      .map((section) => section.kind),
  ).toEqual([4, 4]);
});

it.each([false, true])(
  "drops a section only when its load mapping conflicts (conflict: %s)",
  async (conflict) => {
    const image = appendElfRanges(aotFixtureImage(), "program", [
      {
        type: 1,
        address: 0x2010,
        offset: conflict ? 0x1010 : 0x2010,
        size: 4,
      },
    ]);
    const result = await analyzeImage(image, "inspect_dart_aot");
    const report = flutterResultSchemas.inspect_dart_aot.parse(result.result);
    const coverage = conflict ? "partial" : "complete";
    expect(report).toMatchObject({ coverage, string_pool: { coverage } });
    expect(report.libapp.sections).toHaveLength(conflict ? 3 : 4);
    expect(report.string_pool.package_uris.length > 0).toBe(!conflict);
    expect(result.limitations.join("\n").includes("conflicting PT_LOAD")).toBe(
      conflict,
    );
  },
);

it.each([0, 1, 2, 3, 64, 65])(
  "projects a %i-byte GNU build ID only within 1 to 64 bytes",
  async (bytes) => {
    const hex = "ab".repeat(bytes);
    const result = await analyzeImage(
      aotFixtureImage(),
      "identify_flutter_build",
      engineFixtureImage({ notes: gnuBuildIdNote(hex) }),
    );
    const report = flutterResultSchemas.identify_flutter_build.parse(
      result.result,
    );
    const admitted = bytes > 0 && bytes <= 64;
    expect(report.abis[0]?.libflutter).toMatchObject({
      build_id: admitted ? hex : null,
      build_id_candidates: admitted ? [hex] : [],
    });
    expect(report.coverage).toBe(admitted ? "complete" : "partial");
    expect(result.limitations.join("\n").includes("1–64 byte projection")).toBe(
      !admitted,
    );
  },
);

it("keeps a lone unified text marker from overriding a complete split observation", async () => {
  const image = aotFixtureImage(REFERENCE_HASH, [
    { name: "_kDartSnapshotText", value: 0x2600, size: 16 },
  ]);
  const result = await analyzeImage(image, "inspect_dart_aot");
  const report = flutterResultSchemas.inspect_dart_aot.parse(result.result);
  expect(report.libapp).toMatchObject({
    snapshot_profile: "legacy-split",
    coverage: "partial",
    snapshot_hash_sources: 2,
  });
  expect(report.libapp.sections).toHaveLength(5);
  expect(report.string_pool.package_uri_count_at_least).toBe(2);
});

it.each(["conflicting", "truncated", "capacity"] as const)(
  "preserves %s engine-note uncertainty",
  async (shape) => {
    const second = Buffer.from(buildIdNote());
    second.fill(0x11, 16);
    const notes =
      shape === "conflicting"
        ? Buffer.concat([buildIdNote(), second])
        : shape === "truncated"
          ? Buffer.concat([buildIdNote(), Buffer.from([1])])
          : Buffer.concat(
              Array.from({ length: 65 }, (_, index) => {
                const note = Buffer.from(buildIdNote());
                note.writeUInt32LE(index, 16);
                return note;
              }),
            );
    const result = await analyzeImage(
      aotImage(),
      "identify_flutter_build",
      engineFixtureImage({ notes }),
    );
    const value = flutterResultSchemas.identify_flutter_build.parse(
      result.result,
    );
    expect(value.coverage).toBe("partial");
    expect(value.abis[0]!.libflutter.build_id).toBeNull();
    const candidates = value.abis[0]!.libflutter.build_id_candidates;
    if (shape === "capacity") {
      expect(candidates).toHaveLength(64);
      expect([candidates[0], candidates.at(-1)]).toEqual([
        "000000007c175ec4313f47111019adc9588c5f61",
        "3f0000007c175ec4313f47111019adc9588c5f61",
      ]);
      expect(result.limitations.join(" ")).toContain(
        "64-value evidence budget",
      );
    } else {
      expect(candidates).toEqual(
        shape === "conflicting"
          ? [engineBuildId, "11".repeat(20)]
          : [engineBuildId],
      );
    }
  },
);

it("retains earlier build IDs when a later note lacks required alignment padding", async () => {
  const shortNote = Buffer.from([
    4, 0, 0, 0, 1, 0, 0, 0, 3, 0, 0, 0, 0x47, 0x4e, 0x55, 0, 0xaa,
  ]);
  for (const [padded, prior] of [
    [true, false],
    [false, false],
    [false, true],
  ] as const) {
    const notes = Buffer.concat([
      ...(prior ? [buildIdNote()] : []),
      shortNote,
      ...(padded ? [Buffer.alloc(3)] : []),
    ]);
    const result = await analyzeImage(
      aotImage(),
      "identify_flutter_build",
      engineFixtureImage({ notes }),
    );
    const value = flutterResultSchemas.identify_flutter_build.parse(
      result.result,
    );
    expect(value.coverage).toBe(padded ? "complete" : "partial");
    expect(value.abis[0]!.libflutter).toMatchObject({
      build_id: padded ? "aa" : null,
      build_id_candidates: padded ? ["aa"] : prior ? [engineBuildId] : [],
    });
  }
});

it("keeps unified kind 2 from qualifying a legacy split snapshot", async () => {
  const image = aotImage();
  image.writeBigUInt64LE(2n, 0x1000 + 12);
  image.writeBigUInt64LE(2n, 0x2000 + 12);
  const execution = await analyzeImage(image, "inspect_dart_aot");
  const value = flutterResultSchemas.inspect_dart_aot.parse(execution.result);
  expect(value).toMatchObject({
    coverage: "partial",
    libapp: {
      coverage: "partial",
      snapshot_profile: null,
    },
    string_pool: { coverage: "complete" },
  });
  expect(
    value.libapp.sections
      .filter(({ magic_valid }) => magic_valid)
      .map(({ kind }) => kind),
  ).toEqual([2, 2]);
});

it.each(["absent", "range", "metadata-budget"] as const)(
  "preserves %s engine-note coverage at the ELF boundary",
  async (shape) => {
    const engine = engineFixtureImage({
      ownership: shape === "range" ? "section" : "program",
      notes:
        shape === "metadata-budget"
          ? Buffer.alloc(8 * 1024 * 1024)
          : shape === "range"
            ? buildIdNote()
            : Buffer.alloc(0),
    });
    const result = await analyzeImage(
      aotImage(),
      "identify_flutter_build",
      shape === "range"
        ? appendElfRanges(engine, "program", [
            { type: 4, offset: engine.length * 100, size: 0 },
          ])
        : engine,
    );
    const value = flutterResultSchemas.identify_flutter_build.parse(
      result.result,
    );
    expect(value.coverage).toBe(shape === "absent" ? "complete" : "partial");
    expect(value.abis[0]!.libflutter).toMatchObject({
      build_id: null,
      build_id_candidates: shape === "range" ? [engineBuildId] : [],
    });
    if (shape !== "absent")
      expect(result.limitations.join(" ")).toContain(
        shape === "range" ? "not file-backed" : "metadata budget",
      );
  },
);

it.each([
  ["root", "EACCES"],
  ["open", "EPERM"],
  ["write", "ENOSPC"],
  ["close", "EIO"],
  ["chmod", "EACCES"],
  ["stat", "EIO"],
  ["digest", "EACCES"],
  ["zip-library", "EIO"],
] as const)(
  "classifies owned snapshot %s failure (%s) separately from source input",
  async (stage, code) => {
    const path = await buildApk("owned-io.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const cause = Object.assign(new Error("owned snapshot failure"), { code });
    const native =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    if (stage === "zip-library")
      vi.spyOn(ZipArtifactReader.prototype, "open").mockRejectedValueOnce(
        cause,
      );
    if (stage === "root")
      vi.spyOn(fsPromises, "mkdtemp").mockRejectedValueOnce(cause);
    if (stage === "chmod")
      vi.spyOn(fsPromises, "chmod").mockRejectedValueOnce(cause);
    if (stage === "stat")
      vi.spyOn(fsPromises, "stat").mockImplementation((...args) => {
        if (args[0] !== path) return Promise.reject(cause);
        return native.stat(...args);
      });
    if (["open", "write", "close"].includes(stage))
      vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        if (args[1] === "wx" && stage === "open") throw cause;
        const handle = await native.open(...args);
        if (args[1] === "wx") {
          if (stage === "write")
            vi.spyOn(handle, "writeFile").mockRejectedValueOnce(cause);
          if (stage === "close")
            vi.spyOn(handle, "close").mockRejectedValueOnce(cause);
        }
        return handle;
      });
    if (stage === "digest")
      vi.mocked(createReadStream).mockImplementation(
        () =>
          Readable.from(
            (async function* () {
              yield Buffer.alloc(0);
              throw cause;
            })(),
          ) as ReturnType<typeof createReadStream>,
      );
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.mocked(createReadStream).mockReset();
    });
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const { signal } = new AbortController();
    const result = await provider.execute(
      { operation: "identify_flutter_build", input: { path } },
      { signal },
    );
    expect(getEventListeners(signal, "abort")).toEqual([]);
    if (result.ok) throw new Error("expected owned I/O failure");
    expect(result.error.cause).toBe(cause);
    const workspace =
      stage === "root"
        ? null
        : (expect.stringMatching(/[/\\]rea-flutter-[^/\\]+$/u) as unknown);
    const location = { workspace_path: workspace, path: workspace };
    expect(projectAnalysisError(result.error)).toMatchObject(
      code === "ENOSPC"
        ? {
            code: "resource_constraint",
            details: { reported_limits: { ...location, system_code: code } },
          }
        : {
            code: "execution_failure",
            details: {
              provider_id: "flutter",
              diagnostics: {
                stage: "workspace",
                ...location,
                system_code: code,
              },
            },
          },
    );
  },
);

it.each(["close", "elf", "pool", "zip-library", "cleanup"] as const)(
  "honors cancellation during final %s work",
  async (stage) => {
    const path = await buildApk("late-cancellation.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const controller = new AbortController();
    const reason = { caller: `stop during ${stage}` };
    let imageWriter: Awaited<ReturnType<typeof fsPromises.open>> | undefined;
    let writerCloseObserved = false;
    if (stage === "close" || stage === "elf") {
      const originalOpen = fsPromises.open;
      vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (
          typeof args[0] === "string" &&
          args[0].endsWith(`${sep}libapp.so`) &&
          args[1] === "wx"
        )
          imageWriter = handle;
        return handle;
      });
      const originalClose = OwnedFileHandle.prototype.close;
      vi.spyOn(OwnedFileHandle.prototype, "close").mockImplementation(
        async function (this: OwnedFileHandle) {
          await originalClose.call(this);
          if (this.handle === imageWriter && !writerCloseObserved) {
            writerCloseObserved = true;
            if (stage === "close") controller.abort(reason);
            else setImmediate(() => controller.abort(reason));
          }
        },
      );
    }
    if (stage === "pool") {
      const original = dartElf.readElfSymbols;
      vi.spyOn(dartElf, "readElfSymbols").mockImplementation(
        async (...args) => {
          const value = await original(...args);
          setImmediate(() => controller.abort(reason));
          return value;
        },
      );
    }
    if (stage === "zip-library") {
      const original = ZipArtifactReader.prototype.open;
      vi.spyOn(ZipArtifactReader.prototype, "open").mockImplementation(
        async function (this: ZipArtifactReader, ...args) {
          controller.abort(reason);
          return original.call(this, ...args);
        },
      );
    }
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    interceptFlutterRootRemoval(async (root) => {
      await realRm(root, { recursive: true, force: true });
      if (stage === "cleanup") controller.abort(reason);
    });
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute(
      { operation: "inspect_dart_aot", input: { path } },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("late cancellation must prevent success");
    expect(projectAnalysisError(result.error).code).toBe("cancelled");
    expect(result.error.cause).toBe(reason);
    if (stage === "close" || stage === "elf")
      expect(writerCloseObserved).toBe(true);
  },
);

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s keeps completed Evidence when cancelled during successful snapshot removal",
  async (operation) => {
    const path = await buildApk("removal-cancellation.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
      { path: "lib/arm64-v8a/libflutter.so", bytes: libflutter() },
    ]);
    const controlProvider = new FlutterBuildProvider();
    onTestFinished(() => controlProvider.close());
    const control = await createFlutterBuildAnalysisService(
      controlProvider,
    ).execute(operation, { path });
    if (!control.ok) throw control.error;

    const controller = new AbortController();
    const reason = new Error("caller interrupted snapshot removal");
    const removedRoots: string[] = [];
    interceptFlutterRootRemoval(async (root) => {
      await realRm(root, { recursive: true, force: true });
      removedRoots.push(root);
      controller.abort(reason);
    });
    const provider = new FlutterBuildProvider();
    const result = await createFlutterBuildAnalysisService(provider).execute(
      operation,
      { path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("cancellation must prevent success");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.partialObservation).toEqual(control.value);
    expect(removedRoots).toHaveLength(1);
    await expect(stat(removedRoots[0]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await provider.close();
    expect(removedRoots).toHaveLength(1);
  },
);

it("projects each payload shape through the owned snapshot", async () => {
  const hash = REFERENCE_HASH;
  const agreeBoth = await buildApk("agree.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: libapp(hash) },
    { path: "lib/arm64-v8a/libflutter.so", bytes: libflutter() },
    { path: "lib/x86_64/libapp.so", bytes: libapp(hash) },
    { path: "lib/x86_64/libflutter.so", bytes: libflutter() },
  ]);
  const half = await buildApk("half.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: libapp(hash) },
  ]);
  const disagree = await buildApk("disagree.apk", [
    {
      path: "lib/arm64-v8a/libapp.so",
      bytes: Buffer.concat([
        snapshotSection("11111111111111111111111111111111"),
        snapshotSection("22222222222222222222222222222222"),
      ]),
    },
    { path: "lib/arm64-v8a/libflutter.so", bytes: libflutter() },
  ]);
  const plain = await buildApk("plain.apk", [
    { path: "classes.dex", bytes: Buffer.from("dex\n0123456789") },
    { path: "lib/arm64-v8a/libnative.so", bytes: Buffer.from("plain-elf") },
  ]);
  const provider = new FlutterBuildProvider();
  const identify = async (apk: string) => {
    const outcome = await provider.execute({
      operation: "identify_flutter_build",
      input: { path: apk },
    });
    if (!outcome.ok) throw new Error(outcome.error.message);
    return outcome.value.result as {
      flutter_detected: boolean;
      coverage: string;
      abis: {
        abi: string;
        libapp: {
          present: boolean;
          snapshot_hash: string | null;
          snapshot_hash_sources: number;
          snapshot_hash_candidates: string[];
        };
        libflutter: { present: boolean; build_id: string | null };
      }[];
    };
  };

  const both = await identify(agreeBoth);
  expect(both.flutter_detected).toBe(true);
  expect(both.coverage).toBe("complete");
  expect(both.abis.map((abi) => abi.abi)).toEqual(["arm64-v8a", "x86_64"]);
  for (const abi of both.abis) {
    expect(abi.libapp.snapshot_hash).toBe(hash);
    expect(abi.libapp.snapshot_hash_sources).toBe(2);
    expect(abi.libflutter.build_id).toBe(
      "e8d907ef7c175ec4313f47111019adc9588c5f61",
    );
  }

  const engineless = await identify(half);
  expect(engineless.coverage).toBe("partial");
  expect(engineless.abis[0]?.libapp.present).toBe(true);
  expect(engineless.abis[0]?.libflutter.present).toBe(false);

  const conflicted = await identify(disagree);
  expect(conflicted.coverage).toBe("partial");
  expect(conflicted.abis[0]?.libapp.snapshot_hash).toBeNull();
  expect(conflicted.abis[0]?.libapp.snapshot_hash_candidates).toEqual([
    "11111111111111111111111111111111",
    "22222222222222222222222222222222",
  ]);

  const negative = await identify(plain);
  expect(negative.flutter_detected).toBe(false);
  expect(negative.abis).toEqual([]);
  expect(negative.coverage).toBe("complete");
});

it("detects a Flutter build that ships the engine without an AOT payload", async () => {
  const path = await buildApk("jit.apk", [
    { path: "./lib/./libflutter.so", bytes: libflutter() },
    { path: "lib/./arm64-v8a/libflutter.so", bytes: libflutter() },
    {
      path: "assets/flutter_assets/kernel_blob.bin",
      bytes: Buffer.from("kernel"),
    },
  ]);
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  if (!result.ok) throw result.error;
  const value = flutterResultSchemas.identify_flutter_build.parse(
    result.value.result,
  );
  expect(value.flutter_detected).toBe(true);
  expect(value.coverage).toBe("partial");
  expect(value.abis).toMatchObject([
    {
      abi: ".",
      libapp: { present: false },
      libflutter: { present: true },
    },
    {
      abi: "arm64-v8a",
      libapp: { present: false },
      libflutter: { present: true },
    },
  ]);
  expect(result.value.limitations).toContain(
    "No lib/*/libapp.so was found; the target does not carry a Flutter AOT payload",
  );
});

it("refuses an APK without a Dart payload", async () => {
  const apk = await buildApk("noflutter.apk", [
    { path: "classes.dex", bytes: Buffer.from("dex\n0123456789") },
  ]);
  const result = await new FlutterBuildProvider().execute({
    operation: "inspect_dart_aot",
    input: { path: apk },
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
  });
});

it("refuses a requested ABI the payload does not carry", async () => {
  const apk = await createSingleLibraryFlutterApk("oneabi.apk");
  const result = await new FlutterBuildProvider().execute({
    operation: "inspect_dart_aot",
    input: { path: apk, abi: "x86_64" },
  });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "unsupported_target",
  });
  expect(result.error.message).toContain("arm64-v8a");
});

it("reports aliased snapshot data symbols as partial coverage", async () => {
  const apk = await buildApk("aliased.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aliasedDataImage() },
  ]);
  const { signal } = new AbortController();
  const result = await new FlutterBuildProvider().execute(
    { operation: "inspect_dart_aot", input: { path: apk } },
    { signal },
  );
  expect(getEventListeners(signal, "abort")).toEqual([]);
  if (!result.ok) throw new Error(result.error.message);
  const value = result.value.result as {
    coverage: string;
    libapp: {
      snapshot_hash: string | null;
      snapshot_hash_candidates: string[];
      snapshot_hash_sources: number;
    };
  };
  expect(value.coverage).toBe("partial");
  expect(value.libapp.snapshot_hash_sources).toBe(1);
  expect(value.libapp.snapshot_hash_candidates).toEqual([REFERENCE_HASH]);
  expect(result.value.limitations).toContain(
    "Two or more snapshot data symbols share one header offset; its hash counts as one source instead of two agreeing ones",
  );
});

it("preserves conflicting snapshot hash candidates from the AOT image", async () => {
  const apk = await buildApk("conflicted.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: conflictingHashImage() },
  ]);
  const result = await new FlutterBuildProvider().execute({
    operation: "inspect_dart_aot",
    input: { path: apk },
  });
  if (!result.ok) throw new Error(result.error.message);
  const value = result.value.result as {
    coverage: string;
    libapp: {
      snapshot_hash: string | null;
      snapshot_hash_candidates: string[];
      snapshot_hash_sources: number;
    };
  };
  expect(value.coverage).toBe("partial");
  expect(value.libapp.snapshot_hash).toBeNull();
  expect(value.libapp.snapshot_hash_sources).toBe(2);
  expect(value.libapp.snapshot_hash_candidates).toEqual([
    "11111111111111111111111111111111",
    "22222222222222222222222222222222",
  ]);
});

it("retains failed snapshot cleanup and retries it on close", async () => {
  const apk = await createSingleLibraryFlutterApk("cleanup.apk");
  const roots: string[] = [];
  let failing = true;
  interceptFlutterRootRemoval(async (path) => {
    roots.push(path);
    if (failing) throw new Error("cleanup refused");
    await realRm(path, { recursive: true, force: true });
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(async () => {
    failing = false;
    await provider.close();
  });
  const service = createFlutterBuildAnalysisService(provider);
  const result = await finishAnalysisCommand(
    () =>
      service.execute("identify_flutter_build", {
        path: apk,
      }),
    { close: () => provider.close() },
    "flutter",
    "identify_flutter_build",
    new AbortController().signal,
  ).then((outcome) => cliOutcomeFromResult(outcome).value);
  expect(result).toMatchObject({
    code: "cleanup_incomplete",
    details: {
      resources: [expect.stringContaining("rea-flutter-")],
      partial_observation: {
        operation: "identify_flutter_build",
        subject: { local_path: apk },
        normalized_result: { flutter_detected: true },
      },
    },
  });
  expect(result).toMatchObject({
    details: { resources: [roots[0]] },
  });
  expect(roots).toHaveLength(2);
  expect(roots[1]).toBe(roots[0]);
  failing = false;
  await provider.close();
  expect(roots).toHaveLength(3);
  expect(roots[2]).toBe(roots[0]);
});

it("cancels before creating any snapshot root", async () => {
  const apk = await createSingleLibraryFlutterApk("cancel.apk");
  const removed: string[] = [];
  interceptFlutterRootRemoval(async (path) => {
    removed.push(path);
    await realRm(path, { recursive: true, force: true });
  });
  const controller = new AbortController();
  controller.abort();
  const provider = new FlutterBuildProvider();
  const result = await provider.execute(
    { operation: "identify_flutter_build", input: { path: apk } },
    { signal: controller.signal },
  );
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", cleanupIncomplete: false },
  });
  if (result.ok) throw new Error("cancelled analysis succeeded");
  expect(result.error.cause).toBe(controller.signal.reason);
  await provider.close();
  expect(removed).toEqual([]);
});

it("identifies an ELF header split across the library stream", async () => {
  const originalOpen = ZipArtifactReader.prototype.open;
  const spy = vi
    .spyOn(ZipArtifactReader.prototype, "open")
    .mockImplementation(async function (
      this: ZipArtifactReader,
      entry,
      signal,
    ) {
      const source = await originalOpen.call(this, entry, signal);
      if (entry.path !== "lib/arm64-v8a/libapp.so") return source;
      return Readable.from(
        (async function* () {
          for await (const chunk of source) {
            const bytes = chunk as Buffer;
            yield bytes.subarray(0, 47);
            if (bytes.length > 47) yield bytes.subarray(47);
          }
        })(),
      );
    });
  onTestFinished(() => spy.mockRestore());
  const execution = await analyzeImage(aotImage(), "identify_flutter_build");
  const value = flutterResultSchemas.identify_flutter_build.parse(
    execution.result,
  );
  expect(value.coverage).toBe("complete");
  expect(value.abis[0]?.libapp).toMatchObject({
    elf_header_valid: true,
    snapshot_hash: REFERENCE_HASH,
    snapshot_hash_sources: 2,
  });
});

it("retains byte-scanned hashes from an ELF with a truncated section table", async () => {
  const image = aotImage();
  image.writeBigUInt64LE(BigInt(image.length - 1), 0x28);
  const execution = await analyzeImage(image, "identify_flutter_build");
  const value = flutterResultSchemas.identify_flutter_build.parse(
    execution.result,
  );
  expect(value.coverage).toBe("partial");
  expect(value.abis[0]?.libapp).toMatchObject({
    elf_header_valid: false,
    snapshot_hash: REFERENCE_HASH,
    snapshot_hash_sources: 2,
  });
  expect(execution.limitations.join("\n")).toContain(
    "ELF header or table extent",
  );
});

it("reports a present but empty libapp as partial", async () => {
  const execution = await analyzeImage(
    Buffer.alloc(0),
    "identify_flutter_build",
  );
  const value = flutterResultSchemas.identify_flutter_build.parse(
    execution.result,
  );
  expect(value).toMatchObject({
    coverage: "partial",
    flutter_detected: true,
    abis: [
      {
        libapp: {
          present: true,
          bytes: 0,
          elf_header_valid: false,
          snapshot_hash: null,
          snapshot_hash_sources: 0,
        },
      },
    ],
  });
});

it("accepts a section-stripped ELF32 header and bounds its program table", async () => {
  const image = Buffer.alloc(52 + 32 + 104);
  image.writeUInt32LE(0x464c457f);
  image.set([1, 1, 1], 4);
  image.writeUInt16LE(3, 0x10); // ET_DYN
  image.writeUInt32LE(1, 0x14);
  image.writeUInt32LE(52, 0x1c);
  image.writeUInt16LE(52, 0x28);
  image.writeUInt16LE(32, 0x2a);
  image.writeUInt16LE(1, 0x2c);
  image.writeUInt32LE(1, 52); // PT_LOAD
  image.writeUInt32LE(image.length, 52 + 16);
  snapshotSection(REFERENCE_HASH).copy(image, 84);
  snapshotSection(REFERENCE_HASH).copy(image, 136);
  const good = await analyzeImage(image, "identify_flutter_build");
  expect(
    flutterResultSchemas.identify_flutter_build.parse(good.result).coverage,
  ).toBe("complete");
  image.writeUInt32LE(image.length - 31, 0x1c);
  const bad = await analyzeImage(image, "identify_flutter_build");
  expect(
    flutterResultSchemas.identify_flutter_build.parse(bad.result).coverage,
  ).toBe("partial");
});

it("retains a hash and the raw declared length when the Dart snapshot exceeds its symbol", async () => {
  const image = aotImage();
  image.writeBigUInt64LE(49n, 0x1004);
  const execution = await analyzeImage(image, "inspect_dart_aot");
  const value = flutterResultSchemas.inspect_dart_aot.parse(execution.result);
  expect(value.coverage).toBe("partial");
  expect(value.libapp.snapshot_hash).toBe(REFERENCE_HASH);
  expect(value.libapp.sections[0]).toMatchObject({
    magic_valid: true,
    header_length: 49,
  });
  expect(execution.limitations.join("\n")).toContain(
    "_kDartVmSnapshotData has an incomplete or invalid snapshot header",
  );
});

it("does not let two VM records replace a missing isolate header hash", async () => {
  const image = aotImage();
  const elf = buildElf64Image([
    { name: "_kDartVmSnapshotData", value: 0x1000, size: 104 },
    { name: "_kDartVmSnapshotInstructions", value: 0x1800, size: 16 },
    { name: "_kDartIsolateSnapshotData", value: 0x2000, size: 0x600 },
    { name: "_kDartIsolateSnapshotInstructions", value: 0x2600, size: 16 },
  ]);
  elf.copy(image);
  snapshotSection(REFERENCE_HASH).copy(image, 0x1000 + 52);
  image[0x2000 + 20] = 0x78;
  const execution = await analyzeImage(image, "inspect_dart_aot");
  const value = flutterResultSchemas.inspect_dart_aot.parse(execution.result);
  expect(value.libapp.sections).toHaveLength(4);
  expect(value.coverage).toBe("partial");
  expect(value.libapp.snapshot_hash_sources).toBe(1);
  expect(value.libapp.snapshot_hash_candidates).toEqual([REFERENCE_HASH]);
  expect(execution.limitations.join("\n")).toContain(
    "_kDartIsolateSnapshotData has an incomplete or invalid snapshot header",
  );
});

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s preserves an oversized APK refusal as a resource constraint",
  async (operation) => {
    const root = await createTestTempDirectory("rea-flutter-size-");
    const path = join(root, "oversized.apk");
    const file = await open(path, "wx");
    try {
      await file.truncate(2 * 1024 ** 3 + 1);
    } finally {
      await file.close();
    }
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("expected a size refusal");
    expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
    const projected = projectAnalysisError(result.error);
    expect(projected.code).toBe("resource_constraint");
    expect(projected.retryable).toBe(false);
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "apk_limits.apk_bytes",
    });
    expect(projected.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "apk_limits.apk_bytes",
      effective_value: 2 * 1024 ** 3,
      unit: "bytes",
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      default_value: 2 * 1024 ** 3,
      applies_at: "next_call",
    });
    expect(projected.remediation.action).not.toMatch(/evidence reply/u);
    expect(result.error).toMatchObject({
      operation,
      reportedLimits: {
        max_apk_bytes: 2 * 1024 ** 3,
        observed_bytes: 2 * 1024 ** 3 + 1,
      },
    });
  },
);

it.each([
  { operation: "identify_flutter_build" },
  { operation: "inspect_dart_aot" },
] as const)(
  "aborts the native $operation digest stream even when another listener stops propagation",
  async ({ operation }) => {
    const path = await buildApk("abort.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const controller = new AbortController();
    const reason = new Error("caller requested stop");
    const blocker = vi.fn((event: Event) => event.stopImmediatePropagation());
    controller.signal.addEventListener("abort", blocker, { once: true });
    const nativeFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const streamMock = vi.mocked(createReadStream);
    let abortCode: string | undefined;
    let nativeAbortForwarded = false;
    streamMock.mockImplementation((streamPath, options) => {
      const stream = nativeFs.createReadStream(streamPath, options);
      if (streamPath !== path) {
        stream.once("error", (cause: NodeJS.ErrnoException) => {
          abortCode = cause.code;
        });
        stream.once("readable", () => {
          controller.abort(reason);
          nativeAbortForwarded =
            typeof options === "object" && options.signal?.aborted === true;
        });
      }
      return stream;
    });
    onTestFinished(() => {
      streamMock.mockReset();
    });
    const removedRoots: string[] = [];
    interceptFlutterRootRemoval(async (root) => {
      await realRm(root, { recursive: true, force: true });
      removedRoots.push(root);
    });
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute(
      { operation, input: { path } },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("expected cancellation");
    expect(nativeAbortForwarded).toBe(true);
    expect(abortCode).toBe("ABORT_ERR");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(blocker).toHaveBeenCalledOnce();
    expect(result.error).toMatchObject({ operation, cause: reason });
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    expect(projectAnalysisError(result.error).code).toBe("cancelled");
    expect(removedRoots).toHaveLength(1);
  },
);

it("preserves an independent abort-shaped digest stream failure when the caller also aborts", async () => {
  const path = await buildApk("digest-physical-abort.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  const controller = new AbortController();
  const reason = { caller: "stop after physical stream failure" };
  const physical = Object.assign(new Error("digest read failed"), {
    name: "AbortError",
    code: "EIO",
  });
  const nativeFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const streamMock = vi.mocked(createReadStream);
  streamMock.mockImplementation((streamPath, options) => {
    const stream = nativeFs.createReadStream(streamPath, options);
    if (streamPath !== path) {
      stream.once("readable", () => {
        stream.destroy(physical);
        controller.abort(reason);
      });
    }
    return stream;
  });
  onTestFinished(() => {
    streamMock.mockReset();
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute(
    { operation: "inspect_dart_aot", input: { path } },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("expected physical stream failure");
  expect(result.error).not.toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(physical);
});

it.each([undefined, "arm64-v8a", "x86_64", "mips"])(
  "applies the library cap only to selected ABI %s",
  async (abi) => {
    const path = await buildApk("mixed-sizes.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
      { path: "lib/x86_64/libapp.so", bytes: aotImage() },
    ]);
    const originalEntries = ZipArtifactReader.prototype.entries;
    const inventory = vi
      .spyOn(ZipArtifactReader.prototype, "entries")
      .mockImplementation(async function* (this: ZipArtifactReader, signal) {
        for await (const entry of originalEntries.call(this, signal))
          yield entry.path.includes("x86_64")
            ? { ...entry, declaredSize: 256 * 1024 ** 2 + 1 }
            : entry;
      });
    const reads = vi.spyOn(ZipArtifactReader.prototype, "open");
    onTestFinished(() => {
      inventory.mockRestore();
      reads.mockRestore();
    });
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({
      operation: "inspect_dart_aot",
      input: { path, ...(abi === undefined ? {} : { abi }) },
    });
    if (abi === "x86_64" || abi === "mips") {
      if (result.ok) throw new Error("expected selected-ABI refusal");
      expect(projectAnalysisError(result.error).code).toBe(
        abi === "x86_64" ? "resource_constraint" : "unsupported_target",
      );
      expect(reads).not.toHaveBeenCalled();
    } else {
      if (!result.ok) throw result.error;
      expect(
        flutterResultSchemas.inspect_dart_aot.parse(result.value.result).abi,
      ).toBe("arm64-v8a");
      expect(reads.mock.calls.map(([entry]) => entry.path)).toEqual([
        "lib/arm64-v8a/libapp.so",
      ]);
    }
  },
);

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s preserves a real ZIP metadata budget refusal",
  async (operation) => {
    const root = await createTestTempDirectory("rea-flutter-metadata-");
    const path = join(root, "large-directory.apk");
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      useWebWorkers: false,
    });
    const comment = "x".repeat(65535);
    for (let index = 0; index < 129; index += 1)
      await writer.add(
        `assets/empty-${String(index)}`,
        new Uint8ArrayReader(new Uint8Array()),
        { comment, level: 0 },
      );
    await writeFile(path, await writer.close());
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("expected metadata capacity refusal");
    expect(projectAnalysisError(result.error).code).toBe("resource_constraint");
    expect(result.error).toMatchObject({
      operation,
      reportedLimits: { max_metadata_read_bytes: 8 * 1024 ** 2 },
    });
    expect(result.error.message).toContain("ZIP metadata read requires");
    expect(projectAnalysisError(result.error).details?.limit).toMatchObject({
      control_kind: "parameter",
      parameter: "apk_limits.metadata_read_bytes",
      effective_value: 8 * 1024 ** 2,
      unit: "bytes",
    });
    const raised = await provider.execute({
      operation,
      input: { path, apk_limits: { metadata_read_bytes: 16 * 1024 ** 2 } },
    });
    if (operation === "identify_flutter_build") {
      if (!raised.ok) throw raised.error;
      expect(
        flutterResultSchemas.identify_flutter_build.parse(raised.value.result)
          .abis,
      ).toEqual([]);
    } else {
      if (raised.ok) throw new Error("Expected the no-payload refusal");
      expect(projectAnalysisError(raised.error)).toMatchObject({
        code: "unsupported_target",
        message: expect.stringContaining("No lib/<abi>/libapp.so was found"),
      });
    }
  },
);

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s names the APK expansion allowance, not the metadata read allowance, for oversized declared members",
  async (operation) => {
    const root = await createTestTempDirectory("rea-flutter-expansion-");
    const path = join(root, "declared.apk");
    await writeFile(
      path,
      zstandardZipFixture(Buffer.from("x"), {
        method: 0,
        compressed: Buffer.from("x"),
        declaredSize: 300 * 1024 ** 2,
        name: "assets/declared.bin",
      }),
    );
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("expected an expansion refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected.code).toBe("resource_constraint");
    expect(projected.details?.refusal).toMatchObject({
      kind: "fixed_ceiling",
      allowance_kind: "parser",
      limit: 256 * 1024 ** 2,
      unit: "bytes",
    });
    expect(projected.details?.reported_limits).toEqual({
      max_expanded_bytes: 256 * 1024 ** 2,
      required_expanded_bytes: 300 * 1024 ** 2,
    });
  },
);

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s names the ZIP decoder window, not the metadata read allowance, for a large-window library",
  async (operation) => {
    const root = await createTestTempDirectory("rea-flutter-zstd-");
    const path = join(root, "zstd-window.apk");
    const { content, compressed } = zstandardWindowFrameFixture(0x90);
    await writeFile(
      path,
      zstandardZipFixture(content, {
        compressed,
        name: "lib/arm64-v8a/libapp.so",
      }),
    );
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("expected a decoder window refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected.code).toBe("resource_constraint");
    expect(projected.details?.refusal).toMatchObject({
      kind: "fixed_ceiling",
      allowance: "The ZIP Zstandard decoder window allowance",
      limit: 128 * 1024 ** 2,
      unit: "bytes",
    });
    expect(projected.remediation.action).toBe(
      analysisRefusalRemediation({
        kind: "fixed_ceiling",
        operation,
        ceiling: ZIP_ZSTANDARD_WINDOW_CEILING,
      }),
    );
  },
);

it("refuses snapshot names without exported definitions", async () => {
  const image = aotImage();
  const table = Number(
    image.readBigUInt64LE(Number(image.readBigUInt64LE(0x28)) + 64 + 0x18),
  );
  image[table + 5] = 2;
  image.writeUInt16LE(0, table + 24 + 6);
  image[table + 2 * 24 + 4] = 0;
  image[table + 3 * 24 + 5] = 1;
  await expect(analyzeImage(image, "inspect_dart_aot")).rejects.toMatchObject({
    _tag: "AnalysisTargetFailureError",
  });
});

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s retains a reader whose close failed before removing its root",
  async (operation) => {
    const path = await buildApk("reader-close.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const readers = new Set<ZipArtifactReader>();
    const originalClose = ZipArtifactReader.prototype.close;
    let failClose = true;
    const close = vi
      .spyOn(ZipArtifactReader.prototype, "close")
      .mockImplementation(async function (this: ZipArtifactReader) {
        readers.add(this);
        if (failClose) throw new Error("file handle close refused");
        await originalClose.call(this);
      });
    const removeRoot = vi.fn((root: string) =>
      realRm(root, { recursive: true, force: true }),
    );
    interceptFlutterRootRemoval(removeRoot);
    const provider = new FlutterBuildProvider();
    onTestFinished(async () => {
      failClose = false;
      await provider.close();
      for (const reader of readers) await originalClose.call(reader);
      close.mockRestore();
    });
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("Expected retained reader cleanup");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.partialObservation).toMatchObject({ operation });
    expect(removeRoot).not.toHaveBeenCalled();
    let cleanupFailure: unknown;
    try {
      await provider.close();
    } catch (cause) {
      cleanupFailure = cause;
    }
    expect(cleanupFailure).toBeInstanceOf(ProviderCleanupError);
    expect(cleanupFailure).toMatchObject({
      operation: "close_flutter_build",
      cleanupResources: [expect.stringContaining("rea-flutter-")],
      diagnostics: {
        reason: expect.stringContaining("file handle close refused"),
        retained_roots: [
          {
            path: expect.stringContaining("rea-flutter-"),
            failures: [
              { message: expect.stringContaining("file handle close refused") },
            ],
          },
        ],
      },
    });
    expect(removeRoot).not.toHaveBeenCalled();
    failClose = false;
    await provider.close();
    expect(close).toHaveBeenCalledTimes(3);
    expect(removeRoot).toHaveBeenCalledTimes(1);
  },
);

it("qualifies unlabeled Dart-shaped strings as candidates", async () => {
  const candidate = "1.2.3 (stable) (unrelated string)";
  const path = await buildApk("dart-pattern.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    {
      path: "lib/arm64-v8a/libflutter.so",
      bytes: Buffer.concat([libflutter(), Buffer.from(`\0${candidate}\0`)]),
    },
  ]);
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  if (!result.ok) throw result.error;
  const value = flutterResultSchemas.identify_flutter_build.parse(
    result.value.result,
  );
  expect(value.abis[0]?.libflutter.dart_version).toBe(candidate);
  expect(result.value.limitations.join(" ")).toContain(
    "a matching unrelated string may be reported",
  );
});

it("reports omitted Dart labels independently of toolchain labels", async () => {
  const path = await buildApk("dart-label.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    {
      path: "lib/arm64-v8a/libflutter.so",
      bytes: Buffer.concat([
        libflutter(),
        Buffer.from(`Dart VM version:${"x".repeat(201)}\0`),
      ]),
    },
  ]);
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  if (!result.ok) throw result.error;
  const value = flutterResultSchemas.identify_flutter_build.parse(
    result.value.result,
  );
  expect(value.coverage).toBe("partial");
  expect(value.abis[0]?.libflutter).toMatchObject({
    dart_version: null,
    dart_version_capped: true,
    toolchain_capped: false,
  });
});

it.each([0, 1, 2, 3])(
  "retains failed local file-handle closure at acquisition stage %i",
  async (stage) => {
    const path = await buildApk("file-close.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const owners: OwnedFileHandle[] = [];
    const originalClose = OwnedFileHandle.prototype.close;
    let failing = true;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (!owners.includes(this)) owners.push(this);
        if (failing && owners[stage] === this)
          throw new Error("handle close refused");
        await originalClose.call(this);
      });
    const removeRoot = vi.fn((root: string) =>
      realRm(root, { recursive: true, force: true }),
    );
    interceptFlutterRootRemoval(removeRoot);
    const provider = new FlutterBuildProvider();
    onTestFinished(async () => {
      failing = false;
      await provider.close();
      for (const owner of owners) await originalClose.call(owner);
      close.mockRestore();
    });
    const result = await provider.execute({
      operation: "inspect_dart_aot",
      input: { path },
    });
    expect(result.ok).toBe(false);
    expect(removeRoot).not.toHaveBeenCalled();
    await expect(provider.close()).rejects.toBeInstanceOf(ProviderCleanupError);
    failing = false;
    await provider.close();
    expect(removeRoot).toHaveBeenCalledTimes(1);
  },
);

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s rejects duplicate real ZIP members before extracting either occurrence",
  async (operation) => {
    const path = await createDuplicateFlutterApk();
    const extract = vi.spyOn(ZipArtifactReader.prototype, "open");
    onTestFinished(() => extract.mockRestore());
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("Duplicate libraries must be refused");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            message: expect.stringContaining(
              `duplicate Flutter library members: ${path}:`,
            ),
          },
        ],
      },
    });
    expect(extract).not.toHaveBeenCalled();
  },
);

it.each([
  ["identify_flutter_build", "ABI", 32, "apk_limits.abi_count"],
  ["inspect_dart_aot", "ABI", 32, "apk_limits.abi_count"],
  ["identify_flutter_build", "path", 1024, "apk_limits.library_path_bytes"],
  ["inspect_dart_aot", "prefixed path", 1024, "apk_limits.library_path_bytes"],
] as const)(
  "%s refuses %s metadata expansion before opening empty libraries",
  async (operation, shape, limit, parameter) => {
    const path = await buildApk(
      "many-abis.apk",
      shape === "ABI"
        ? Array.from({ length: 33 }, (_, index) => ({
            path: `lib/abi_${String(index)}/libapp.so`,
            bytes: Buffer.alloc(0),
          }))
        : [
            {
              path:
                shape === "prefixed path"
                  ? `${"./".repeat(512)}lib/x86/libapp.so`
                  : `lib/${"a".repeat(1024)}/libapp.so`,
              bytes: Buffer.alloc(0),
            },
          ],
    );
    const extract = vi.spyOn(ZipArtifactReader.prototype, "open");
    onTestFinished(() => extract.mockRestore());
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("ABI expansion must be refused");
    const projected = projectAnalysisError(result.error);
    expect(projected.code).toBe("resource_constraint");
    expect(projected.details?.limit).toMatchObject({
      control_kind: "parameter",
      parameter,
      effective_value: limit,
    });
    expect(extract).not.toHaveBeenCalled();
  },
);

it.each(["identify_flutter_build", "inspect_dart_aot"] as const)(
  "%s uses the selected path in malformed-APK diagnostics",
  async (operation) => {
    const root = await createTestTempDirectory("rea-flutter-malformed-");
    const path = join(root, "selected.apk");
    await writeFile(path, "not a ZIP");
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("Malformed APK must be refused");
    const error = projectAnalysisError(result.error);
    expect(error).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ message: expect.stringContaining(path) }] },
    });
    expect(JSON.stringify(error)).not.toContain("input.apk");
  },
);

const expectSelectionIssue = async (
  provider: FlutterBuildProvider,
  path: string,
  message: string,
): Promise<void> => {
  for (const operation of [
    "identify_flutter_build",
    "inspect_dart_aot",
  ] as const) {
    const result = await provider.execute({ operation, input: { path } });
    if (result.ok) throw new Error("A non-file APK selection must fail");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["path"],
            reason: "invalid_format",
            message: `${message}: ${path}`,
          },
        ],
      },
    });
  }
};

it("names a missing or non-file APK selection instead of blaming package bytes", async () => {
  const root = await createTestTempDirectory("rea-flutter-selection-");
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  await expectSelectionIssue(
    provider,
    join(root, "absent.apk"),
    "Selected APK does not exist",
  );
  await expectSelectionIssue(
    provider,
    root,
    "Selected APK is not a regular file",
  );
});

it.skipIf(process.platform === "win32")(
  "names an unopenable Unix socket APK selection as a non-file",
  async () => {
    const root = await createTestTempDirectory("rea-flutter-socket-");
    const socketPath = join(root, "s.sock");
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(socketPath, resolve));
    onTestFinished(
      () => new Promise<void>((resolve) => socket.close(() => resolve())),
    );
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    await expectSelectionIssue(
      provider,
      socketPath,
      "Selected APK is not a regular file",
    );
  },
);

it.each(["EACCES", "EPERM"] as const)(
  "preserves %s at the shared source admission boundary",
  async (code) => {
    const admitted = vi
      .spyOn(regularFile, "openRegularFile")
      .mockRejectedValue(Object.assign(new Error("denied"), { code }));
    onTestFinished(() => admitted.mockRestore());
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    for (const operation of [
      "identify_flutter_build",
      "inspect_dart_aot",
    ] as const) {
      const result = await provider.execute({
        operation,
        input: { path: "/selected.apk" },
      });
      if (result.ok) throw new Error("Denied read must fail");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "access_denied",
      });
    }
  },
);

it.each(["EACCES", "EPERM"] as const)(
  "preserves %s during opened-source reads and path revalidation",
  async (code) => {
    const path = await buildApk("source-denied.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const original = regularFile.openRegularFile;
    const cause = Object.assign(new Error("source denied"), { code });
    for (const stage of ["read", "revalidate"] as const) {
      const provider = new FlutterBuildProvider();
      onTestFinished(() => provider.close());
      const admitted = vi
        .spyOn(regularFile, "openRegularFile")
        .mockImplementation(async (...args) => {
          const descriptor = await original(...args);
          const { handle } = descriptor;
          if (stage === "read")
            vi.spyOn(handle, "read").mockRejectedValueOnce(cause);
          return descriptor;
        });
      const pathStat =
        stage === "revalidate"
          ? vi.spyOn(fsPromises, "stat").mockRejectedValueOnce(cause)
          : undefined;
      try {
        const result = await provider.execute({
          operation: "identify_flutter_build",
          input: { path },
        });
        if (result.ok) throw new Error("Denied source must fail");
        expect(projectAnalysisError(result.error).code).toBe("access_denied");
        expect(result.error.cause).toBe(cause);
      } finally {
        admitted.mockRestore();
        pathStat?.mockRestore();
      }
    }
  },
);

it("detects same-size source rewrites with restored mtime through the opened descriptor", async () => {
  const path = await buildApk("changing.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  const before = await stat(path);
  const content = await readFile(path);
  const nativeAdmission = regularFile.openRegularFile;
  const admitted = vi
    .spyOn(regularFile, "openRegularFile")
    .mockImplementation(async (...args) => {
      const descriptor = await nativeAdmission(...args);
      const { handle } = descriptor;
      const nativeRead = handle.read.bind(handle);
      let rewritten = false;
      vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
        const result = await nativeRead(...readArgs);
        if (!rewritten) {
          rewritten = true;
          await new Promise((resolve) => setTimeout(resolve, 10));
          await writeFile(path, content);
          await utimes(path, before.atime, before.mtime);
        }
        return result;
      });
      return descriptor;
    });
  onTestFinished(() => admitted.mockRestore());
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  if (result.ok) throw new Error("Concurrent source rewrite must fail");
  expect(projectAnalysisError(result.error).code).toBe("artifact_changed");
});

it("refuses truncated hash-candidate evidence and includes five-character tokens", async () => {
  const image = aotImage();
  Buffer.from("Login\0").copy(image, 0x2300);
  const aot = await analyzeImage(image, "inspect_dart_aot");
  expect(
    flutterResultSchemas.inspect_dart_aot.parse(aot.result).string_pool
      .class_like_tokens,
  ).toContain("Login");
  const bytes = Buffer.concat(
    Array.from({ length: 65 }, (_, index) =>
      snapshotSection(index.toString(16).padStart(32, "0")),
    ),
  );
  const path = await buildApk("many-hashes.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes },
  ]);
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  if (result.ok) throw new Error("Incomplete candidate set must be explicit");
  const projected = projectAnalysisError(result.error);
  expect(projected.code).toBe("resource_constraint");
  expect(projected.details?.limit).toMatchObject({
    control_kind: "parameter",
    parameter: "apk_limits.snapshot_hash_candidates",
    effective_value: 64,
    unit: "count",
  });
  const raised = await provider.execute({
    operation: "identify_flutter_build",
    input: { path, apk_limits: { snapshot_hash_candidates: 65 } },
  });
  if (!raised.ok) throw raised.error;
  expect(
    flutterResultSchemas.identify_flutter_build.parse(raised.value.result)
      .abis[0]?.libapp.snapshot_hash_candidates,
  ).toEqual(
    Array.from({ length: 65 }, (_, index) =>
      index.toString(16).padStart(32, "0"),
    ),
  );
});

it.each([
  { outcome: "fulfilled", reason: { caller: "stop during source copy" } },
  { outcome: "rejected", reason: { caller: "stop during source copy" } },
  { outcome: "fulfilled", reason: Number.NaN },
  { outcome: "rejected", reason: Number.NaN },
  { outcome: "rejected", reason: 0 },
] as const)(
  "preserves a $outcome source copy outcome when cancellation arrives in flight (reason=$reason)",
  async ({ outcome, reason }) => {
    const path = await buildApk("copy-cancel.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const controller = new AbortController();
    const physical = Object.assign(new Error("source read failed"), {
      code: "EIO",
    });
    const nativeAdmission = regularFile.openRegularFile;
    const admitted = vi
      .spyOn(regularFile, "openRegularFile")
      .mockImplementation(async (...args) => {
        const descriptor = await nativeAdmission(...args);
        const { handle } = descriptor;
        const nativeRead = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
          const result = await nativeRead(...readArgs);
          controller.abort(reason);
          if (outcome === "rejected") throw physical;
          return result;
        });
        return descriptor;
      });
    onTestFinished(() => admitted.mockRestore());
    const removeRoot = vi.fn((root: string) =>
      realRm(root, { recursive: true, force: true }),
    );
    interceptFlutterRootRemoval(removeRoot);
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute(
      { operation: "identify_flutter_build", input: { path } },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Cancelled copying must fail");
    if (outcome === "rejected") {
      expect(result.error).not.toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(physical);
      const primaryCode = projectAnalysisError(result.error).code;
      const finalize = (signal: AbortSignal) =>
        finishAnalysisCommand(
          async () => result,
          { close: () => provider.close() },
          "flutter",
          "identify_flutter_build",
          signal,
        );
      for (let attempt = 0; attempt < 2; attempt++) {
        const finalized = await finalize(controller.signal);
        expect(finalized).toMatchObject({
          ok: false,
          error: {
            code: primaryCode,
            details: { secondary_failures: [{ code: "cancelled" }] },
          },
        });
        expect(result.error.cause).toBe(physical);
        expect(result.error.secondaryFailures).toHaveLength(1);
        expect(result.error.secondaryFailures[0]?.cause).toBe(reason);
      }
      if (Object.is(reason, 0)) {
        const otherCaller = new AbortController();
        otherCaller.abort(-0);
        await finalize(otherCaller.signal);
        expect(result.error.secondaryFailures).toHaveLength(2);
        expect(Object.is(result.error.secondaryFailures[0]?.cause, 0)).toBe(
          true,
        );
        expect(Object.is(result.error.secondaryFailures[1]?.cause, -0)).toBe(
          true,
        );
        expect(result.error.cause).toBe(physical);
      }
    } else {
      expect(projectAnalysisError(result.error).code).toBe("cancelled");
      expect(result.error.cause).toBe(reason);
    }
    expect(removeRoot).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["source", "Error", "EIO"],
  ["image", "Error", "EIO"],
  ["source", "AbortError", "EIO"],
  ["image", "AbortError", "EIO"],
  ["source", "Error", "ABORT_ERR"],
  ["image", "Error", "ABORT_ERR"],
] as const)(
  "preserves a rejected %s read with %s/%s when the exact physical error is also the abort reason",
  async (stage, name, code) => {
    const path = await buildApk("same-physical-reason.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    const originalBytes = await readFile(path);
    const controller = new AbortController();
    const physical = Object.assign(new Error("physical read failed"), {
      name,
      code,
    });
    const rejectRead = (
      handle: Awaited<ReturnType<typeof fsPromises.open>>,
    ) => {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(async (...args) => {
        await read(...args);
        controller.abort(physical);
        throw physical;
      });
    };
    if (stage === "source") {
      const original = regularFile.openRegularFile;
      vi.spyOn(regularFile, "openRegularFile").mockImplementation(
        async (...args) => {
          const admitted = await original(...args);
          rejectRead(admitted.handle);
          return admitted;
        },
      );
    } else {
      const original = fsPromises.open;
      vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        const handle = await original(...args);
        if (
          typeof args[0] === "string" &&
          args[0].endsWith(`${sep}libapp.so`) &&
          args[1] === "r"
        )
          rejectRead(handle);
        return handle;
      });
    }
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const removeRoot = vi.fn((root: string) =>
      realRm(root, { recursive: true, force: true }),
    );
    interceptFlutterRootRemoval(removeRoot);
    const provider = new FlutterBuildProvider();
    onTestFinished(() => provider.close());
    const result = await provider.execute(
      { operation: "inspect_dart_aot", input: { path } },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected a physical read failure");
    expect(controller.signal.reason).toBe(physical);
    expect(result.error).not.toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(physical);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(removeRoot).toHaveBeenCalledOnce();
    expect((await readFile(path)).equals(originalBytes)).toBe(true);
  },
);

it.each([false, true])(
  "reports actual nonempty-root removal failure and resolves its exact error after retry (cancel=%s)",
  async (cancel) => {
    const path = await buildApk("retained-root.apk", [
      { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
    ]);
    let refuse = true;
    let retainedRoot = "";
    const controller = new AbortController();
    const reason = { caller: "cancel during refused cleanup" };
    const controlProvider = new FlutterBuildProvider();
    const control = await createFlutterBuildAnalysisService(
      controlProvider,
    ).execute("identify_flutter_build", { path });
    await controlProvider.close();
    if (!control.ok) throw control.error;
    interceptFlutterRootRemoval(async (root) => {
      retainedRoot = root;
      if (refuse) {
        if (cancel) controller.abort(reason);
        await rmdir(root);
      } else await realRm(root, { recursive: true, force: true });
    });
    const provider = new FlutterBuildProvider();
    onTestFinished(async () => {
      refuse = false;
      await provider.close();
    });
    const result = await provider.execute(
      { operation: "identify_flutter_build", input: { path } },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected owned cleanup failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual([retainedRoot]);
    expect(result.error.partialObservation).toEqual(control.value);
    if (cancel) expect(result.error.cleanupPrimary?.cause).toBe(reason);
    await expect(stat(join(retainedRoot, "input.apk"))).resolves.toBeDefined();
    let retryFailure: unknown;
    try {
      await provider.close();
    } catch (cause) {
      retryFailure = cause;
    }
    expect(retryFailure).toBeInstanceOf(ProviderCleanupError);
    refuse = false;
    await provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupResources).toEqual([]);
    expect(retryFailure).toMatchObject({
      cleanupIncomplete: false,
      cleanupResources: [],
    });
    await expect(stat(retainedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("drains admitted snapshot work before close and fences later execution", async () => {
  const path = await buildApk("drain-root.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  let reached!: () => void;
  let proceed!: () => void;
  const boundary = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const original = ZipArtifactReader.prototype.open;
  const list = vi
    .spyOn(ZipArtifactReader.prototype, "open")
    .mockImplementation(async function (
      this: ZipArtifactReader,
      ...args: Parameters<typeof original>
    ) {
      reached();
      await barrier;
      return original.apply(this, args);
    });
  const removeRoot = vi.fn((root: string) =>
    realRm(root, { recursive: true, force: true }),
  );
  interceptFlutterRootRemoval(removeRoot);
  const provider = new FlutterBuildProvider();
  onTestFinished(async () => {
    proceed();
    list.mockRestore();
    await provider.close();
  });
  const running = provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  await boundary;
  let closed = false;
  const closing = provider.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  expect(removeRoot).not.toHaveBeenCalled();
  proceed();
  expect((await running).ok).toBe(true);
  await closing;
  expect(removeRoot).toHaveBeenCalledTimes(1);
  expect(
    (
      await provider.execute({
        operation: "identify_flutter_build",
        input: { path },
      })
    ).ok,
  ).toBe(false);
});

it("preserves source admission failure when cancellation arrives during its root cleanup", async () => {
  const root = await createTestTempDirectory("flutter-primary-");
  const controller = new AbortController();
  interceptFlutterRootRemoval(async (path) => {
    await realRm(path, { recursive: true, force: true });
    controller.abort({ caller: "late cleanup cancellation" });
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const result = await provider.execute(
    {
      operation: "identify_flutter_build",
      input: { path: join(root, "absent.apk") },
    },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected missing selected source");
  expect(result.error).not.toBeInstanceOf(AnalysisCancelledError);
  expect(result.error).toMatchObject({ _tag: "AnalysisInputError" });
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("retains mixed-root cleanup diagnostics and releases aggregate errors only after every root recovers", async () => {
  const path = await buildApk("mixed-roots.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  const roots: string[] = [];
  const allowed = new Set<string>();
  interceptFlutterRootRemoval(async (root) => {
    if (!roots.includes(root)) roots.push(root);
    if (!allowed.has(root)) await rmdir(root);
    else await realRm(root, { recursive: true, force: true });
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(async () => {
    roots.forEach((root) => allowed.add(root));
    await provider.close();
  });
  const [first, second] = await Promise.all([
    provider.execute({ operation: "identify_flutter_build", input: { path } }),
    provider.execute({ operation: "identify_flutter_build", input: { path } }),
  ]);
  expect(first.ok || second.ok).toBe(false);
  if (first.ok || second.ok) throw new Error("Expected both cleanup owners");
  let aggregate: unknown;
  try {
    await provider.close();
  } catch (cause) {
    aggregate = cause;
  }
  expect(aggregate).toMatchObject({
    operation: "close_flutter_build",
    cause: expect.objectContaining({
      errors: expect.arrayContaining(
        roots.map((root) =>
          expect.objectContaining({ cleanupResources: [root] }),
        ),
      ),
    }),
    cleanupIncomplete: true,
    cleanupResources: expect.arrayContaining(roots),
    diagnostics: {
      retained_roots: expect.arrayContaining(
        roots.map((root) => ({
          path: root,
          failures: [expect.objectContaining({ code: "ENOTEMPTY" })],
        })),
      ),
    },
  });
  allowed.add(first.error.cleanupResources[0]!);
  await expect(provider.close()).rejects.toBeInstanceOf(ProviderCleanupError);
  expect(first.error.cleanupIncomplete).toBe(false);
  expect(second.error.cleanupIncomplete).toBe(true);
  expect(aggregate).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: second.error.cleanupResources,
  });
  allowed.add(second.error.cleanupResources[0]!);
  await provider.close();
  expect(second.error.cleanupIncomplete).toBe(false);
  expect(aggregate).toMatchObject({
    cleanupIncomplete: false,
    cleanupResources: [],
  });
});

it("retries retained cleanup before admitting replacement snapshots", async () => {
  const path = await buildApk("blocked-roots.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  const roots = new Set<string>();
  let refuse = true;
  interceptFlutterRootRemoval(async (root) => {
    roots.add(root);
    if (refuse) await rmdir(root);
    else await realRm(root, { recursive: true, force: true });
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(async () => {
    refuse = false;
    await provider.close();
  });
  const first = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  const blocked = await provider.execute({
    operation: "identify_flutter_build",
    input: { path },
  });
  expect(roots.size).toBe(1);
  expect(blocked.ok).toBe(false);
  if (first.ok || blocked.ok) throw new Error("Expected retained cleanup");
  expect(blocked.error.cleanupResources).toEqual(first.error.cleanupResources);
  refuse = false;
  expect(
    (
      await provider.execute({
        operation: "identify_flutter_build",
        input: { path },
      })
    ).ok,
  ).toBe(true);
  expect(first.error.cleanupIncomplete).toBe(false);
  expect(blocked.error.cleanupIncomplete).toBe(false);
  expect(roots.size).toBe(2);
});

it("does not create a replacement snapshot when cancelled during cleanup retry", async () => {
  const path = await buildApk("cancel-cleanup-retry.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  const roots = new Set<string>();
  const controller = new AbortController();
  const reason = { caller: "cancel during cleanup retry" };
  let attempts = 0;
  interceptFlutterRootRemoval(async (root) => {
    roots.add(root);
    attempts++;
    if (attempts === 1) await rmdir(root);
    else {
      controller.abort(reason);
      await realRm(root, { recursive: true, force: true });
    }
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const request = {
    operation: "identify_flutter_build" as const,
    input: { path },
  };
  const first = await provider.execute(request);
  if (first.ok) throw new Error("Expected retained cleanup");
  const cancelled = await provider.execute(request, {
    signal: controller.signal,
  });
  if (cancelled.ok) throw new Error("Expected cancellation");
  expect(projectAnalysisError(cancelled.error).code).toBe("cancelled");
  expect(cancelled.error.cause).toBe(reason);
  expect(first.error.cleanupIncomplete).toBe(false);
  expect(roots.size).toBe(1);
});

it.each([false, true])(
  "retains the exact late cancellation alongside a completed failure (cleanup fails: %s)",
  async (cleanupFails) => {
    const path = await buildApk("unsupported-late-cancel.apk", []);
    const controller = new AbortController();
    const reason = { caller: "cancel during snapshot cleanup" };
    let refuse = cleanupFails;
    interceptFlutterRootRemoval(async (root) => {
      controller.abort(reason);
      if (refuse) await rmdir(root);
      else await realRm(root, { recursive: true, force: true });
    });
    const provider = new FlutterBuildProvider();
    onTestFinished(async () => {
      refuse = false;
      await provider.close();
    });
    const result = await provider.execute(
      { operation: "inspect_dart_aot", input: { path } },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected unsupported package failure");
    const primary = result.error.cleanupPrimary ?? result.error;
    expect(primary).not.toBeInstanceOf(AnalysisCancelledError);
    expect(
      primary.secondaryFailures.some((failure) => failure.cause === reason),
    ).toBe(true);
    expect(result.error.cleanupIncomplete).toBe(cleanupFails);
    refuse = false;
    await provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
  },
);

it("retains cancellation when a prior failed root cannot be retired on admission", async () => {
  const path = await buildApk("blocked-cleanup-abort.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: aotImage() },
  ]);
  const controller = new AbortController();
  const reason = { caller: "abort during failed retry" };
  let refuse = true;
  let attempts = 0;
  interceptFlutterRootRemoval(async (root) => {
    attempts += 1;
    if (refuse) {
      if (attempts === 2) controller.abort(reason);
      await rmdir(root);
    } else await realRm(root, { recursive: true, force: true });
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(async () => {
    refuse = false;
    await provider.close();
  });
  const request = {
    operation: "identify_flutter_build" as const,
    input: { path },
  };
  const first = await provider.execute(request);
  if (first.ok) throw new Error("Expected retained root");
  const retry = await provider.execute(request, { signal: controller.signal });
  if (retry.ok) throw new Error("Expected failed retry");
  expect(retry.error.cleanupIncomplete).toBe(true);
  expect(
    retry.error.secondaryFailures.some((failure) => failure.cause === reason),
  ).toBe(true);
  refuse = false;
  await provider.close();
  expect(retry.error.cleanupIncomplete).toBe(false);
});

it("preserves a completed analysis failure through refused cleanup and late cancellation", async () => {
  const path = await buildApk("unsupported-cleanup.apk", []);
  const controlProvider = new FlutterBuildProvider();
  const control = await controlProvider.execute({
    operation: "inspect_dart_aot",
    input: { path },
  });
  await controlProvider.close();
  if (control.ok) throw new Error("Expected unsupported package control");
  const controller = new AbortController();
  let refuse = true;
  interceptFlutterRootRemoval(async (root) => {
    if (refuse) {
      controller.abort({ caller: "late failed cleanup" });
      await rmdir(root);
    } else await realRm(root, { recursive: true, force: true });
  });
  const provider = new FlutterBuildProvider();
  onTestFinished(async () => {
    refuse = false;
    await provider.close();
  });
  const result = await provider.execute(
    { operation: "inspect_dart_aot", input: { path } },
    { signal: controller.signal },
  );
  if (result.ok) throw new Error("Expected primary and cleanup failure");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(projectAnalysisError(result.error.cleanupPrimary!)).toMatchObject(
    projectAnalysisError(control.error),
  );
  expect(result.error.cleanupPrimary).not.toBeInstanceOf(
    AnalysisCancelledError,
  );
  refuse = false;
  await provider.close();
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(projectAnalysisError(result.error)).toMatchObject(
    projectAnalysisError(control.error),
  );
});

it("recovers omitted Dart pool strings through selection and per-call admission without changing source identity", async () => {
  const packages = Array.from(
    { length: 1001 },
    (_, index) => `package:many/file${String(index).padStart(4, "0")}.dart`,
  );
  const tail = "package:tail/omitted.dart";
  const longUri = `package:long/${"x".repeat(1100)}.dart`;
  const longToken = `LongToken${"A".repeat(130)}`;
  const tokens = Array.from(
    { length: 2001 },
    (_, index) => `Class${String(index).padStart(4, "0")}`,
  );
  const isolate = Buffer.concat([
    snapshotSection(REFERENCE_HASH),
    Buffer.from(
      `\0${[...packages, tail, longUri, ...tokens, longToken].join("\0")}\0`,
    ),
  ]);
  const image = Buffer.alloc(0x2000 + isolate.length + 16);
  buildElf64Image([
    { name: "_kDartVmSnapshotData", value: 0x1000, size: 52 },
    { name: "_kDartVmSnapshotInstructions", value: 0x1800, size: 16 },
    { name: "_kDartIsolateSnapshotData", value: 0x2000, size: isolate.length },
    {
      name: "_kDartIsolateSnapshotInstructions",
      value: 0x2000 + isolate.length,
      size: 16,
    },
  ]).copy(image);
  snapshotSection(REFERENCE_HASH).copy(image, 0x1000);
  isolate.copy(image, 0x2000);
  const path = await buildApk("pool-headroom.apk", [
    { path: "lib/arm64-v8a/libapp.so", bytes: image },
  ]);
  const provider = new FlutterBuildProvider();
  onTestFinished(() => provider.close());
  const service = createFlutterBuildAnalysisService(provider);
  const inspect = async (pool_policy?: Record<string, unknown>) => {
    const result = await service.execute("inspect_dart_aot", {
      path,
      ...(pool_policy === undefined ? {} : { pool_policy }),
    });
    if (!result.ok) throw result.error;
    return {
      evidence: result.value,
      report: flutterResultSchemas.inspect_dart_aot.parse(
        result.value.normalized_result,
      ),
    };
  };
  const limited = await inspect();
  expect(limited.report.string_pool.package_uris).toHaveLength(500);
  expect(limited.report.string_pool.class_like_tokens).toHaveLength(2000);
  expect(limited.report.string_pool.package_uris).not.toContain(tail);
  expect(limited.report.string_pool.package_uris).not.toContain(longUri);
  expect(limited.report.string_pool.class_like_tokens).not.toContain(longToken);
  expect(limited.report.string_pool.coverage).toBe("partial");
  expect(
    limited.evidence.limitations.some((text) =>
      text.includes("pool_policy.run_bytes=1024"),
    ),
  ).toBe(true);
  const control = (budget: string, unit: "bytes" | "count", value: number) => ({
    control_kind: "parameter",
    parameter: `pool_policy.${budget}`,
    effective_value: value,
    unit,
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: value,
    applies_at: "next_call",
  });
  expect(
    [...(limited.report.string_pool.limits ?? [])].sort((left, right) =>
      left.parameter.localeCompare(right.parameter),
    ),
  ).toEqual([
    control("run_bytes", "bytes", 1024),
    control("token_bytes", "bytes", 128),
    control("token_limit", "count", 2000),
    control("uri_limit", "count", 500),
  ]);
  expect(limited.evidence.limitations.join(" ")).not.toContain("--pool-policy");
  const selected = await inspect({ contains: "package:tail/" });
  expect(selected.report.string_pool.package_uris).toEqual([tail]);
  expect(selected.report.string_pool.package_uri_count_at_least).toBe(1);
  const recovered = await inspect({
    uri_limit: 1003,
    token_limit: 2002,
    run_bytes: 2048,
    token_bytes: 256,
  });
  expect(recovered.report.string_pool.package_uris).toHaveLength(1003);
  expect(recovered.report.string_pool.package_uris).toContain(tail);
  expect(recovered.report.string_pool.package_uris).toContain(longUri);
  expect(recovered.report.string_pool.class_like_tokens).toContain(longToken);
  expect(recovered.report.string_pool.coverage).toBe("complete");
  expect(recovered.report.string_pool).not.toHaveProperty("limits");
  expect(selected.report.target).toEqual(limited.report.target);
  expect(recovered.report.libapp.sha256).toEqual(limited.report.libapp.sha256);
  expect(recovered.evidence.parameters.pool_policy).toEqual({
    uri_limit: 1003,
    token_limit: 2002,
    run_bytes: 2048,
    token_bytes: 256,
  });
  const rejected = await service.execute("inspect_dart_aot", {
    path,
    pool_policy: { uri_limit: 0 },
  });
  expect(rejected.ok).toBe(false);
});
