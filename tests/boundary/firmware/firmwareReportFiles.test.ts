import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi, onTestFinished } from "vitest";

import {
  inventoryFirmwareOutput,
  FirmwareFileAccess,
} from "../../../src/firmware/FirmwareFiles.js";
import { readFirmwareCommandReport } from "../../../src/firmware/FirmwareCommand.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { AnalysisCleanupLease } from "../../../src/resources/AnalysisCleanupLease.js";
import { firmwareFailureDialect } from "../../../src/firmware/FirmwareFailures.js";
import { classifyProviderFailure } from "../../../src/providers/classifyProviderFailure.js";
import {
  FIRMWARE_LIMITS,
  extractionReportBytes,
} from "../../../src/firmware/FirmwareRelease.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { AnalysisResourceConstraintError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { SafeOutputTree } from "../../../src/resources/SafeOutputTree.js";
import {
  normalizeBinwalkReport,
  normalizeUnblobReport,
} from "../../../src/firmware/FirmwareReports.js";
import {
  firmwareResultSchemas,
  firmwareRequestSchema,
  MAX_FIRMWARE_STAGING_ENTRIES,
} from "../../../src/domain/firmware/firmwareAnalysis.js";
import { createHash } from "node:crypto";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const firmwareFailure = (
  cause: unknown,
  context: Parameters<typeof firmwareFailureDialect>[0],
) => classifyProviderFailure(cause, firmwareFailureDialect(context));

it.each([
  ["invalid leading byte", [0xff]],
  ["incomplete sequence", [0xe2, 0x82]],
  ["overlong sequence", [0xc0, 0xaf]],
  ["encoded surrogate", [0xed, 0xa0, 0x80]],
])(
  "rejects complete JSON containing %s without repairing producer bytes",
  async (_name, bytes) => {
    const root = await createTestTempDirectory("rea-firmware-report-");
    const path = join(root, "report.json");
    await writeFile(
      path,
      Buffer.concat([
        Buffer.from('{"description":"'),
        Buffer.from(bytes),
        Buffer.from('"}'),
      ]),
    );
    await expect(
      new FirmwareFileAccess().report(path, "inspect_firmware_regions"),
    ).rejects.toMatchObject({
      _tag: "AnalysisOutputError",
      reason: "Tool report is not valid complete JSON",
    });
  },
);

it.each([
  ["missing", "Report was not created", async () => {}],
  ["empty", "Report is empty", (path: string) => writeFile(path, "")],
  [
    "invalid_json",
    "Tool report is not valid complete JSON",
    (path: string) => writeFile(path, '[{"Analysis":'),
  ],
  [
    "oversized",
    `Report exceeded ${FIRMWARE_LIMITS.reportBytes} bytes`,
    (path: string) =>
      writeFile(path, Buffer.alloc(FIRMWARE_LIMITS.reportBytes + 1, 0x20)),
  ],
  [
    "not_regular_file",
    "Report is not a regular file",
    (path: string) => mkdir(path),
  ],
] as const)(
  "keeps report state %s after a successful exit distinct from an empty scan",
  async (state, reason, prepare) => {
    const root = await createTestTempDirectory("rea-firmware-report-");
    const path = join(root, "report.json");
    await prepare(path);
    const failure: unknown = await readFirmwareCommandReport({
      path,
      engine: "binwalk",
      operation: "inspect_firmware_regions",
      fileSizeCeiling: Number.MAX_SAFE_INTEGER,
      execution: {
        stdout: { text: "", bytes: 0, observedBytes: 0 },
        stderr: { text: "", bytes: 0, observedBytes: 0 },
        exit_code: 0,
        signal: null,
        command: "/opt/binwalk",
        args: ["--quiet", "--log", path, "/work/firmware.bin"],
        resource_limiter: "/usr/bin/prlimit",
      },
      files: new FirmwareFileAccess(),
    }).catch((cause: unknown) => cause);
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected a typed report failure");
    const projected = projectAnalysisError(failure);
    expect(projected).toMatchObject({
      code: "unreadable_output",
      retryable: false,
      message: expect.stringContaining("not an empty or complete result"),
      details: {
        reason: `binwalk exited 0 without a usable report: ${reason}`,
        diagnostics: {
          report_state: state,
          report_path: path,
          command: "/opt/binwalk",
          args: ["--quiet", "--log", path, "/work/firmware.bin"],
          resource_limiter: "/usr/bin/prlimit",
          exit_code: 0,
          signal: null,
          stdout_bytes: 0,
          stderr_bytes: 0,
        },
      },
    });
    expect(projected.message).not.toContain("rea doctor");
    expect(projected.remediation.action).toContain("diagnostics.report_state");
    expect(projected.remediation.action).toContain("cannot be replayed as-is");
    if (state === "oversized") {
      expect(projected.remediation.action).toContain("no runtime override");
      expect(projected.remediation.action).toMatch(
        /unchanged request.*fails/iu,
      );
      expect(projected.remediation.action).not.toContain(
        "Rerun the same REA request",
      );
      expect(projected.message).toContain("no runtime override");
      expect(projected.message).not.toContain("Rerun the same REA request");
    } else {
      expect(projected.remediation.action).toContain(
        "replacing every private path",
      );
      expect(projected.remediation.action).toContain(
        "Rerun the same REA request",
      );
      expect(projected.remediation.action).not.toMatch(
        /unchanged request.*fails/iu,
      );
    }
  },
);

it("preserves valid Unicode and a literal replacement character in producer JSON", async () => {
  const root = await createTestTempDirectory("rea-firmware-report-");
  const path = join(root, "report.json");
  const report = { description: "固件 🧩 \ufffd", path: "/输入/firmware.bin" };
  await writeFile(path, JSON.stringify(report));
  expect(
    await new FirmwareFileAccess().report(path, "inspect_firmware_regions"),
  ).toEqual(report);
});

it("orders extracted firmware paths by code point independently of host locale", async () => {
  const root = await createTestTempDirectory("rea-firmware-inventory-");
  await mkdir(join(root, "Lib"));
  for (const path of ["a.bin", "z.bin", "\u00e4.bin", "B.bin", "Lib/x.bin"])
    await writeFile(join(root, path), "");
  const entries = await inventoryFirmwareOutput(
    root,
    1024,
    16,
    Number.MAX_SAFE_INTEGER,
    "inspect_firmware_regions",
  );
  expect(entries.map(({ relativePath }) => relativePath)).toEqual([
    "B.bin",
    "Lib/x.bin",
    "a.bin",
    "z.bin",
    "\u00e4.bin",
  ]);
});

it.skipIf(process.platform !== "linux")(
  "refuses raw filenames that cannot round-trip through UTF-8 instead of omitting their bytes",
  async () => {
    const root = await createTestTempDirectory("rea-firmware-raw-name-");
    await writeFile(
      Buffer.concat([
        Buffer.from(`${root}/bad`),
        Buffer.from([0xff]),
        Buffer.from(".bin"),
      ]),
      "123",
    );
    await writeFile(join(root, "good.bin"), "1234");
    await expect(
      inventoryFirmwareOutput(
        root,
        4,
        10,
        Number.MAX_SAFE_INTEGER,
        "extract_firmware",
      ),
    ).rejects.toMatchObject({
      _tag: "AnalysisOutputError",
      diagnostics: { raw_name_hex: "626164ff2e62696e" },
    });
  },
);

it("counts directories against the editable staging-entry limit", async () => {
  const root = await createTestTempDirectory("rea-firmware-staging-");
  await mkdir(join(root, "dir"));
  await writeFile(join(root, "file"), "1");
  const failure: unknown = await inventoryFirmwareOutput(
    root,
    10,
    1,
    Number.MAX_SAFE_INTEGER,
    "extract_firmware",
  ).catch((cause: unknown) => cause);
  if (!(failure instanceof AnalysisResourceConstraintError))
    throw new Error("Expected an entry capacity failure", { cause: failure });

  const projected = projectAnalysisError(failure);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    details: { resource: "capacity", reported_limits: { max_output_files: 1 } },
  });
  expect(projected.details?.limit).toMatchObject({
    parameter: "max_output_files",
    effective_value: 1,
    maximum: MAX_FIRMWARE_STAGING_ENTRIES,
  });
  expect(projected.remediation.action).toContain(
    `Pass a larger max_output_files on the next extract_firmware call (range 1..${String(MAX_FIRMWARE_STAGING_ENTRIES)})`,
  );
});

it("refuses a staged file that reaches the producer's per-file limit", async () => {
  const root = await createTestTempDirectory("rea-firmware-file-limit-");
  await writeFile(join(root, "below"), "123");
  await expect(
    inventoryFirmwareOutput(root, 1024, 10, 4, "extract_firmware"),
  ).resolves.toEqual([expect.objectContaining({ size: 3 })]);
  await writeFile(join(root, "reached"), "1234");
  const failure: unknown = await inventoryFirmwareOutput(
    root,
    1024,
    10,
    4,
    "extract_firmware",
  ).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(failure).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "file-size",
    reportedLimits: { file_size_bytes: 4 },
    retryable: false,
  });
  if (!(failure instanceof AnalysisResourceConstraintError)) throw failure;
  expect(failure.remediationAction).toMatch(
    /inherited.*4-byte file-size limit.*RLIMIT_FSIZE/iu,
  );
  expect(failure.remediationAction).toMatch(
    /raise the file-size limit.*ulimit -f/iu,
  );
  expect(failure.remediationAction).toMatch(
    /analysis_timeout_ms does not raise it/iu,
  );
  expect(failure.remediationAction).toMatch(/unchanged request fails/iu);
});

it("attributes missing sources to the selected path without relabeling snapshot destination failure", async () => {
  const root = await createTestTempDirectory("rea-firmware-source-");
  const files = new FirmwareFileAccess();
  const request = (path: string) =>
    firmwareRequestSchema.parse({
      operation: "inspect_firmware_regions",
      input: { path },
    });
  await expect(
    files.snapshot(
      request(join(root, "absent")),
      root,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    _tag: "AnalysisInputError",
    issues: [{ path: ["path"], reason: "invalid_value" }],
  });
  const source = join(root, "source");
  await writeFile(source, "firmware");
  await expect(
    files.snapshot(
      request(source),
      join(root, "missing-workspace"),
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await files.close();
});

it("does not activate an abort-bound source during awaited destination setup", async () => {
  const root = await createTestTempDirectory("rea-firmware-publish-abort-");
  const source = join(root, "source");
  const bytes = Buffer.from("firmware");
  await writeFile(source, bytes);
  const files = new FirmwareFileAccess();
  const tree = await SafeOutputTree.create(join(root, "published"));
  const controller = new AbortController();
  const reason = { stop: "during destination setup" };
  const write = tree.write.bind(tree);
  const spy = vi.spyOn(tree, "write").mockImplementation(async (...args) => {
    controller.abort(reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return write(...args);
  });
  try {
    await expect(
      files.publish(
        {
          path: source,
          relativePath: "nested/file",
          kind: "file",
          size: bytes.length,
          linkTarget: null,
        },
        createHash("sha256").update(bytes).digest("hex"),
        tree,
        controller.signal,
      ),
    ).rejects.toMatchObject({ reason: "cancelled", cause: reason });
  } finally {
    spy.mockRestore();
    await tree.rollback();
    await files.close();
  }
  await expect(access(join(root, "published"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(Buffer.compare(await readFile(source), bytes)).toBe(0);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps denied source access distinct from invalid paths and producer failures",
  async () => {
    const root = await createTestTempDirectory("rea-firmware-source-denial-");
    const source = join(root, "input");
    await writeFile(source, "firmware", { mode: 0o000 });
    const files = new FirmwareFileAccess();
    try {
      await expect(
        files.snapshot(
          firmwareRequestSchema.parse({
            operation: "inspect_firmware_regions",
            input: { path: source },
          }),
          root,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        _tag: "AnalysisAccessDeniedError",
        path: source,
        systemCode: "EACCES",
      });
    } finally {
      await chmod(source, 0o600);
      await files.close();
    }
  },
);

it("retains unfamiliar Unblob report members from JSON files through public diagnostics", async () => {
  const root = await createTestTempDirectory("rea-firmware-report-metadata-");
  const inputPath = join(root, "input.bin");
  const reportPath = join(root, "report.json");
  const sha256 = "a".repeat(64);
  const unfamiliar: unknown = JSON.parse(
    '{"__typename__":"FutureReport","__proto__":{"source":"local","empty":null},"constructor":false,"prototype":0,"nested":{"__proto__":"retained"}}',
  );
  const record = {
    task: { path: inputPath, depth: 0, blob_id: "", is_multi_file: false },
    reports: [
      { __typename__: "HashReport", sha256 },
      {
        __typename__: "StatReport",
        path: inputPath,
        size: 4,
        is_dir: false,
        is_file: true,
        is_link: false,
        link_target: null,
      },
      unfamiliar,
    ],
    subtasks: [],
  };
  await writeFile(reportPath, JSON.stringify([record]));
  const files = new FirmwareFileAccess();
  try {
    const raw = await files.report(reportPath, "extract_firmware");
    const normalized = normalizeUnblobReport(raw, {
      inputPath,
      outputRoot: join(root, "output"),
      sha256,
      length: 4,
      offset: 0,
      maxDepth: 3,
    });
    const diagnostics =
      firmwareResultSchemas.extract_firmware.shape.diagnostics.parse(
        normalized.diagnostics,
      );
    expect(JSON.stringify(diagnostics)).toBe(
      JSON.stringify([{ input_path: "$input", report: unfamiliar }]),
    );
    expect(normalized.coverage).toBe("partial");
    for (const malformed of [{}, { __typename__: null }, { __typename__: 1 }]) {
      expect(() =>
        normalizeUnblobReport(
          [{ ...record, reports: [...record.reports.slice(0, 2), malformed] }],
          {
            inputPath,
            outputRoot: join(root, "output"),
            sha256,
            length: 4,
            offset: 0,
            maxDepth: 3,
          },
        ),
      ).toThrow(
        expect.objectContaining({
          issues: [
            expect.objectContaining({
              path: [0, "reports", 2],
              message: "Expected report __typename__ string",
            }),
          ],
        }),
      );
    }
  } finally {
    await files.close();
  }
});

it("rejects Binwalk extraction activity under every own JSON member", async () => {
  const root = await createTestTempDirectory(
    "rea-firmware-report-extractions-",
  );
  const reportPath = join(root, "report.json");
  const inputPath = join(root, "input.bin");
  const files = new FirmwareFileAccess();
  try {
    for (const extractions of [
      "{}",
      '{"__proto__":null}',
      '{"ordinary":false}',
    ]) {
      await writeFile(
        reportPath,
        `[{"Analysis":{"file_path":${JSON.stringify(inputPath)},"file_map":[],"extractions":${extractions}}}]`,
      );
      const raw = await files.report(reportPath, "inspect_firmware_regions");
      const normalize = () => normalizeBinwalkReport(raw, inputPath, 4);
      if (extractions === "{}") expect(normalize()).toEqual([]);
      else expect(normalize).toThrow("Expected one inspection-only report");
    }
  } finally {
    await files.close();
  }
});

it.each([false, true])(
  "retains completed command output after report read failure (cleanup pending: %s)",
  async (pending) => {
    const lease = new AnalysisCleanupLease(async () => {});
    const reader = pending
      ? ArtifactReaderFailure.withCleanup(
          new Error("report read failed"),
          { reason: "close failed", resources: ["/work/report"] },
          undefined,
          [lease],
        )
      : new ArtifactReaderFailure("io", "report read failed");
    const files = new FirmwareFileAccess();
    vi.spyOn(files, "report").mockRejectedValue(reader);
    const cause: unknown = await readFirmwareCommandReport({
      path: "/work/report",
      engine: "binwalk",
      operation: "inspect_firmware_regions",
      fileSizeCeiling: Number.MAX_SAFE_INTEGER,
      files,
      execution: {
        stdout: { text: "found output", bytes: 12, observedBytes: 12 },
        stderr: { text: "warning", bytes: 7, observedBytes: 7 },
        exit_code: 0,
        signal: null,
        command: "/opt/binwalk",
        args: [],
        resource_limiter: "/usr/bin/prlimit",
      },
    }).catch((failure: unknown) => failure);
    const failure = firmwareFailure(cause, {
      engine: "binwalk",
      operation: "inspect_firmware_regions",
    });
    expect(
      projectAnalysisError(failure).details?.captured_output,
    ).toMatchObject({
      stdout: "found output",
      stderr: "warning",
      stdout_bytes: 12,
      stderr_bytes: 7,
      exit_code: 0,
    });
    if (pending) {
      expect(failure.cleanupIncomplete).toBe(true);
      await lease.release();
      expect(failure.cleanupIncomplete).toBe(false);
    }
    await files.close();
  },
);

it("retains the analysis timeout and command output while report cleanup is pending and after retry", async () => {
  const deadlineSignal = new AbortController();
  const reason = new Error("analysis deadline");
  deadlineSignal.abort(reason);
  const lease = new AnalysisCleanupLease(async () => {});
  const reader = ArtifactReaderFailure.withCleanup(
    new ArtifactReaderFailure("cancelled", "deadline interrupted report read", {
      cause: reason,
    }),
    { reason: "close failed", resources: ["/work/report"] },
    {
      kind: "file-snapshot-hash",
      path: "/work/report",
      sha256: "a".repeat(64),
      bytes: 12,
    },
    [lease],
  );
  const files = new FirmwareFileAccess();
  vi.spyOn(files, "report").mockRejectedValue(reader);
  const failure: unknown = await readFirmwareCommandReport({
    path: "/work/report",
    engine: "binwalk",
    operation: "inspect_firmware_regions",
    fileSizeCeiling: Number.MAX_SAFE_INTEGER,
    files,
    deadline: {
      phase: "analysis",
      timeoutMs: 42,
      signal: deadlineSignal.signal,
      expiresAtMs: 0,
    },
    execution: {
      stdout: { text: "found output", bytes: 12, observedBytes: 12 },
      stderr: { text: "warning", bytes: 7, observedBytes: 7 },
      exit_code: 0,
      signal: null,
      command: "/opt/binwalk",
      args: [],
      resource_limiter: "/usr/bin/prlimit",
    },
  }).catch((cause: unknown) => cause);
  if (!(failure instanceof AnalysisError))
    throw new Error("Expected typed report failure");
  expect(failure.cleanupIncomplete).toBe(true);
  expect(failure.partialObservation).toMatchObject({
    kind: "file-snapshot-hash",
    path: "/work/report",
  });
  expect(projectAnalysisError(failure).details?.captured_output).toMatchObject({
    stdout: "found output",
    stderr: "warning",
    exit_code: 0,
  });
  await lease.release();
  expect(failure.cleanupIncomplete).toBe(false);
  expect(
    projectAnalysisError(failure).details?.partial_observation,
  ).toMatchObject({ kind: "file-snapshot-hash", path: "/work/report" });
  expect(projectAnalysisError(failure)).toMatchObject({
    code: "provider_timeout",
    details: {
      timeout_ms: 42,
      captured_output: {
        stdout: "found output",
        stderr: "warning",
        exit_code: 0,
      },
    },
  });
  await files.close();
});

const extractionReport = async (
  bytes: number,
  maxOutputFiles: number,
  exitCode: 0 | 1,
  fileSizeCeiling = Number.MAX_SAFE_INTEGER,
) => {
  const root = await createTestTempDirectory("rea-firmware-report-");
  const path = join(root, "report.json");
  await writeFile(path, JSON.stringify("x".repeat(bytes - 2)));
  const files = new FirmwareFileAccess();
  onTestFinished(() => files.close());
  return readFirmwareCommandReport({
    path,
    engine: "unblob",
    operation: "extract_firmware",
    fileSizeCeiling,
    outputBudget: { bytes: 1024, entries: maxOutputFiles },
    execution: {
      stdout: { text: "", bytes: 0, observedBytes: 0 },
      stderr: { text: "", bytes: 0, observedBytes: 0 },
      exit_code: exitCode,
      signal: null,
      command: "/opt/unblob",
      args: ["--report", path],
      resource_limiter: "/usr/bin/prlimit",
    },
    files,
  }).catch((cause: unknown) => cause);
};

it("allows an extraction report to grow with the files the caller permits", async () => {
  const bytes = extractionReportBytes(1);
  expect(bytes).toBeGreaterThan(FIRMWARE_LIMITS.reportBytes);
  expect(await extractionReport(bytes, 1, 1)).toHaveLength(bytes - 2);
  expect(await extractionReport(bytes + 1, 2, 0)).toHaveLength(bytes - 1);
});

it.each([0, 1] as const)(
  "names the setting that allows a larger extraction report after exit %i",
  async (exitCode) => {
    const failure = await extractionReport(
      extractionReportBytes(1) + 1,
      1,
      exitCode,
    );
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected a typed report failure");
    const projected = projectAnalysisError(failure);
    expect(projected).toMatchObject({
      code: "unreadable_output",
      retryable: false,
      details: { diagnostics: { report_state: "oversized" } },
    });
    expect(projected.remediation.action).toContain(
      `${String(extractionReportBytes(1))} bytes for max_output_files 1. For a larger report, increase max_output_files above 1.`,
    );
    expect(projected.remediation.action).not.toContain("no runtime override");
    expect(projected.remediation.action).not.toContain("RLIMIT_FSIZE");
    expect(projected.message.includes("exited successfully")).toBe(
      exitCode === 0,
    );
  },
);

it.each([0, 1] as const)(
  "names the inherited file-size limit that may have cut a report short after exit %i",
  async (exitCode) => {
    const inherited = 64 * 1024;
    const failure = await extractionReport(inherited, 1, exitCode, inherited);
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected a typed report failure");
    const projected = projectAnalysisError(failure);
    expect(projected).toMatchObject({
      code: "unreadable_output",
      details: { diagnostics: { report_state: "oversized" } },
    });
    expect(projected.remediation.action).toContain(
      `REA inherited a ${String(inherited)}-byte file-size limit (RLIMIT_FSIZE)`,
    );
    expect(projected.remediation.action).not.toContain("max_output_files");
    expect(
      await extractionReport(inherited - 1, 1, exitCode, inherited),
    ).toHaveLength(inherited - 3);
  },
);

it("names both file limits when neither increase alone admits the report", async () => {
  const reportBytes = extractionReportBytes(1) + 1;
  const failure = await extractionReport(reportBytes, 1, 0, reportBytes);
  if (!(failure instanceof AnalysisError))
    throw new Error("Expected a typed report failure");
  const projected = projectAnalysisError(failure);
  expect(projected).toMatchObject({
    code: "unreadable_output",
    details: { diagnostics: { report_state: "oversized" } },
  });
  expect(projected.remediation.action).toContain("RLIMIT_FSIZE");
  expect(projected.remediation.action).toContain(
    "increase max_output_files above 1",
  );
  expect(await extractionReport(reportBytes, 2, 0, reportBytes)).toBeInstanceOf(
    AnalysisError,
  );
  expect(
    await extractionReport(reportBytes, 1, 0, reportBytes + 1),
  ).toBeInstanceOf(AnalysisError);
  expect(
    await extractionReport(reportBytes, 2, 0, reportBytes + 1),
  ).toHaveLength(reportBytes - 2);
});
