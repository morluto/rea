import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  ArtifactFileCleanupFailure,
  withArtifactRegularFile,
} from "../resources/ArtifactFileOperation.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import type { AnalysisPartialObservation } from "../domain/analysisErrorBase.js";
import {
  AnalysisOutputError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import {
  classifyProviderFailure,
  projectOfflineArtifactFailure,
} from "./classifyProviderFailure.js";
import { artifactCloseFailureDialect } from "./artifactCloseFailure.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { artifactFileSizeConstraintFor } from "./offlineArtifactFailure.js";

describe("classifyProviderFailure close phase", () => {
  const closeDialect = artifactCloseFailureDialect(
    "fixture",
    "close",
    "worker",
  );

  it("retains a launch denial as cleanup only at a rejected close boundary", () => {
    const cause = Object.assign(new Error("spawn /bin/ps EPERM"), {
      code: "EPERM",
      syscall: "spawn /bin/ps",
      path: "/bin/ps",
    });
    const close = classifyProviderFailure(cause, closeDialect);
    expect(close).toBeInstanceOf(ProviderCleanupError);
    expect(close.cleanupIncomplete).toBe(true);
    expect(close.cleanupResources).toEqual(["worker"]);
    expect(
      classifyProviderFailure(cause, {
        providerId: "fixture",
        operation: "launch",
        unclassified: () => {
          throw new Error("expected shared launch classification");
        },
      }),
    ).not.toBeInstanceOf(ProviderCleanupError);
  });

  it("does not interpret a reader error without cleanup as confirmed release", () => {
    const cause = new ArtifactReaderFailure("unavailable", "hook refused");
    const error = classifyProviderFailure(cause, closeDialect);
    expect(error.cleanupIncomplete).toBe(true);
    expect(error.cleanupResources).toEqual(["worker"]);
  });

  it("preserves already typed failures at a rejected close boundary", () => {
    const cause = new AnalysisOutputError("close", "hook failed");
    expect(classifyProviderFailure(cause, closeDialect)).toBe(cause);
  });
});

describe("classifyProviderFailure attribution", () => {
  const unclassified = (cause: unknown) =>
    new AnalysisOutputError("list", String(cause), { cause });

  it("attributes a typed failure through the dialect and passes it through without one", () => {
    const typed = new AnalysisTimeoutError("startup", 5);
    const attributed = new AnalysisTimeoutError("list", 5, { cause: typed });
    expect(
      classifyProviderFailure(typed, {
        providerId: "fixture",
        operation: "list",
        attribute: (failure) => (failure === typed ? attributed : failure),
        unclassified,
      }),
    ).toBe(attributed);
    expect(
      classifyProviderFailure(typed, {
        providerId: "fixture",
        operation: "list",
        unclassified,
      }),
    ).toBe(typed);
  });

  it("attributes a cleanup-failed read's typed primary before its cleanup is reported", async () => {
    const root = await createTestTempDirectory("rea-attributed-cleanup-");
    const path = join(root, "selected");
    await writeFile(path, "bytes");
    const scope = new ArtifactResourceScope();
    let mayClose = false;
    const typed = new AnalysisTimeoutError("startup", 5);
    const attributed = new AnalysisTimeoutError("list", 5, { cause: typed });
    try {
      const cause: unknown = await withArtifactRegularFile(
        path,
        scope,
        undefined,
        async ({ handle: file }) => {
          const close = file.close.bind(file);
          file.close = async () => {
            if (!mayClose) throw new Error("controlled close failure");
            await close();
          };
          throw typed;
        },
      ).catch((failure: unknown) => failure);
      expect(cause).toBeInstanceOf(ArtifactFileCleanupFailure);
      let reported: unknown;
      classifyProviderFailure(cause, {
        providerId: "fixture",
        operation: "list",
        attribute: (failure) => (failure === typed ? attributed : failure),
        readCleanup: (read, primary) => {
          reported = primary;
          return new AnalysisOutputError("list", read.message);
        },
        unclassified,
      });
      expect(reported).toBe(attributed);
    } finally {
      mayClose = true;
      await scope.close();
    }
  });

  it("does not attribute the provider's own unclassified report", () => {
    const failure = classifyProviderFailure("raw", {
      providerId: "fixture",
      operation: "list",
      attribute: () => {
        throw new Error("only typed causes are attributed");
      },
      unclassified,
    });
    expect(failure).toBeInstanceOf(AnalysisOutputError);
  });
});

describe("classifyProviderFailure cancelled reads", () => {
  const partial: AnalysisPartialObservation = {
    kind: "omitted-observation",
    reason: "recovery-input-invalid",
  };
  const unclassified = (cause: unknown) =>
    new AnalysisOutputError("read", String(cause), { cause });

  it.each([undefined, { reason: "close failed", resources: ["/selected"] }])(
    "keeps the primary observation and diagnostics with cleanup %j",
    (cleanup) => {
      const cause = new ArtifactReaderFailure("cancelled", "read cancelled", {
        cause: { caller: "stop" },
        partialObservation: partial,
        ...(cleanup && { cleanup }),
      });
      let primary: unknown;
      const failure = classifyProviderFailure(cause, {
        providerId: "fixture",
        operation: "read",
        diagnostics: { path: "/selected" },
        readCleanup: (read, reported) => {
          primary = reported;
          return new AnalysisOutputError("read", read.message);
        },
        unclassified,
      });
      expect(cleanup ? primary : failure).toMatchObject({
        _tag: "AnalysisCancelledError",
        partialObservation: partial,
        diagnostics: { path: "/selected" },
      });
    },
  );
});

describe("projectOfflineArtifactFailure observations", () => {
  const options = {
    providerId: "fixture",
    operation: "inspect",
    path: "/fixture/input.bin",
    description: "fixture",
  };
  const snapshot = { sha256: "a".repeat(64), bytes: 12 };
  const report = { kind: "fixture-decoded-report", entries: 2 };

  it("keeps a primary observation ahead of the report and snapshot", () => {
    const existing = { kind: "fixture-earlier-observation" };
    const cause = new AnalysisOutputError(options.operation, "fixture failure");
    cause.retainPartialObservation(existing);

    const projected = projectOfflineArtifactFailure(
      cause,
      options,
      snapshot,
      report,
    );

    expect(projected).toBe(cause);
    expect(projected.partialObservation).toBe(existing);
  });

  it("keeps a decoded report ahead of the file snapshot", () => {
    const cause = new AnalysisOutputError(options.operation, "fixture failure");

    const projected = projectOfflineArtifactFailure(
      cause,
      options,
      snapshot,
      report,
    );

    expect(projected.partialObservation).toBe(report);
  });

  it("keeps file identity when there is no decoded report", () => {
    const cause = new AnalysisOutputError(options.operation, "fixture failure");

    const projected = projectOfflineArtifactFailure(cause, options, snapshot);

    expect(projected.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path: options.path,
      ...snapshot,
    });
  });

  it("keeps a decoded report and the exact cleanup lease", async () => {
    const lease = new AnalysisCleanupLease(async () => {}, [options.path]);
    const cause = new ArtifactReaderFailure("io", "fixture cleanup failure", {
      cleanup: { reason: "descriptor close failed", resources: [options.path] },
      cleanupLeases: [lease],
    });

    const projected = projectOfflineArtifactFailure(
      cause,
      options,
      snapshot,
      report,
    );

    expect(projected.partialObservation).toBe(report);
    expect(projected.cleanupIncomplete).toBe(true);
    expect(projected.cleanupResources).toEqual([options.path]);

    await lease.release();

    expect(projected.cleanupIncomplete).toBe(false);
    expect(projected.cleanupResources).toEqual([]);
  });
});

describe("projectOfflineArtifactFailure file size", () => {
  const options = {
    providerId: "fixture",
    operation: "inspect",
    path: "/fixture/input.bin",
    description: "fixture",
    fileSize: artifactFileSizeConstraintFor("inspect", "fixture", () => ({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      applies_at: "next_call",
      effective_value: 16,
      minimum: 1,
      maximum: 64,
      default_value: 32,
      unit: "bytes",
    })),
  };
  const project = (observedBytes?: bigint) =>
    projectOfflineArtifactFailure(
      new ArtifactReaderFailure("limit", "input too large", {
        boundary: "file-size",
        observedBytes,
      }),
      options,
    );

  it("keeps a retry at the supported maximum and leaves an unknown size unknown", () => {
    expect(project(64n)).toMatchObject({
      reportedLimits: {
        boundary: "max_file_bytes",
        maximum: 16,
        required: "64",
      },
      limit: { parameter: "max_file_bytes", required_value: 64 },
    });
    const unknown = project();
    expect(unknown.limit).toMatchObject({ parameter: "max_file_bytes" });
    expect(unknown.limit).not.toHaveProperty("required_value");
    expect(unknown).toMatchObject({
      reportedLimits: { boundary: "max_file_bytes", maximum: 16 },
    });
    expect(unknown).not.toHaveProperty("reportedLimits.required");
  });

  it.each([65n, 9007199254740993n])(
    "keeps the exact size above the maximum for %s bytes",
    (size) => {
      const failure = project(size);
      expect(failure.limit).toBeUndefined();
      expect(failure).toMatchObject({
        fixedAllowance: { kind: "input", limit: 64, unit: "bytes" },
        reportedLimits: {
          boundary: "max_file_bytes",
          maximum: 16,
          required: String(size),
        },
        cause: { cause: { observedBytes: size } },
      });
    },
  );
});
