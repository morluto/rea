import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/server";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it as test, vi } from "vitest";
import { expectProviderLaunchCleanup } from "../../support/process/expectProviderLaunchCleanup.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { firmwareFixture } from "../../fixtures/firmware/provider.js";
import { firmwareResultSchemas } from "../../../src/domain/firmware/firmwareAnalysis.js";
import { FirmwareAnalysisService } from "../../../src/application/firmware/FirmwareAnalysisService.js";
import { FIRMWARE_LIMITS } from "../../../src/firmware/FirmwareRelease.js";
import { FirmwareProvider } from "../../../src/firmware/FirmwareProvider.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { FIRMWARE_TOOL_CONTRACTS } from "../../../src/contracts/firmware/firmwareToolContracts.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { SafeOutputTree } from "../../../src/resources/SafeOutputTree.js";
import { SafeOutputTreeCreationFailure } from "../../../src/resources/SafeOutputTreeCreationFailure.js";

const stageGapsWithContinuations = (
  result: ReturnType<typeof firmwareResultSchemas.extract_firmware.parse>,
) => {
  const instructions = new Map(
    result.extraction_continuations.map(({ id, instruction }) => [
      id,
      instruction,
    ]),
  );
  return result.extraction_gaps
    .filter(({ kind }) => kind !== "unclassified-range")
    .map(({ continuation_id, ...gap }) => {
      const instruction = instructions.get(continuation_id);
      if (instruction === undefined)
        throw new Error("Missing recovery instruction");
      return { ...gap, continuation: instruction };
    });
};

const extractFixture = (fixture: Awaited<ReturnType<typeof firmwareFixture>>) =>
  fixture.service.execute("extract_firmware", {
    path: fixture.path,
    output_directory: fixture.output,
  });

const directoryCloseFailure = vi.hoisted(() => ({
  mode: "off" as "off" | "transient" | "persistent",
  attempts: 0,
  parent: "",
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    open: async (...args: Parameters<typeof filesystem.open>) => {
      const handle = await filesystem.open(...args);
      if (
        directoryCloseFailure.mode !== "off" &&
        String(args[0]) === directoryCloseFailure.parent &&
        (await handle.stat()).isDirectory()
      ) {
        const close = handle.close.bind(handle);
        let attempted = false;
        handle.close = async () => {
          directoryCloseFailure.attempts += 1;
          if (
            directoryCloseFailure.mode === "persistent" ||
            (directoryCloseFailure.mode === "transient" && !attempted)
          ) {
            attempted = true;
            throw new Error("injected published directory close failure");
          }
          await close();
        };
      }
      return handle;
    },
  };
});

const delivery = createToolResultDelivery(STDIO_DEFAULT_MAX_BUFFER_SIZE);

const it = test.skipIf(process.platform !== "linux");

it("keeps cleanup-failure state local to the selected factory instance", async () => {
  const failed = await firmwareFixture("cleanup-failure");
  const healthy = await firmwareFixture();
  const failure = await failed.service.execute("inspect_firmware_regions", {
    path: failed.path,
  });
  expect(failure).toMatchObject({
    ok: false,
    error: { cleanupIncomplete: true },
  });
  const result = await healthy.service.execute("inspect_firmware_regions", {
    path: healthy.path,
  });
  expect(result.ok).toBe(true);
  await expectProviderLaunchCleanup(healthy.launches);
});

it("binds region observations to exact bytes and preserves provider-reported uncertainty", async () => {
  const fixture = await firmwareFixture();
  const result = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.inspect_firmware_regions.parse(
    result.value.normalized_result,
  );
  expect(normalized.engine).toMatchObject({
    name: "binwalk",
    version: "3.1.0",
    executable_path: fixture.commands.binwalk,
  });
  expect(normalized.regions[0]).toMatchObject({
    offset: 2,
    reported_size: 4,
    size_basis: "provider_reported_validation_unknown",
  });
  expect(result.value.subject?.local_path).toBe(fixture.path);
  expect(fileIdentity(result.value.subject).format).toBe("file");
  expect(result.value.raw_result).toMatchObject({
    report: [{ Analysis: { file_map: [{ id: "hit" }] } }],
  });
  expect(fixture.launches[3]?.args).toEqual(
    expect.arrayContaining([
      `--as=${String(FIRMWARE_LIMITS.addressSpaceBytes)}:${String(FIRMWARE_LIMITS.addressSpaceBytes)}`,
      "--threads",
      "1",
    ]),
  );
  await expectProviderLaunchCleanup(fixture.launches);
});

it.each(["wrong-input", "bounds"])(
  "rejects a mismatched or out-of-bounds inspection: %s",
  async (mode) => {
    const fixture = await firmwareFixture(mode);
    const result = await fixture.service.execute("inspect_firmware_regions", {
      path: fixture.path,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
    await expectProviderLaunchCleanup(fixture.launches);
  },
);

it("extracts a selected interval with verified file identity and parent-byte lineage", async () => {
  const fixture = await firmwareFixture();
  const result = await fixture.service.execute("extract_firmware", {
    path: fixture.path,
    output_directory: fixture.output,
    range: { offset: 2, length: 4 },
  });
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(normalized.engine).toMatchObject({
    name: "unblob",
    version: "26.6.4",
    executable_path: fixture.commands.unblob,
  });
  expect(normalized.selection).toMatchObject({ offset: 2, length: 4 });
  const unclassified = normalized.extraction_gaps.filter(
    ({ kind }) => kind === "unclassified-range",
  );
  expect(unclassified).toEqual([
    expect.objectContaining({
      input_path: "$output/rootfs/config",
      range: { offset: 0, length: 14 },
      root_file_range: null,
    }),
  ]);
  expect(
    normalized.extraction_continuations.find(
      ({ id }) => id === unclassified[0]?.continuation_id,
    )?.instruction,
  ).toContain("published child");

  expect(normalized.files[0]).toMatchObject({
    relative_path: "rootfs/config",
    size: 14,
    original_file_range: null,
    runtime_address: null,
  });
  expect(normalized.chunks[0]?.root_file_range).toEqual({
    offset: 2,
    length: 4,
  });
  expect(normalized.derivations[0]).toMatchObject({
    parent_path: "$input",
    child_path: "$output/rootfs/config",
    handler: "gzip",
    parent_file_range: { offset: 0, length: 4 },
  });
  expect(await readFile(normalized.files[0]?.path ?? "", "utf8")).toBe(
    "firmware=true\n",
  );
  expect(fixture.launches[3]?.args).toEqual(
    expect.arrayContaining(["--process-num", "1", "--randomness-depth", "0"]),
  );
  expect(fixture.launches[3]?.args).not.toContain("--no-sandbox");
  await expectProviderLaunchCleanup(fixture.launches);
});

it("retains a setup-failed publication tree for provider cleanup retry", async () => {
  const fixture = await firmwareFixture();
  const createTree = SafeOutputTree.create.bind(SafeOutputTree);
  let cleanupAttempts = 0;
  let retained: AnalysisError | undefined;
  const create = vi
    .spyOn(SafeOutputTree, "create")
    .mockImplementationOnce(async (outputRoot, platform) => {
      const tree = await createTree(outputRoot, platform);
      const rollbackTree = tree.rollback.bind(tree);
      vi.spyOn(tree, "rollback").mockImplementation(async () => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1)
          throw new Error("injected first cleanup failure");
        return rollbackTree();
      });
      throw new SafeOutputTreeCreationFailure(
        new Error("injected post-acquisition setup failure"),
        tree,
      );
    });
  try {
    const result = await fixture.service.execute("extract_firmware", {
      path: fixture.path,
      output_directory: fixture.output,
      range: { offset: 2, length: 4 },
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        cleanupIncomplete: true,
        cleanupResources: expect.arrayContaining([fixture.output]),
      },
    });
    if (result.ok) throw new Error("Expected retained publication cleanup");
    retained = result.error;
    expect(projectAnalysisError(retained).code).toBe("cleanup_incomplete");
    expect(JSON.stringify(projectAnalysisError(retained))).toContain(
      "injected post-acquisition setup failure",
    );
    await expect(access(fixture.output)).resolves.toBeUndefined();
  } finally {
    create.mockRestore();
  }
  await fixture.close();
  expect(cleanupAttempts).toBe(2);
  expect(retained?.cleanupIncomplete).toBe(false);
  await expect(access(fixture.output)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("returns firmware output after a transient published-directory close failure", async () => {
  const fixture = await firmwareFixture();
  const closeFailure = injectPublishedDirectoryCloseFailure(false);
  try {
    const result = await fixture.service.execute("extract_firmware", {
      path: fixture.path,
      output_directory: fixture.output,
      range: { offset: 2, length: 4 },
    });
    if (!result.ok) throw result.error;
    const normalized = firmwareResultSchemas.extract_firmware.parse(
      result.value.normalized_result,
    );
    expect(normalized.output_directory).toBe(fixture.output);
    expect(await readFile(normalized.files[0]?.path ?? "", "utf8")).toBe(
      "firmware=true\n",
    );
    expect(closeFailure.attempts()).toBeGreaterThanOrEqual(2);
  } finally {
    closeFailure.restore();
  }
});

it("retains the complete firmware result when published output cleanup stays uncertain", async () => {
  const fixture = await firmwareFixture();
  let retained: AnalysisError | undefined;
  const closeFailure = injectPublishedDirectoryCloseFailure(true);
  try {
    const result = await fixture.service.execute("extract_firmware", {
      path: fixture.path,
      output_directory: fixture.output,
      range: { offset: 2, length: 4 },
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        cleanupIncomplete: true,
        partialObservation: {
          kind: "firmware",
          result: {
            output_directory: fixture.output,
            files: [
              expect.objectContaining({
                relative_path: "rootfs/config",
                size: 14,
              }),
            ],
          },
        },
      },
    });
    if (result.ok) throw new Error("Expected unresolved descriptor cleanup");
    expect(result.error).toBeInstanceOf(AnalysisError);
    retained = result.error;
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        partial_observation: {
          kind: "firmware",
          result: { output_directory: fixture.output },
        },
      },
    });
    expect(await readFile(`${fixture.output}/rootfs/config`, "utf8")).toBe(
      "firmware=true\n",
    );
    expect(closeFailure.attempts()).toBeGreaterThanOrEqual(2);
  } finally {
    closeFailure.restore();
  }
  await fixture.close();
  expect(retained?.cleanupIncomplete).toBe(false);
  expect(await readFile(`${fixture.output}/rootfs/config`, "utf8")).toBe(
    "firmware=true\n",
  );
});

it("shares recovery prose across distinct unknown chunk identities", async () => {
  const fixture = await firmwareFixture("many-unknown");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  const gaps = normalized.extraction_gaps.filter(
    ({ kind }) => kind === "unknown-chunk-handler",
  );
  expect(gaps).toHaveLength(1000);
  expect(new Set(gaps.map(({ provider_id }) => provider_id)).size).toBe(1000);
  const ids = new Set(gaps.map(({ continuation_id }) => continuation_id));
  expect(ids.size).toBe(1);
  const instruction = normalized.extraction_continuations.find(({ id }) =>
    ids.has(id),
  );
  expect(instruction?.instruction).toContain("inspect_firmware_regions");
});

it("retains a task dependency failure when the producer names no executable", async () => {
  const fixture = await firmwareFixture("unnamed-dependency");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(stageGapsWithContinuations(normalized)).toEqual([
    {
      kind: "missing-extractor-dependency",
      input_path: "$input",
      relative_path: null,
      handler: null,
      provider_id: null,
      range: null,
      root_file_range: null,
      dependencies: [],
      continuation: expect.stringContaining("identity is unavailable"),
    },
  ]);
});

it("preserves an unnamed dependency failure on its owning chunk", async () => {
  const fixture = await firmwareFixture("unnamed-chunk-dependency");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(stageGapsWithContinuations(normalized)).toEqual([
    {
      kind: "missing-extractor-dependency",
      input_path: "$input",
      relative_path: null,
      handler: "gzip",
      provider_id: "gzip-id",
      range: { offset: 0, length: 18 },
      root_file_range: { offset: 0, length: 18 },
      dependencies: [],
      continuation: expect.stringContaining("identity is unavailable"),
    },
  ]);
});

it("routes a nested unknown chunk through its published child", async () => {
  const fixture = await firmwareFixture("nested-unknown");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(stageGapsWithContinuations(normalized)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "unknown-chunk-handler",
        input_path: "$output/rootfs/config",
        provider_id: "unknown-id",
        range: { offset: 0, length: 14 },
        root_file_range: null,
        continuation: expect.stringContaining(
          "published child named by this gap's input_path",
        ),
      }),
    ]),
  );
  expect(stageGapsWithContinuations(normalized)[0]?.continuation).toContain(
    "only if Binwalk is configured with REA_BINWALK_COMMAND",
  );
  expect(stageGapsWithContinuations(normalized)[0]?.continuation).toContain(
    "unavailable without configured Binwalk",
  );
});

it("retains every eligible child in a maximum-depth continuation", async () => {
  const fixture = await firmwareFixture("depth-reentry");
  const result = await fixture.service.execute("extract_firmware", {
    path: fixture.path,
    output_directory: fixture.output,
    max_depth: 10,
  });
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  const gap = stageGapsWithContinuations(normalized).find(
    ({ kind, input_path }) =>
      kind === "depth-limited" && input_path === "$output/rootfs/config",
  );
  expect(gap?.continuation).toContain(
    JSON.stringify(`${fixture.output}/rootfs/config/inner.gz`),
  );
  expect(gap?.continuation).toContain(
    JSON.stringify(`${fixture.output}/rootfs/config/second.gz`),
  );
});

it("withholds the nested rerun advice when the published child exceeds the input limit", async () => {
  const fixture = await firmwareFixture("nested-unknown-oversized");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(stageGapsWithContinuations(normalized)).toEqual([
    {
      kind: "unknown-chunk-handler",
      input_path: "$output/rootfs/config",
      relative_path: null,
      handler: null,
      provider_id: "unknown-id",
      range: { offset: 0, length: 14 },
      root_file_range: null,
      dependencies: [],
      continuation: expect.stringContaining(
        "cannot accept it as a fresh input",
      ),
    },
  ]);
});

it.each([
  ["depth", 10, "rerun extract_firmware"],
  ["depth-orphan", 10, "cannot be restarted"],
] as const)(
  "bounds the maximum-depth continuation by a usable published child (%s)",
  async (mode, maxDepth, expected) => {
    const fixture = await firmwareFixture(mode);
    const result = await fixture.service.execute("extract_firmware", {
      path: fixture.path,
      output_directory: fixture.output,
      max_depth: maxDepth,
    });
    if (!result.ok) throw result.error;
    const normalized = firmwareResultSchemas.extract_firmware.parse(
      result.value.normalized_result,
    );
    expect(normalized.depth_limited_paths.length).toBeGreaterThan(0);
    expect(
      stageGapsWithContinuations(normalized).filter(
        (gap) => gap.kind === "depth-limited",
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "depth-limited",
          continuation: expect.stringContaining(expected),
        }),
      ]),
    );
  },
);

it("reports a failed multi-file stage as an extractor-failure gap", async () => {
  const fixture = await firmwareFixture("multi-file-failure");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(stageGapsWithContinuations(normalized)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "extractor-failure",
        input_path: "$input",
        handler: "tar",
        provider_id: "mf-id",
        range: null,
        root_file_range: null,
      }),
    ]),
  );
});

it.each(["task-error", "task-warning"])(
  "preserves standalone diagnostic recovery without inventing stage ownership: %s",
  async (mode) => {
    const fixture = await firmwareFixture(mode);
    const result = await extractFixture(fixture);
    if (!result.ok) throw result.error;
    const normalized = firmwareResultSchemas.extract_firmware.parse(
      result.value.normalized_result,
    );
    const failures = stageGapsWithContinuations(normalized).filter(
      (gap) => gap.kind === "extractor-failure",
    );
    expect(normalized.diagnostics).toContainEqual(
      expect.objectContaining({
        input_path: "$input",
        report: expect.objectContaining({
          __typename__:
            mode === "task-error"
              ? "UnknownError"
              : "ExtractCommandFailedReport",
        }),
      }),
    );
    if (mode === "task-error") {
      expect(failures).toEqual([
        expect.objectContaining({
          input_path: "$input",
          handler: null,
          provider_id: null,
          range: null,
          root_file_range: null,
          dependencies: [],
          continuation: expect.stringContaining("diagnostics"),
        }),
      ]);
    } else expect(failures).toEqual([]);
    await expectProviderLaunchCleanup(fixture.launches);
  },
);

it("retains independent failures beside dependencies at each extraction owner", async () => {
  const fixture = await firmwareFixture("mixed-failures");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  const gaps = stageGapsWithContinuations(normalized);
  expect(gaps).toHaveLength(4);
  for (const provider_id of ["gzip-id", "mixed-id"]) {
    const owned = gaps.filter((gap) => gap.provider_id === provider_id);
    expect(owned.map((gap) => gap.kind).sort()).toEqual([
      "extractor-failure",
      "missing-extractor-dependency",
    ]);
    for (const gap of owned) {
      expect(gap.input_path).toBe("$input");
      expect(gap.range).toEqual(
        provider_id === "mixed-id" ? null : normalized.chunks[0]?.range,
      );
    }
  }
  expect(normalized.chunks[0]?.extraction_failed).toBe(true);
  await expectProviderLaunchCleanup(fixture.launches);
});

it("carries the owning multi-file stage on a task-level dependency gap", async () => {
  const fixture = await firmwareFixture("multi-file-dependency");
  const result = await extractFixture(fixture);
  if (!result.ok) throw result.error;
  const normalized = firmwareResultSchemas.extract_firmware.parse(
    result.value.normalized_result,
  );
  expect(stageGapsWithContinuations(normalized)).toEqual([
    {
      kind: "missing-extractor-dependency",
      input_path: "$input",
      relative_path: null,
      handler: "squashfs",
      provider_id: "sq-id",
      range: null,
      root_file_range: null,
      dependencies: ["sasquatch"],
      continuation: expect.stringContaining("installs nothing"),
    },
  ]);
  expect(normalized.diagnostics).toEqual([
    expect.objectContaining({ stage: "squashfs" }),
  ]);
});

const injectPublishedDirectoryCloseFailure = (persistent: boolean) => {
  directoryCloseFailure.attempts = 0;
  const commit = SafeOutputTree.prototype.commit;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "commit")
    .mockImplementation(async function (this: SafeOutputTree) {
      directoryCloseFailure.mode = persistent ? "persistent" : "transient";
      directoryCloseFailure.parent = dirname(this.outputRoot);
      await commit.call(this);
    });
  return {
    attempts: () => directoryCloseFailure.attempts,
    restore: () => {
      directoryCloseFailure.mode = "off";
      directoryCloseFailure.parent = "";
      spy.mockRestore();
    },
  };
};

it.each(["depth", "dependency", "link"])(
  "reports partial extraction for %s without losing inline results",
  async (mode) => {
    const fixture = await firmwareFixture(mode);
    const result = await extractFixture(fixture);
    if (!result.ok) throw result.error;
    const normalized = firmwareResultSchemas.extract_firmware.parse(
      result.value.normalized_result,
    );
    expect(normalized.coverage).toBe("partial");
    expect(normalized.files).toHaveLength(1);
    if (mode === "depth")
      expect(normalized.depth_limited_paths).toEqual(["$output/rootfs/config"]);
    if (mode === "depth")
      expect(stageGapsWithContinuations(normalized)).toEqual([
        {
          kind: "depth-limited",
          input_path: "$output/rootfs/config",
          relative_path: null,
          handler: null,
          provider_id: null,
          range: null,
          root_file_range: null,
          dependencies: [],
          continuation: expect.stringMatching(
            /max_depth.*fresh output_directory/u,
          ),
        },
      ]);
    if (mode === "dependency")
      expect(normalized.diagnostics).toEqual([
        {
          input_path: "$input",
          stage: "gzip",
          missing_dependencies: ["sasquatch"],
          report: {
            __typename__: "ExtractorDependencyNotFoundReport",
            severity: "ERROR",
            dependencies: ["sasquatch"],
          },
        },
      ]);
    if (mode === "dependency")
      expect(stageGapsWithContinuations(normalized)).toEqual([
        {
          kind: "missing-extractor-dependency",
          input_path: "$input",
          relative_path: null,
          handler: "gzip",
          provider_id: "gzip-id",
          range: { offset: 0, length: 18 },
          root_file_range: { offset: 0, length: 18 },
          dependencies: ["sasquatch"],
          continuation: expect.stringContaining("installs nothing"),
        },
      ]);
    const linkLimitation = expect.stringContaining(
      "Unblob rewrites absolute targets relative to the extraction root",
    );
    if (mode === "link")
      expect(result.value.limitations).toContainEqual(linkLimitation);
    else expect(result.value.limitations).not.toContainEqual(linkLimitation);
    if (mode === "link") {
      expect(normalized.unpublished_entries).toEqual([
        {
          relative_path: "escape",
          kind: "symlink",
          link_target: "/etc/passwd",
          link_target_hex: Buffer.from("/etc/passwd", "utf8").toString("hex"),
        },
      ]);
      expect(stageGapsWithContinuations(normalized)).toEqual([
        {
          kind: "unpublished-entry",
          input_path: "$output/escape",
          relative_path: "escape",
          handler: null,
          provider_id: null,
          range: null,
          root_file_range: null,
          dependencies: [],
          continuation: expect.stringContaining("metadata"),
        },
      ]);
      await expect(access(`${fixture.output}/escape`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    await expectProviderLaunchCleanup(fixture.launches);
  },
);

it("distinguishes a real output file named $input from the selected original", async () => {
  const fixture = await firmwareFixture("reserved-name");
  const outcome = await extractFixture(fixture);
  if (!outcome.ok) throw outcome.error;
  const result = firmwareResultSchemas.extract_firmware.parse(
    outcome.value.normalized_result,
  );
  expect(result.files[0]?.relative_path).toBe("$input");
  expect(result.derivations[0]).toMatchObject({
    parent_path: "$input",
    child_path: "$output/$input",
  });
  expect(await readFile(`${fixture.output}/$input`, "utf8")).toBe(
    "firmware=true\n",
  );
  await expectProviderLaunchCleanup(fixture.launches);
});

const unreadable = (details: object) => ({
  code: "unreadable_output",
  details,
});
it.each([
  ["hash", unreadable({ reason: expect.stringContaining("disagree") })],
  ["malformed", unreadable({ diagnostics: { report_state: "invalid_json" } })],
  [
    "budget",
    {
      code: "resource_constraint",
      details: {
        limit: { parameter: "max_output_bytes", effective_value: 1000 },
      },
    },
  ],
  ["missing-file", unreadable({ reason: expect.stringContaining("absent") })],
])(
  "rejects invalid or over-budget extraction and rolls back output: %s",
  async (mode, failure) => {
    const fixture = await firmwareFixture(mode);
    const result = await fixture.service.execute("extract_firmware", {
      path: fixture.path,
      output_directory: fixture.output,
      ...(mode === "budget" ? { max_output_bytes: 1000 } : {}),
    });
    if (result.ok) throw new Error("Expected extraction refusal");
    expect(projectAnalysisError(result.error)).toMatchObject(failure);
    await expect(access(fixture.output)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expectProviderLaunchCleanup(fixture.launches);
  },
);

it("preserves existing output and rejects invalid intervals before invoking extraction", async () => {
  const fixture = await firmwareFixture();
  await mkdir(fixture.output);
  await writeFile(`${fixture.output}/existing`, "keep");
  const existing = await extractFixture(fixture);
  expect(existing.ok).toBe(false);
  expect(await readFile(`${fixture.output}/existing`, "utf8")).toBe("keep");
  const previous = fixture.launches.length;
  const invalid = await fixture.service.execute("extract_firmware", {
    path: fixture.path,
    output_directory: `${fixture.output}-invalid-range`,
    range: { offset: 100, length: 1 },
  });
  expect(invalid).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
  if (invalid.ok) throw new Error("Expected out-of-file-range rejection");
  expect(projectAnalysisError(invalid.error)).toMatchObject({
    details: { issues: [{ path: ["range"], reason: "out_of_range" }] },
  });
  expect(fixture.launches).toHaveLength(previous);
  await expectProviderLaunchCleanup(fixture.launches);
});

it("retains startup stderr when Unblob exits 1 without a report", async () => {
  const fixture = await firmwareFixture("startup");
  const result = await extractFixture(fixture);
  if (result.ok) throw new Error("Expected startup failure");
  const details = {
    diagnostics: {
      stderr: expect.stringContaining("Landlock sandbox is not available"),
      exit_code: 1,
    },
  };
  expect(projectAnalysisError(result.error)).toMatchObject({ details });
  expect(
    (
      await delivery.toCallToolResult(
        result,
        contractNamed(FIRMWARE_TOOL_CONTRACTS, "extract_firmware"),
      )
    ).structuredContent,
  ).toMatchObject({ error: { details } });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "ProviderAdapterError",
      diagnostics: {
        exit_code: 1,
        stderr: expect.stringContaining("Landlock sandbox is not available"),
        report_state: "missing",
      },
    },
  });
  await expect(access(fixture.output)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expectProviderLaunchCleanup(fixture.launches);
});

it.each([
  { operation: "inspect_firmware_regions", engine: "binwalk" },
  { operation: "extract_firmware", engine: "unblob" },
] as const)(
  "keeps $engine's missing report after exit 0 distinct from an empty result",
  async ({ operation, engine }) => {
    const fixture = await firmwareFixture("missing-report");
    const result = await fixture.service.execute(operation, {
      path: fixture.path,
      ...(operation === "extract_firmware"
        ? { output_directory: fixture.output }
        : {}),
    });
    if (result.ok) throw new Error("Expected missing-report failure");
    const error = {
      code: "unreadable_output",
      retryable: false,
      message: expect.stringContaining("not an empty or complete result"),
      details: {
        reason: `${engine} exited 0 without a usable report: Report was not created`,
        diagnostics: {
          report_state: "missing",
          report_path: expect.stringMatching(/report\.json$/),
          command: expect.any(String),
          args: expect.any(Array),
          exit_code: 0,
          signal: null,
          stderr: "Producer forgot its report\n",
        },
      },
      remediation: {
        action: expect.stringContaining("did not retry or substitute"),
      },
    };
    expect(projectAnalysisError(result.error)).toMatchObject(error);
    expect(projectAnalysisError(result.error).message).not.toContain(
      "rea doctor",
    );
    expect(
      (
        await delivery.toCallToolResult(
          result,
          contractNamed(FIRMWARE_TOOL_CONTRACTS, operation),
        )
      ).structuredContent,
    ).toMatchObject({ error });
    await expectProviderLaunchCleanup(fixture.launches);
  },
);

it("cancels an owned active process and permits the next queued operation", async () => {
  const fixture = await firmwareFixture("stall");
  const controller = new AbortController();
  const pending = fixture.service.execute(
    "inspect_firmware_regions",
    { path: fixture.path },
    { signal: controller.signal },
  );
  await expect.poll(() => fixture.launches.length).toBe(4);
  controller.abort();
  expect(await pending).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  const cancelled = await fixture.service.execute(
    "inspect_firmware_regions",
    { path: fixture.path },
    { signal: AbortSignal.abort() },
  );
  expect(cancelled).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  expect(fixture.launches).toHaveLength(4);
  await expectProviderLaunchCleanup(fixture.launches);
});

it("cancels a waiting request promptly while keeping later launches behind the active operation", async () => {
  const fixture = await firmwareFixture("stall");
  const activeController = new AbortController();
  const active = fixture.service.execute(
    "inspect_firmware_regions",
    { path: fixture.path },
    { signal: activeController.signal },
  );
  await expect.poll(() => fixture.launches.length).toBe(4);
  const queuedController = new AbortController();
  queuedController.signal.addEventListener("abort", (event) => {
    event.stopImmediatePropagation();
  });
  const queued = fixture.service.execute(
    "inspect_firmware_regions",
    { path: fixture.path },
    { signal: queuedController.signal },
  );
  queuedController.abort();
  expect(await queued).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
  expect(fixture.launches).toHaveLength(4);
  activeController.abort();
  expect((await active).ok).toBe(false);
  await expectProviderLaunchCleanup(fixture.launches);
});

it("retains an uncertain worker's workspace and blocks later launches", async () => {
  const fixture = await firmwareFixture("cleanup-failure");
  const first = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  expect(first).toMatchObject({
    ok: false,
    error: { cleanupIncomplete: true },
  });
  const workspace = fixture.launches[0]?.cwd;
  expect(workspace).toBeDefined();
  if (workspace === undefined) throw new Error("Expected retained workspace");
  await access(workspace);
  const originalLaunches = [...fixture.launches];
  const next = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  expect(next).toMatchObject({ ok: false, error: { cleanupIncomplete: true } });
  expect(fixture.launches).toEqual(originalLaunches);
  await access(workspace);
  fixture.restoreCleanup();
  const resumed = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  if (!resumed.ok) throw resumed.error;
  expect(resumed.value.subject?.local_path).toBe(fixture.path);
  await expectProviderLaunchCleanup(fixture.launches);
});

it("accepts another build on the verified release line and reports it", async () => {
  const fixture = await firmwareFixture("normal", "binwalk 3.1.2");
  const result = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  if (!result.ok) throw result.error;
  expect(result.value.provider.version).toBe("3.1.2");
  expect(result.value.limitations.join("\n")).toContain(
    "verified against 3.1.0",
  );
  expect(result.value.normalized_result).toMatchObject({
    engine: { version: "3.1.2" },
  });
  await expectProviderLaunchCleanup(fixture.launches);
});

it("names the accepted release line when the banner is another line", async () => {
  const fixture = await firmwareFixture("normal", "binwalk 3.2.0");
  const result = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisCapabilityUnavailableError",
      reason: expect.stringContaining("Binwalk 3.1.x"),
    },
  });
  await expectProviderLaunchCleanup(fixture.launches);
});

it("rejects absent or unsupported engines without installing anything", async () => {
  const missing = await new FirmwareAnalysisService(
    new FirmwareProvider({}),
  ).execute("inspect_firmware_regions", { path: "/tmp/unused" });
  expect(missing).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCapabilityUnavailableError" },
  });
  const fixture = await firmwareFixture("version");
  const result = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCapabilityUnavailableError" },
  });
  await expectProviderLaunchCleanup(fixture.launches);
});

test.skipIf(process.platform !== "linux")(
  "refuses a limiter that is not util-linux prlimit before running the engine",
  async () => {
    const directory = await createTestTempDirectory("rea-firmware-limiter-");
    const limiter = join(directory, "prlimit");
    await writeFile(limiter, '#!/bin/sh\necho "prlimit 1.0"\n', {
      mode: 0o700,
    });
    const fixture = await firmwareFixture("normal", undefined, {
      REA_FIRMWARE_PRLIMIT_COMMAND: limiter,
    });
    const result = await fixture.service.execute("inspect_firmware_regions", {
      path: fixture.path,
    });
    if (result.ok) throw new Error("Expected limiter refusal");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      diagnostics: {
        configuration_key: "REA_FIRMWARE_PRLIMIT_COMMAND",
        configured: limiter,
      },
    });
    expect(fixture.launches.map((launch) => launch.args)).toEqual([
      ["--version"],
    ]);
    await expectProviderLaunchCleanup(fixture.launches);
  },
);

it("retains the failed limiter help probe output after a successful version probe", async () => {
  const directory = await createTestTempDirectory("rea-firmware-limiter-");
  const limiter = join(directory, "prlimit");
  await writeFile(
    limiter,
    '#!/bin/sh\nif [ "$1" = --version ]; then\n  echo "prlimit from util-linux 2.39"\nelse\n  echo "help probe stdout"\n  echo "help probe stderr" >&2\n  exit 7\nfi\n',
    { mode: 0o700 },
  );
  const fixture = await firmwareFixture("normal", undefined, {
    REA_FIRMWARE_PRLIMIT_COMMAND: limiter,
  });
  const result = await fixture.service.execute("inspect_firmware_regions", {
    path: fixture.path,
  });
  if (result.ok) throw new Error("Expected limiter refusal");
  expect(projectAnalysisError(result.error)).toMatchObject({
    details: {
      captured_output: {
        stdout: "help probe stdout\n",
        stderr: "help probe stderr\n",
        exit_code: 7,
      },
      diagnostics: { configuration_key: "REA_FIRMWARE_PRLIMIT_COMMAND" },
    },
  });
  expect(fixture.launches.map((launch) => launch.args)).toEqual([
    ["--version"],
    ["--help"],
  ]);
  await expectProviderLaunchCleanup(fixture.launches);
});
