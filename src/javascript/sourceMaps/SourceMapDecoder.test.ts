import { access } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { DarwinProcessOwnershipInspectionError } from "../../process/DarwinProcessRunTokenReader.js";
import { SourceMapDecoder } from "./SourceMapDecoder.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  SourceMapCleanupFailure,
  type SourceMapDecoderDependencies,
} from "./SourceMapCommand.js";
import { traceSourceMap } from "./TraceSourceMap.js";
import { selectedSourceMapLimits } from "../../domain/sourceMapLimits.js";
import { parseSourceMapReply } from "./SourceMapReply.js";
import { PrivateRuntimeRoot } from "../../process/PrivateRuntimeRoot.js";
import { assertProcessOwnershipInspectionActive } from "../../process/ProcessInspectionCancellation.js";
import { spawnOwnedProviderProcess } from "../../process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../process/ProcessOwnership.js";
import {
  webSourceLocationArgs,
  webSourceLocationFixture,
} from "../../../tests/fixtures/webSourceLocation.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";

const fixture = webSourceLocationFixture();
const input = {
  text: fixture.sourceMap.text,
  url: fixture.sourceMap.url,
  path: fixture.sourceMap.file.path,
  position: webSourceLocationArgs.generated_position,
};

it("preserves the exact caller reason before source-map admission", async () => {
  const reason = { caller: "pre-aborted source-map decode" };
  const controller = new AbortController();
  controller.abort(reason);
  const response = await new SourceMapDecoder().trace(input, {
    signal: controller.signal,
  });
  if (response.ok) throw new Error("expected cancellation");
  expect(response.error).toBeInstanceOf(AnalysisCancelledError);
  expect(response.error.cause).toBe(reason);
});

it("cancels queued source-map work while the active request keeps its runtime", async () => {
  const runtime = phaseGate();
  const roots: string[] = [];
  const decoder = new SourceMapDecoder({
    async createRuntime() {
      const root = await PrivateRuntimeRoot.create({
        prefix: "rea-source-map-queued-test-",
      });
      roots.push(root.path);
      if (roots.length === 1) await runtime.hold();
      return root;
    },
    launcher: (options) =>
      spawnOwnedProviderProcess({
        ...options,
        arguments: ["-e", "process.exit(7)"],
      }),
  });
  const active = decoder.trace(input);
  try {
    await runtime.reached(active, "first runtime acquired");
    const controller = new AbortController();
    const reason = { caller: "cancel the waiting source-map request" };
    const queued = decoder.trace(input, { signal: controller.signal });
    const following = decoder.trace(input);
    controller.abort(reason);

    const result = await Promise.race([
      queued,
      nextTurn("still queued" as const),
    ]);
    if (result === "still queued" || result.ok)
      throw new Error("Expected cancellation before decoder admission");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(roots).toHaveLength(1);
    await expect(access(roots[0]!)).resolves.toBeUndefined();

    runtime.release();
    const exited = {
      ok: false,
      error: { _tag: "ProviderAdapterError", diagnostics: { exit_code: 7 } },
    };
    await expect(active).resolves.toMatchObject(exited);
    await expect(following).resolves.toMatchObject(exited);
    expect(roots).toHaveLength(2);
    for (const path of roots)
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    runtime.release();
    await decoder.close();
  }
});

it("retains physical failure and late cancellation through cleanup failure and retry", async () => {
  const root = await PrivateRuntimeRoot.create({
    prefix: "rea-source-map-cleanup-retry-test-",
  });
  let denyNextClose = true;
  const controller = new AbortController();
  const reason = { caller: "after physical exit during final cleanup" };
  const dependencies: SourceMapDecoderDependencies = {
    prepareOwnership: async () => {},
    createRuntime: async () => ({
      path: root.path,
      close: async () => {
        if (denyNextClose) {
          denyNextClose = false;
          controller.abort(reason);
          throw new Error("injected root cleanup failure");
        }
        await root.close();
      },
    }),
    launcher: async (options) =>
      spawnOwnedProviderProcess({
        ...options,
        arguments: [
          "-e",
          'process.stderr.write("physical exit 7"); process.exit(7)',
        ],
      }),
  };
  const decoder = new SourceMapDecoder(dependencies);
  try {
    const failed = await decoder.trace(input, { signal: controller.signal });
    if (failed.ok)
      throw new Error("expected physical failure with cleanup failure");
    const primary = failed.error.cleanupPrimary;
    expect(primary).toMatchObject({
      _tag: "ProviderAdapterError",
      diagnostics: {
        exit_code: 7,
        stderr: "physical exit 7",
      },
    });
    expect(primary?.capturedOutput?.stderr).toBe("physical exit 7");
    expect(primary?.secondaryFailures).toHaveLength(1);
    expect(primary?.secondaryFailures[0]).toBeInstanceOf(
      AnalysisCancelledError,
    );
    expect(primary?.secondaryFailures[0]?.cause).toBe(reason);
    expect(failed.error.capturedOutput).toEqual(primary?.capturedOutput);
    expect(failed.error.cleanupResources).toEqual([root.path]);
    expect(failed.error.diagnostics).toMatchObject({
      primary_error: { code: "execution_failure" },
      cleanup_error: {
        details: {
          diagnostics: {
            cleanup_failures: ["injected root cleanup failure"],
          },
        },
      },
    });
    expect(projectAnalysisError(failed.error).code).toBe("cleanup_incomplete");
    await expect(access(root.path)).resolves.toBeUndefined();

    const invalidInput = { ...input, text: null } as unknown as typeof input;
    const retried = await decoder.trace(invalidInput);
    if (retried.ok)
      throw new Error("expected invalid input after cleanup retry");
    expect(retried.error._tag).toBe("AnalysisInputError");
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(failed.error.cleanupIncomplete).toBe(false);
    expect(failed.error.cleanupResources).toEqual([]);
    expect(projectAnalysisError(failed.error).code).toBe("execution_failure");
    expect(failed.error.cleanupPrimary).toBe(primary);
    expect(primary?.secondaryFailures).toHaveLength(1);
    expect(primary?.secondaryFailures[0]?.cause).toBe(reason);
    expect(failed.error.diagnostics).toMatchObject({
      cleanup_error: {
        details: {
          diagnostics: {
            cleanup_failures: ["injected root cleanup failure"],
          },
        },
      },
    });
  } finally {
    await decoder.close();
  }
});

it("settles every source-map cleanup failure when final close releases the exact runtime", async () => {
  const root = await PrivateRuntimeRoot.create({
    prefix: "rea-source-map-final-cleanup-test-",
  });
  let attempts = 0;
  let denyCleanup = true;
  const launchCause = new Error("controlled launch failure");
  const decoder = new SourceMapDecoder({
    prepareOwnership: async () => {},
    createRuntime: async () => ({
      path: root.path,
      close: async () => {
        attempts += 1;
        if (denyCleanup && attempts <= 2)
          throw new Error(`runtime cleanup attempt ${String(attempts)} failed`);
        await root.close();
      },
    }),
    launcher: async () => {
      throw launchCause;
    },
  });
  try {
    const initial = await decoder.trace(input);
    if (initial.ok) throw new Error("expected initial cleanup failure");
    expect(initial.error.cleanupPrimary?.cause).toBe(launchCause);
    const retry = await decoder.trace(input);
    if (retry.ok) throw new Error("expected retry cleanup failure");
    for (const failure of [initial.error, retry.error]) {
      expect(failure.cleanupIncomplete).toBe(true);
      expect(failure.cleanupResources).toEqual([root.path]);
    }
    await expect(access(root.path)).resolves.toBeUndefined();
    await decoder.close();
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
    for (const failure of [initial.error, retry.error]) {
      expect(failure.cleanupIncomplete).toBe(false);
      expect(failure.cleanupResources).toEqual([]);
      expect(projectAnalysisError(failure).code).toBe("execution_failure");
    }
    expect(initial.error.cleanupPrimary?.cause).toBe(launchCause);
    expect(initial.error.diagnostics).toMatchObject({
      cleanup_error: {
        details: {
          diagnostics: {
            cleanup_failures: ["runtime cleanup attempt 1 failed"],
          },
        },
      },
    });
    expect(retry.error).toBeInstanceOf(SourceMapCleanupFailure);
    expect(retry.error.diagnostics?.cleanup_failures).toEqual([
      "runtime cleanup attempt 2 failed",
    ]);
  } finally {
    denyCleanup = false;
    await decoder.close();
  }
});

it("attributes cleanup resources to the remaining process and directory owners", async () => {
  const root = await PrivateRuntimeRoot.create({
    prefix: "rea-source-map-mixed-cleanup-test-",
  });
  let denyProcessRelease = true;
  let denyRootRelease = true;
  let rootAttempts = 0;
  let runId: string | undefined;
  const decoder = new SourceMapDecoder({
    prepareOwnership: async () => {},
    createRuntime: async () => ({
      path: root.path,
      close: async () => {
        rootAttempts += 1;
        if (denyRootRelease && rootAttempts === 1)
          throw new Error("controlled directory cleanup failure");
        await root.close();
      },
    }),
    launcher: async (options) => {
      runId = options.runId;
      const spawned = await spawnOwnedProviderProcess({
        ...options,
        arguments: ["-e", "process.exit(0)"],
      });
      return {
        ...spawned,
        cleanup: async () =>
          denyProcessRelease
            ? { cleaned: false, reason: "controlled process cleanup failure" }
            : spawned.cleanup === undefined
              ? cleanupOwnedProcessGroup(spawned.ownership)
              : spawned.cleanup(),
      };
    },
  });
  try {
    const initial = await decoder.trace(input);
    if (initial.ok) throw new Error("expected process cleanup failure");
    expect(initial.error.cleanupResources).toEqual([runId, root.path]);
    await expect(access(root.path)).resolves.toBeUndefined();
    denyProcessRelease = false;
    await expect(decoder.close()).rejects.toMatchObject({
      cleanupIncomplete: true,
    });
    expect(initial.error.cleanupIncomplete).toBe(true);
    expect(initial.error.cleanupResources).toEqual([root.path]);
    await expect(access(root.path)).resolves.toBeUndefined();
    await decoder.close();
    expect(initial.error.cleanupIncomplete).toBe(false);
    expect(initial.error.cleanupResources).toEqual([]);
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    denyProcessRelease = false;
    denyRootRelease = false;
    await decoder.close();
  }
});

it.each(["already closed", "queued at close"] as const)(
  "reports source-map readiness without inventing cleanup ownership when %s",
  async (phase) => {
    const decoder = new SourceMapDecoder();
    const response =
      phase === "queued at close" ? decoder.trace(input) : undefined;
    await decoder.close();
    const result = await (response ?? decoder.trace(input));
    if (result.ok) throw new Error("Expected closed decoder refusal");
    expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupResources).toEqual([]);
    await decoder.close();
  },
);

it("retains cancellation while retrying an earlier failed cleanup", async () => {
  const root = await PrivateRuntimeRoot.create({
    prefix: "rea-source-map-retry-abort-",
  });
  const controller = new AbortController();
  const reason = { caller: "during retry" };
  let attempts = 0;
  let release = false;
  const decoder = new SourceMapDecoder({
    prepareOwnership: async () => {},
    createRuntime: async () => ({
      path: root.path,
      close: async () => {
        attempts++;
        if (!release) {
          if (attempts === 2) controller.abort(reason);
          throw new Error("root close failed");
        }
        await root.close();
      },
    }),
    launcher: async (options) =>
      spawnOwnedProviderProcess({
        ...options,
        arguments: [
          "-e",
          'process.stderr.write("physical exit 7"); process.exit(7)',
        ],
      }),
  });
  try {
    const first = await decoder.trace(input);
    if (first.ok) throw new Error("expected retained cleanup");
    const retry = await decoder.trace(input, { signal: controller.signal });
    if (retry.ok) throw new Error("expected retained cleanup on retry");
    expect(controller.signal.aborted).toBe(true);
    const cancellation = retry.error.secondaryFailures.find(
      (failure) => failure instanceof AnalysisCancelledError,
    );
    expect(cancellation?.cause).toBe(reason);
    expect(retry.error.cleanupIncomplete).toBe(true);
    expect(retry.error.cleanupResources).toContain(root.path);
    await expect(access(root.path)).resolves.toBeUndefined();
    release = true;
    await decoder.close();
    await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(first.error.cleanupIncomplete).toBe(false);
  } finally {
    release = true;
    await decoder.close();
  }
});

it.each(["distinct", "shared"] as const)(
  "retains physical Darwin preparation and cleanup for a %s caller reason",
  async (reasonKind) => {
    const root = await PrivateRuntimeRoot.create({
      prefix: "rea-source-map-prep-owner-",
    });
    const controller = new AbortController();
    const cleanup = new ProviderCleanupError("darwin-helper", [root.path], {
      reason: "held",
    });
    let release = false;
    const physical = new DarwinProcessOwnershipInspectionError(
      "compiler failure",
      {
        cleanupFailure: cleanup,
        cleanupOwner: {
          close: async () => {
            if (!release) throw new Error("still held");
            await root.close();
            releaseOwnedCleanup(cleanup);
          },
        },
      },
    );
    const reason =
      reasonKind === "shared"
        ? physical
        : { caller: "after preparation failure" };
    const decoder = new SourceMapDecoder({
      prepareOwnership: async () => {
        controller.abort(reason);
        throw physical;
      },
    });
    try {
      const failed = await decoder.trace(input, { signal: controller.signal });
      if (failed.ok) throw new Error("expected failed preparation");
      expect(failed.error.cleanupIncomplete).toBe(true);
      expect(failed.error.cleanupResources).toContain(root.path);
      expect(failed.error.cleanupPrimary?.cause).toBe(physical);
      expect(
        failed.error.cleanupPrimary?.secondaryFailures.find(
          (entry) => entry instanceof AnalysisCancelledError,
        )?.cause,
      ).toBe(reason);
      await expect(decoder.close()).rejects.toMatchObject({
        cleanupIncomplete: true,
      });
      expect(failed.error.cleanupResources).toContain(root.path);
      await expect(access(root.path)).resolves.toBeUndefined();
      release = true;
      await decoder.close();
      await expect(access(root.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(failed.error.cleanupIncomplete).toBe(false);
    } finally {
      release = true;
      await decoder.close();
      await root.close();
    }
  },
);

it("does not claim an opaque caller reason's Darwin cleanup owner", async () => {
  const controller = new AbortController();
  const cleanup = new ProviderCleanupError("foreign", ["opaque-resource"], {
    reason: "opaque",
  });
  let ownerClosed = false;
  const reason = new DarwinProcessOwnershipInspectionError(
    "caller supplied reason",
    {
      cleanupFailure: cleanup,
      cleanupOwner: {
        close: async () => {
          ownerClosed = true;
        },
      },
    },
  );
  const decoder = new SourceMapDecoder({
    prepareOwnership: async (signal) => {
      controller.abort(reason);
      assertProcessOwnershipInspectionActive(signal);
    },
  });
  const result = await decoder.trace(input, { signal: controller.signal });
  if (result.ok) throw new Error("expected cancellation");
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(reason);
  expect(result.error.cleanupIncomplete).toBe(false);
  await decoder.close();
  expect(ownerClosed).toBe(false);
});

const outputLimit = {
  control_kind: "parameter",
  parameter: "source_map_limits.output_bytes",
  unit: "bytes",
  minimum: 1,
  maximum: 536_870_887,
  default_value: 33_554_432,
  applies_at: "next_call",
};

it("reports required bytes only for a measured map refusal before launch", async () => {
  const decoder = new SourceMapDecoder();
  try {
    const map = await decoder.trace({ ...input, limits: { map_bytes: 16 } });
    if (map.ok) throw new Error("expected map_bytes refusal");
    expect(projectAnalysisError(map.error).details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "source_map_limits.map_bytes",
      effective_value: 16,
      unit: "bytes",
      minimum: 1,
      maximum: 536_870_887,
      default_value: 8_388_608,
      applies_at: "next_call",
      required_value: Buffer.byteLength(input.text),
    });

    const output = await decoder.trace({
      ...input,
      limits: { output_bytes: 16 },
    });
    if (output.ok) throw new Error("expected output_bytes refusal");
    expect(projectAnalysisError(output.error).details?.limit).toStrictEqual({
      ...outputLimit,
      effective_value: 16,
    });
  } finally {
    await decoder.close();
  }
});

it.each([
  {
    stream: "stdout",
    script: 'process.stdout.write("x".repeat(4096))',
    limits: { output_bytes: 1024 },
    expected: { ...outputLimit, effective_value: 1024 },
  },
  {
    stream: "stderr",
    script:
      'process.stderr.write("x".repeat(1024 * 1024 + 64)); setInterval(() => {}, 1000);',
    limits: {},
    expected: undefined,
  },
])(
  "attributes codec $stream overflow to the applicable budget",
  async ({ script, limits, expected }) => {
    const decoder = new SourceMapDecoder({
      prepareOwnership: async () => {},
      launcher: (options) =>
        spawnOwnedProviderProcess({ ...options, arguments: ["-e", script] }),
    });
    try {
      const result = await decoder.trace({ ...input, limits });
      if (result.ok) throw new Error("expected stream allowance refusal");
      expect(result.error._tag).toBe("AnalysisOutputError");
      expect(projectAnalysisError(result.error).details?.limit).toStrictEqual(
        expected,
      );
    } finally {
      await decoder.close();
    }
  },
);

it("projects structured codec limits and accepts legacy refusals", () => {
  const parsedReply = parseSourceMapReply(
    JSON.stringify({
      state: "failure",
      reason: "limit",
      message: "record budget exceeded",
      limit: { field: "decoded_records", maximum: 4 },
    }),
    input.path,
    null,
  );
  if (parsedReply.ok) throw new Error("expected decoded_records refusal");
  expect(projectAnalysisError(parsedReply.error).details?.limit).toEqual({
    control_kind: "parameter",
    parameter: "source_map_limits.decoded_records",
    effective_value: 4,
    unit: "count",
    minimum: 1,
    maximum: 0x7fff_ffff,
    default_value: 262_144,
    applies_at: "next_call",
  });

  const legacyLimitReply = parseSourceMapReply(
    JSON.stringify({
      state: "failure",
      reason: "limit",
      message: "record budget exceeded without structured limit",
    }),
    input.path,
    null,
  );
  if (legacyLimitReply.ok) throw new Error("expected legacy limit refusal");
  expect(legacyLimitReply.error._tag).toBe("ArtifactOperationError");
  expect(
    projectAnalysisError(legacyLimitReply.error).details?.limit,
  ).toBeUndefined();
});

it.each([
  ["limit", "fetch_bytes", 1024],
  ["limit", "codec_heap_mib", 192],
  ["limit", "decoded_records", 0],
  ["limit", "output_bytes", 536_870_888],
  ["malformed", "decoded_records", 4],
] as const)("rejects a %s reply claiming %s = %i", (reason, field, maximum) => {
  const rejected = parseSourceMapReply(
    JSON.stringify({
      state: "failure",
      reason,
      message: "invalid codec limit",
      limit: { field, maximum },
    }),
    input.path,
    null,
  );
  if (rejected.ok) throw new Error("expected malformed codec reply error");
  expect(rejected.error._tag).toBe("AnalysisOutputError");
  const projected = projectAnalysisError(rejected.error);
  expect(projected.code).toBe("unreadable_output");
  expect(projected.details?.limit).toBeUndefined();
});

const sessionReply = () => {
  const report = traceSourceMap(
    input.text,
    input.url,
    input.position,
    selectedSourceMapLimits(),
  );
  return {
    state: "success",
    report: {
      ...report,
      runtime: { ...report.runtime, v8_heap_limit_bytes: 192 * 1024 * 1024 },
    },
  };
};

const launchSessionFixture = (
  options: Parameters<typeof spawnOwnedProviderProcess>[0],
) =>
  spawnOwnedProviderProcess({
    ...options,
    arguments: [
      "-e",
      `
    const { readFileSync } = require("node:fs");
    const { createInterface } = require("node:readline");
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { path } = JSON.parse(line);
      const { text } = JSON.parse(readFileSync(path, "utf8"));
      if (text === "{") process.exit(1);
      process.stdout.write(JSON.stringify(${JSON.stringify(sessionReply())}) + "\\n");
    });
  `,
    ],
  });

it("reuses the session codec and replaces it after a process exit", async () => {
  let launches = 0;
  const decoder = new SourceMapDecoder(
    {
      launcher: (options) => {
        launches += 1;
        return launchSessionFixture(options);
      },
    },
    true,
  );
  try {
    const expected = { ok: true, value: sessionReply().report };
    expect(await decoder.trace(input)).toEqual(expected);
    expect(await decoder.trace(input)).toEqual(expected);
    expect(launches).toBe(1);

    expect((await decoder.trace({ ...input, text: "{" })).ok).toBe(false);
    expect(await decoder.trace(input)).toEqual(expected);
    expect(launches).toBe(2);
  } finally {
    await decoder.close();
  }
});

it("releases a session codec acquired after cancellation and can decode again", async () => {
  const controller = new AbortController();
  const reason = { caller: "cancel while the session codec is launching" };
  let launches = 0;
  const decoder = new SourceMapDecoder(
    {
      launcher: async (options) => {
        const child = await launchSessionFixture(options);
        launches += 1;
        if (launches === 1) controller.abort(reason);
        return child;
      },
    },
    true,
  );
  try {
    const cancelled = await decoder.trace(input, { signal: controller.signal });
    if (cancelled.ok) throw new Error("expected cancellation");
    expect(cancelled.error).toBeInstanceOf(AnalysisCancelledError);
    expect(cancelled.error.cause).toBe(reason);
    expect((await decoder.trace(input)).ok).toBe(true);
    expect(launches).toBe(2);
  } finally {
    await decoder.close();
  }
});
