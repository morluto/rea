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

describe("classifyProviderFailure close phase", () => {
  it("retains a launch denial as cleanup only at a rejected close boundary", () => {
    const cause = Object.assign(new Error("spawn /bin/ps EPERM"), {
      code: "EPERM",
      syscall: "spawn /bin/ps",
      path: "/bin/ps",
    });
    const close = classifyProviderFailure(
      cause,
      artifactCloseFailureDialect("fixture", "close", "worker"),
    );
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
    const error = classifyProviderFailure(
      cause,
      artifactCloseFailureDialect("fixture", "close", "worker"),
    );
    expect(error.cleanupIncomplete).toBe(true);
    expect(error.cleanupResources).toEqual(["worker"]);
  });

  it("preserves already typed failures at a rejected close boundary", () => {
    const cause = new AnalysisOutputError("close", "hook failed");
    expect(
      classifyProviderFailure(
        cause,
        artifactCloseFailureDialect("fixture", "close", "worker"),
      ),
    ).toBe(cause);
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

  it("keeps the read's partial observation and the provider's diagnostics", () => {
    const reason = { caller: "stop" };
    const failure = classifyProviderFailure(
      new ArtifactReaderFailure("cancelled", "read cancelled", {
        cause: reason,
        partialObservation: partial,
      }),
      {
        providerId: "fixture",
        operation: "read",
        diagnostics: { path: "/selected" },
        unclassified,
      },
    );
    expect(failure).toMatchObject({
      _tag: "AnalysisCancelledError",
      partialObservation: partial,
      diagnostics: { path: "/selected" },
    });
  });

  it("keeps them on the primary of a cancelled read whose cleanup failed", () => {
    let primary: unknown;
    classifyProviderFailure(
      new ArtifactReaderFailure("cancelled", "read cancelled", {
        cause: { caller: "stop" },
        partialObservation: partial,
        cleanup: { reason: "close failed", resources: ["/selected"] },
      }),
      {
        providerId: "fixture",
        operation: "read",
        diagnostics: { path: "/selected" },
        readCleanup: (read, reported) => {
          primary = reported;
          return new AnalysisOutputError("read", read.message);
        },
        unclassified,
      },
    );
    expect(primary).toMatchObject({
      _tag: "AnalysisCancelledError",
      partialObservation: partial,
      diagnostics: { path: "/selected" },
    });
  });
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
