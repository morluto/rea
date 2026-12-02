import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  withArtifactFileHandle,
  bindArtifactFileCleanup,
} from "./ArtifactFileOperation.js";
import {
  ArtifactResourceRetryFailure,
  ArtifactResourceScope,
} from "./ArtifactResourceScope.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { expect, it } from "vitest";

import { err, ok } from "../domain/result.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import {
  ArtifactReaderFailure,
  type ArtifactReader,
} from "./ArtifactReader.js";
import { translateArtifactFailure } from "./ArtifactOperationFailure.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { artifactCloseFailureDialect } from "../providers/artifactCloseFailure.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";

const translateArtifactCloseFailure = (
  providerId: string,
  operation: string,
  cause: unknown,
  resource: string,
) =>
  classifyProviderFailure(
    cause,
    artifactCloseFailureDialect(providerId, operation, resource),
  );

it("waits for admitted operations and shares concurrent close", async () => {
  const scope = new ArtifactResourceScope();
  const admitted = phaseGate();
  const order: string[] = [];
  const operation = scope.run(async () => {
    await admitted.hold();
    order.push("operation finished");
  });
  scope.addCloseHook(async () => {
    order.push("scope closed");
  });
  try {
    await admitted.reached(operation, "scope admission");
    const close = Promise.all([scope.close(), scope.close()]);
    await expect(scope.run(async () => undefined)).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("closed"),
    });
    admitted.release();
    await Promise.all([operation, close]);
    expect(order).toEqual(["operation finished", "scope closed"]);
  } finally {
    admitted.release();
    try {
      await operation;
    } finally {
      await scope.close();
    }
  }
});

it("does not report an owner released during drain after that drain attempt failed", async () => {
  const scope = new ArtifactResourceScope();
  let owner1Attempt = 0;
  const owner1Failure = new Error("owner-1 still busy");
  const owner1 = {
    kind: "lease" as const,
    resource: "owner-1",
    lease: {
      async release() {
        owner1Attempt += 1;
        if (owner1Attempt < 3) throw owner1Failure;
      },
    },
  };
  const owner2Gate = phaseGate();
  const owner2 = {
    kind: "lease" as const,
    resource: "owner-2",
    lease: {
      async release() {
        await owner2Gate.hold();
      },
    },
  };
  expect(await scope.release(owner1)).toMatchObject({
    kind: "failed",
    cause: owner1Failure,
  });
  scope.retain(owner2);

  const closing = scope.close();
  try {
    await owner2Gate.reached(closing, "drain owner2");
    expect(owner1Attempt).toBe(2);
    expect(await scope.release(owner1)).toEqual({ kind: "released" });
    expect(owner1Attempt).toBe(3);
    owner2Gate.release();
    await expect(closing).resolves.toBeUndefined();
    expect(scope.cleanupResources).toEqual([]);
  } finally {
    owner2Gate.release();
    await closing;
  }
});

it("stops a close hook even when retained cleanup is still failing", async () => {
  const scope = new ArtifactResourceScope();
  let releases = 0;
  const owner = {
    kind: "lease" as const,
    resource: "stuck lease",
    lease: {
      async release() {
        releases += 1;
        if (releases < 3) throw new Error("still owned");
      },
    },
  };
  expect(await scope.release(owner)).toMatchObject({ kind: "failed" });
  let hookRuns = 0;
  scope.addCloseHook(async () => {
    hookRuns += 1;
    if (hookRuns === 1) throw new Error("hook still stopping");
  });

  const closeFailure = await scope.close().then(
    () => {
      throw new Error("close succeeded while cleanup and the hook failed");
    },
    (cause: unknown) => cause,
  );
  expect(closeFailure).toMatchObject({
    message: expect.stringContaining("stuck lease, close hook"),
    cleanupRejections: [
      { cause: expect.objectContaining({ failedOwners: [owner] }) },
      { cause: expect.any(Error) },
    ],
    cleanup: {
      reason: "still owned; hook still stopping",
      resources: ["stuck lease", "close hook"],
    },
  });
  expect(closeFailure).toBeInstanceOf(ArtifactReaderFailure);
  expect(closeFailure).not.toBeInstanceOf(ArtifactResourceRetryFailure);
  const causes = (closeFailure as ArtifactReaderFailure).cause;
  expect(causes).toBeInstanceOf(AggregateError);
  expect(
    (causes as AggregateError).errors.map((error) =>
      error instanceof Error ? error.message : String(error),
    ),
  ).toEqual([
    "Artifact cleanup remains incomplete: stuck lease",
    "hook still stopping",
  ]);
  expect(releases).toBe(2);
  expect(hookRuns).toBe(1);
  await scope.close();
  expect(releases).toBe(3);
  expect(hookRuns).toBe(2);
});

it("rejects a close hook's undefined reason and retries through the same scope", async () => {
  const scope = new ArtifactResourceScope();
  let denied = true;
  let failedHookRuns = 0;
  let laterHookRuns = 0;
  scope.addCloseHook(async () => {
    failedHookRuns += 1;
    if (denied) throw undefined;
  });
  scope.addCloseHook(async () => {
    laterHookRuns += 1;
  });

  try {
    const close = scope.close();
    expect(scope.close()).toBe(close);
    await expect(close).rejects.toBeUndefined();
    expect(failedHookRuns).toBe(1);
    expect(laterHookRuns).toBe(1);

    denied = false;
    await scope.close();
    expect(failedHookRuns).toBe(2);
    expect(laterHookRuns).toBe(2);
  } finally {
    denied = false;
    await scope.close();
  }
});

it.each(["artifact", "hook"] as const)(
  "preserves typed close diagnostics when the %s owner recovers first",
  async (first) => {
    const scope = new ArtifactResourceScope();
    let artifactDenied = true;
    let hookDenied = true;
    let hookReleased = false;
    const owner = {
      kind: "lease" as const,
      resource: "artifact lease",
      lease: {
        async release() {
          if (artifactDenied) throw new Error("artifact busy");
        },
      },
    };
    scope.retain(owner);
    const inspection = {
      capability: "process_table",
      command: "/bin/ps",
      system_code: "EPERM",
    };
    const hookFailure = new ProviderCleanupError(
      "fixture",
      ["worker"],
      { inspection },
      {
        operation: "analyze_javascript_application",
        remediationAction: "Run from a host context that permits /bin/ps.",
      },
    );
    hookFailure.bindCleanupReleaseClaim({
      get cleanupReleased() {
        return hookReleased;
      },
    });
    scope.addCloseHook(async () => {
      if (hookDenied) throw hookFailure;
      hookReleased = true;
    });
    try {
      const cause = await scope.close().catch((failure: unknown) => failure);
      expect(cause).toBeInstanceOf(ArtifactReaderFailure);
      expect(cause).not.toBeInstanceOf(ArtifactResourceRetryFailure);
      expect((cause as ArtifactReaderFailure).cleanupLeases).toBeUndefined();
      const error = translateArtifactCloseFailure(
        "fixture",
        "analyze_javascript_application",
        cause,
        "resources",
      );
      expect(projectAnalysisError(error, "invocation")).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          resources: ["artifact lease", "worker"],
          diagnostics: {
            cleanup_error_2: {
              details: { diagnostics: { inspection } },
              remediation: {
                action: "Run from a host context that permits /bin/ps.",
              },
            },
          },
        },
      });
      if (first === "artifact") {
        artifactDenied = false;
        await scope.release(owner);
        expect(error.cleanupResources).toEqual(["worker"]);
      } else {
        hookDenied = false;
        await expect(scope.close()).rejects.toBeInstanceOf(
          ArtifactResourceRetryFailure,
        );
        expect(error.cleanupResources).toEqual(["artifact lease"]);
      }
      expect(error.cleanupIncomplete).toBe(true);
      artifactDenied = false;
      hookDenied = false;
      await scope.close();
      expect(error.cleanupIncomplete).toBe(false);
      expect(error.cleanupResources).toEqual([]);
    } finally {
      artifactDenied = false;
      hookDenied = false;
      await scope.close();
    }
  },
);

it.each([undefined, new AnalysisOutputError("write", "hook output failed")])(
  "keeps an unowned hook rejection unconfirmed after all retained artifact leases release (%s)",
  async (rejection) => {
    const scope = new ArtifactResourceScope();
    let denied = true;
    const owner = {
      kind: "lease" as const,
      resource: "artifact lease",
      lease: {
        async release() {
          if (denied) throw new Error("artifact busy");
        },
      },
    };
    scope.retain(owner);
    scope.addCloseHook(async () => {
      if (denied) throw rejection;
    });
    try {
      const cause = await scope.close().catch((failure: unknown) => failure);
      const error = translateArtifactCloseFailure(
        "fixture",
        "close",
        cause,
        "resources",
      );
      denied = false;
      await scope.release(owner);
      expect(error.cleanupIncomplete).toBe(true);
      expect(error.cleanupResources).toEqual(
        rejection === undefined ? ["close hook"] : [],
      );
      await scope.close();
      // An opaque rejection never supplied a release claim for this report.
      expect(error.cleanupIncomplete).toBe(true);
    } finally {
      denied = false;
      await scope.close();
    }
  },
);

it.each(["lease", "hook"] as const)(
  "preserves wrapped close failures when the added %s recovers first",
  async (first) => {
    const scope = new ArtifactResourceScope();
    let firstDenied = true;
    let addedDenied = true;
    let hookDenied = true;
    let hookReleased = false;
    const owner = {
      kind: "lease" as const,
      resource: "first lease",
      lease: {
        async release() {
          if (firstDenied) throw new Error("first busy");
        },
      },
    };
    const added = {
      kind: "lease" as const,
      resource: "added lease",
      lease: {
        async release() {
          if (addedDenied) throw new Error("added busy");
        },
      },
    };
    scope.retain(owner);
    const inspection = { command: "/bin/ps", system_code: "EPERM" };
    const hook = new ProviderCleanupError(
      "fixture",
      ["worker"],
      { inspection },
      { remediationAction: "Permit /bin/ps on this host." },
    );
    hook.bindCleanupReleaseClaim({
      get cleanupReleased() {
        return hookReleased;
      },
    });
    scope.addCloseHook(async () => {
      if (hookDenied) throw hook;
      hookReleased = true;
    });
    try {
      const original = await scope.close().catch((cause: unknown) => cause);
      const failed = await scope.release(added);
      if (failed.kind !== "failed")
        throw new Error("expected added lease failure");
      const wrapped = scope.cleanupFailure(
        { kind: "failed", cause: original },
        [failed],
      );
      expect(wrapped.cleanupRejections).toHaveLength(3);
      const error = translateArtifactCloseFailure(
        "fixture",
        "close",
        wrapped,
        "resources",
      );
      expect(projectAnalysisError(error, "invocation")).toMatchObject({
        details: {
          diagnostics: {
            cleanup_error_2: {
              details: { diagnostics: { inspection } },
              remediation: { action: "Permit /bin/ps on this host." },
            },
          },
        },
      });
      firstDenied = false;
      await scope.release(owner);
      if (first === "lease") {
        addedDenied = false;
        await scope.release(added);
        expect(error.cleanupResources).toEqual(["worker"]);
      } else {
        hookDenied = false;
        await expect(scope.close()).rejects.toBeInstanceOf(
          ArtifactResourceRetryFailure,
        );
        expect(error.cleanupResources).toEqual(["added lease"]);
      }
      expect(error.cleanupIncomplete).toBe(true);
      addedDenied = false;
      hookDenied = false;
      await scope.close();
      expect(error.cleanupIncomplete).toBe(false);
    } finally {
      firstDenied = false;
      addedDenied = false;
      hookDenied = false;
      await scope.close();
    }
  },
);

it.each([
  { name: "null", reason: null },
  { name: "false", reason: false },
  { name: "zero", reason: 0 },
  { name: "empty string", reason: "" },
  { name: "Error", reason: new Error("single hook failure") },
])("preserves a close hook's exact $name rejection", async ({ reason }) => {
  const scope = new ArtifactResourceScope();
  let denied = true;
  scope.addCloseHook(async () => {
    if (denied) throw reason;
  });
  try {
    await expect(scope.close()).rejects.toBe(reason);
  } finally {
    denied = false;
    await scope.close();
  }
});

it("runs and retries all close hooks in order, preserving their exact failures", async () => {
  const scope = new ArtifactResourceScope();
  const failure = new Error("third hook failed");
  const reasons = [undefined, null, failure];
  let denied = true;
  const attempted: unknown[] = [];
  for (const reason of reasons)
    scope.addCloseHook(async () => {
      attempted.push(reason);
      if (denied) throw reason;
    });

  try {
    const failure = await scope.close().catch((cause: unknown) => cause);
    if (!(failure instanceof ArtifactReaderFailure))
      throw new Error("Expected all hook failures");
    expect(failure.cleanupRejections?.map(({ cause }) => cause)).toStrictEqual(
      reasons,
    );
    expect(failure.cleanupRejections?.[2]?.cause).toBe(reasons[2]);
    expect(attempted).toStrictEqual(reasons);

    await expect(scope.close()).rejects.toMatchObject({
      cleanupRejections: reasons.map((cause) => ({ cause })),
    });
    expect(attempted).toStrictEqual([...reasons, ...reasons]);
  } finally {
    denied = false;
    await scope.close();
  }
});

it("retains both a failed owner and an undefined hook failure until each recovers", async () => {
  const scope = new ArtifactResourceScope();
  const ownerFailure = new Error("lease still owned");
  let ownerDenied = true;
  let hookDenied = true;
  let releases = 0;
  let hookRuns = 0;
  const owner = {
    kind: "lease" as const,
    resource: "retained lease",
    lease: {
      async release() {
        releases += 1;
        if (ownerDenied) throw ownerFailure;
      },
    },
  };
  scope.addCloseHook(async () => {
    hookRuns += 1;
    if (hookDenied) throw undefined;
  });

  try {
    const released = await scope.release(owner);
    expect(released).toMatchObject({ kind: "failed", cause: ownerFailure });
    const outcome = await scope.close().then(
      () => ok(undefined),
      (error: unknown) => err(error),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok || !(outcome.error instanceof ArtifactReaderFailure))
      throw new Error("Expected both retained cleanup failures");
    expect(outcome.error.cleanup).toEqual({
      reason: "lease still owned; undefined",
      resources: ["retained lease", "close hook"],
    });
    const combined = outcome.error.cause;
    expect(combined).toBeInstanceOf(AggregateError);
    if (!(combined instanceof AggregateError))
      throw new Error("Expected retained cleanup and hook causes");
    expect(combined.errors).toHaveLength(2);
    expect(combined.errors[1]).toBeUndefined();
    expect(combined.errors[0]).toMatchObject({
      failedOwners: [owner],
      cause: { errors: [ownerFailure] },
    });
    expect(scope.hasPending).toBe(true);
    expect(releases).toBe(2);
    expect(hookRuns).toBe(1);

    ownerDenied = false;
    await expect(scope.close()).rejects.toBeUndefined();
    expect(scope.hasPending).toBe(false);
    expect(scope.cleanupResources).toEqual([]);
    expect(releases).toBe(3);
    expect(hookRuns).toBe(2);

    hookDenied = false;
    await scope.close();
    expect(releases).toBe(3);
    expect(hookRuns).toBe(3);
  } finally {
    ownerDenied = false;
    hookDenied = false;
    await scope.close();
  }
});

it("retains the same failed reader owner in a retry failure and retries before admitting work", async () => {
  const scope = new ArtifactResourceScope();
  let closeAttempts = 0;
  const reader = {
    async close() {
      closeAttempts += 1;
      if (closeAttempts < 4) throw new Error(`close attempt ${closeAttempts}`);
    },
  } as unknown as ArtifactReader;
  const owner = { kind: "reader" as const, resource: "fixture reader", reader };

  expect(await scope.release(owner)).toMatchObject({ kind: "failed" });
  expect(closeAttempts).toBe(1);

  await expect(scope.run(async () => "must not run")).rejects.toMatchObject({
    reason: "unavailable",
    message: expect.stringContaining("fixture reader"),
    failedOwners: [owner],
  });
  expect(closeAttempts).toBe(2);
  await expect(scope.close()).rejects.toMatchObject({
    reason: "unavailable",
  });
  expect(closeAttempts).toBe(3);
  await scope.close();
  expect(closeAttempts).toBe(4);
});

it("reports only owners whose cleanup failed during a mixed retry", async () => {
  const scope = new ArtifactResourceScope();
  let firstAttempts = 0;
  let secondAttempts = 0;
  const first = {
    kind: "lease" as const,
    resource: "first lease",
    lease: {
      async release() {
        firstAttempts += 1;
        if (firstAttempts === 1) throw new Error("first initial close");
      },
    },
  };
  const second = {
    kind: "lease" as const,
    resource: "second lease",
    lease: {
      async release() {
        secondAttempts += 1;
        if (secondAttempts < 3) throw new Error("second close still denied");
      },
    },
  };
  expect(await scope.release(first)).toMatchObject({ kind: "failed" });
  expect(await scope.release(second)).toMatchObject({ kind: "failed" });
  expect(scope.cleanupResources).toEqual(["first lease", "second lease"]);

  await expect(scope.retryCleanup()).rejects.toMatchObject({
    failedOwners: [second],
    cleanup: { resources: ["second lease"] },
  });
  expect(firstAttempts).toBe(2);
  expect(secondAttempts).toBe(2);
  expect(scope.cleanupResources).toEqual(["second lease"]);
  await scope.close();
  expect(firstAttempts).toBe(2);
  expect(secondAttempts).toBe(3);
  expect(scope.cleanupResources).toEqual([]);
});

it("retains a failed source analyzer until shutdown can verify its release", async () => {
  const scope = new ArtifactResourceScope();
  let releaseAllowed = false;
  const failure = new AnalysisOutputError(
    "analyze_javascript_application",
    "Owned worker is still running",
  );
  const owner = {
    kind: "javascript-source-analysis" as const,
    resource: "fixture source analyzer",
    analysis: {
      async analyze() {
        return err({
          error: failure,
          javascript: null,
          module: null,
          projection: null,
        });
      },
      async close() {
        if (!releaseAllowed) throw failure;
      },
    },
  };
  expect(await scope.release(owner)).toMatchObject({
    kind: "failed",
    cause: failure,
    owner,
  });
  let admitted = false;
  await expect(
    scope.run(async () => {
      admitted = true;
    }),
  ).rejects.toMatchObject({
    cleanup: { resources: ["fixture source analyzer"] },
  });
  expect(admitted).toBe(false);
  await expect(scope.close()).rejects.toMatchObject({
    cleanup: { resources: ["fixture source analyzer"] },
  });
  releaseAllowed = true;
  await scope.close();
});

it("retains a canonical retry lease for a plain cleanup capability", async () => {
  const scope = new ArtifactResourceScope();
  let denied = true;
  let closes = 0;
  const owner = {
    kind: "lease",
    resource: "plain cleanup owner",
    lease: {
      release: async () => {
        closes++;
        if (denied) throw new Error("close denied");
      },
    },
  } as const;
  try {
    expect(await scope.release(owner)).toMatchObject({ kind: "failed" });
    const retry: unknown = await scope
      .retryCleanup()
      .catch((cause: unknown) => cause);
    if (!(retry instanceof ArtifactResourceRetryFailure))
      throw new Error("Expected exact failed owners");
    expect(retry.cleanupLeases).toHaveLength(1);
    const failure = new ProviderCleanupError("fixture", [owner.resource], {
      reason: "close denied",
    });
    bindArtifactFileCleanup(retry, failure);
    expect(failure.cleanupIncomplete).toBe(true);
    denied = false;
    await scope.close();
    expect(failure.cleanupIncomplete).toBe(false);
    expect(failure.cleanupResources).toEqual([]);
    expect(closes).toBe(3);
  } finally {
    denied = false;
    await scope.close();
  }
});

it("binds initial mixed cleanup to only its unresolved owners", async () => {
  const scope = new ArtifactResourceScope();
  let denyFirst = true,
    denySecond = true;
  const first = {
    kind: "lease" as const,
    resource: "first",
    lease: {
      async release() {
        if (denyFirst) throw new Error("first denied");
      },
    },
  };
  const second = {
    kind: "lease" as const,
    resource: "second",
    lease: {
      async release() {
        if (denySecond) throw new Error("second denied");
      },
    },
  };
  try {
    const a = await scope.release(first),
      b = await scope.release(second);
    if (a.kind !== "failed" || b.kind !== "failed")
      throw new Error("Expected owned cleanup failures");
    const initial = scope.cleanupFailure({ kind: "completed" }, [a, b]);
    expect(initial.cleanupLeases).toEqual([a.lease, b.lease]);
    const error = translateArtifactFailure(
      "inventory_artifact",
      "/selected/artifact",
      initial,
    );
    denyFirst = false;
    const retry = await scope.retryCleanup().catch((cause: unknown) => cause);
    expect(retry).toBeInstanceOf(ArtifactResourceRetryFailure);
    if (!(retry instanceof ArtifactResourceRetryFailure))
      throw new Error("Expected failed second owner");
    expect(retry.cleanupLeases).toEqual([b.lease]);
    expect(error.cleanupIncomplete).toBe(true);
    expect(error.cleanupResources).toEqual(["second"]);
    denySecond = false;
    await scope.retryCleanup();
    expect(error.cleanupIncomplete).toBe(false);
    expect(error.cleanupResources).toEqual([]);
  } finally {
    denyFirst = false;
    denySecond = false;
    await scope.close();
  }
});

it.each(["owned-close", "independent-primary"] as const)(
  "keeps the scope of unknown cleanup explicit: %s",
  async (kind) => {
    const scope = new ArtifactResourceScope();
    let denied = true;
    const unknown = new ArtifactReaderFailure("io", "unknown cleanup", {
      cleanup: { resources: ["unverified"], reason: "no capability" },
    });
    const owner = {
      kind: "lease" as const,
      resource: "known owner",
      lease: {
        async release() {
          if (denied) throw unknown;
        },
      },
    };
    try {
      const attempt = await scope.release(owner);
      if (attempt.kind !== "failed") throw new Error("Expected owned failure");
      const outcome =
        kind === "owned-close"
          ? { kind: "completed" as const }
          : { kind: "failed" as const, cause: unknown };
      const initial = scope.cleanupFailure(outcome, [attempt]);
      const error = translateArtifactFailure(
        "inventory_artifact",
        "/selected/artifact",
        initial,
      );
      expect(error.cleanupIncomplete).toBe(true);
      denied = false;
      await scope.close();
      expect(attempt.lease.released).toBe(true);
      expect(error.cleanupIncomplete).toBe(kind === "independent-primary");
      expect(initial.cleanupLeases === undefined).toBe(
        kind === "independent-primary",
      );
    } finally {
      denied = false;
      await scope.close();
    }
  },
);

it.each([undefined, null, { reason: "opaque reason" }])(
  "retains cancellation provenance through initial cleanup and recovery: %j",
  async (reason) => {
    const scope = new ArtifactResourceScope();
    let denied = true;
    const owner = {
      kind: "lease" as const,
      resource: "cancelled reader",
      lease: {
        async release() {
          if (denied) throw new Error("denied");
        },
      },
    };
    try {
      const attempt = await scope.release(owner);
      if (attempt.kind !== "failed") throw new Error("Expected owned failure");
      const primary = new ArtifactReaderFailure(
        "cancelled",
        "primary cancelled",
        { cancellation: { reason } },
      );
      const initial = scope.cleanupFailure({ kind: "failed", cause: primary }, [
        attempt,
      ]);
      expect(initial.reason).toBe("cancelled");
      expect(initial.cancellation?.reason).toBe(reason);
      const error = translateArtifactFailure(
        "inventory_artifact",
        "/selected/artifact",
        initial,
      );
      expect(error.cause).toBe(reason);
      denied = false;
      await scope.close();
      expect(error.cleanupIncomplete).toBe(false);
      expect(error.cause).toBe(reason);
    } finally {
      denied = false;
      await scope.close();
    }
  },
);

it("does not clear independent domain cleanup when a new scope owner releases", async () => {
  const scope = new ArtifactResourceScope();
  let denied = true;
  const primary = new ProviderCleanupError("independent", ["other resource"], {
    reason: "unknown authority",
  });
  const owner = {
    kind: "lease" as const,
    resource: "new owner",
    lease: {
      async release() {
        if (denied) throw new Error("denied");
      },
    },
  };
  try {
    const attempt = await scope.release(owner);
    if (attempt.kind !== "failed") throw new Error("Expected owned failure");
    const initial = scope.cleanupFailure({ kind: "failed", cause: primary }, [
      attempt,
    ]);
    const error = translateArtifactFailure(
      "inventory_artifact",
      "/selected/artifact",
      initial,
    );
    denied = false;
    await scope.close();
    expect(attempt.lease.released).toBe(true);
    expect(primary.cleanupIncomplete).toBe(true);
    expect(error.cleanupIncomplete).toBe(true);
    expect(initial.cleanupLeases).toBeUndefined();
    expect(initial.cleanup?.resources).toContain("other resource");
  } finally {
    denied = false;
    await scope.close();
  }
});

it.each(["completed", "failed"] as const)(
  "preserves physical file ownership separately from a typed close rejection after %s work",
  async (outcome) => {
    const directory = await createTestTempDirectory(
      "rea-scope-file-authority-",
    );
    const path = join(directory, "payload");
    await writeFile(path, "selected bytes");
    const file = await open(path, "r");
    const close = file.close.bind(file);
    const scope = new ArtifactResourceScope();
    let denied = true;
    const primary = new ProviderCleanupError(
      "independent",
      ["independent resource"],
      { reason: "unverified primary" },
    );
    const closeCause = new ProviderCleanupError("file-close", [path], {
      reason: "close denied",
    });
    file.close = async () => {
      if (denied) throw closeCause;
      await close();
    };
    try {
      const failure = await withArtifactFileHandle(
        path,
        file,
        scope,
        undefined,
        async () => {
          if (outcome === "failed") throw primary;
          return 42;
        },
      ).catch((cause: unknown) => cause);
      if (!(failure instanceof ArtifactReaderFailure))
        throw new Error("Expected physical file failure");
      const error = translateArtifactFailure(
        "inventory_artifact",
        "/selected/artifact",
        failure,
      );
      expect(error.cleanupIncomplete).toBe(true);
      denied = false;
      await scope.close();
      expect(file.fd).toBe(-1);
      expect(error.cleanupIncomplete).toBe(outcome === "failed");
      expect(failure.cleanupLeases === undefined).toBe(outcome === "failed");
    } finally {
      denied = false;
      await scope.close();
      await close();
    }
  },
);

it.each(["artifact", "domain"] as const)(
  "keeps initial %s composite labels current when a later close retains only one child",
  async (kind) => {
    const scope = new ArtifactResourceScope();
    let children = ["first child", "second child"];
    const owner = {
      kind: "lease" as const,
      resource: "composite owner",
      lease: {
        async release() {
          if (children.length > 0) {
            if (kind === "domain")
              throw new ProviderCleanupError("composite", [...children], {
                reason: "held children",
              });
            throw new ArtifactReaderFailure("io", "child close denied", {
              cleanup: { reason: "held children", resources: [...children] },
            });
          }
        },
      },
    };
    try {
      const attempt = await scope.release(owner);
      if (attempt.kind !== "failed")
        throw new Error("Expected retained children");
      const error = translateArtifactFailure(
        "inventory_artifact",
        "/selected/artifact",
        scope.cleanupFailure({ kind: "completed" }, [attempt]),
      );
      expect(error.cleanupResources).toEqual(children);
      children = ["second child"];
      const retry = await scope.retryCleanup().catch((cause: unknown) => cause);
      expect(retry).toBeInstanceOf(ArtifactResourceRetryFailure);
      expect(retry).not.toBeInstanceOf(AnalysisError);
      expect(retry).toMatchObject({
        cleanupLeases: [attempt.lease],
        cleanup: {
          reason:
            kind === "domain"
              ? "Provider composite adapter failed during close_binary"
              : "held children",
          resources: children,
        },
      });
      expect(error.cleanupIncomplete).toBe(true);
      expect(error.cleanupResources).toEqual(children);
      expect(scope.cleanupResources).toEqual(children);
      children = [];
      await scope.close();
      expect(error.cleanupIncomplete).toBe(false);
      expect(error.cleanupResources).toEqual([]);
    } finally {
      children = [];
      await scope.close();
    }
  },
);

it("tracks diagnostic work outside admission and joins it before a cleanup retry", async () => {
  const scope = new ArtifactResourceScope();
  let earlierReleased = false;
  scope.retain({
    kind: "lease",
    resource: "earlier",
    lease: {
      release: async () => {
        if (!earlierReleased) throw new Error("earlier close denied");
      },
    },
  });
  const tracked = phaseGate();
  let lateReleases = 0;
  // A pending owner neither delays nor fails tracked work.
  const sample = scope.track(async () => {
    await tracked.hold();
    scope.retain({
      kind: "lease",
      resource: "sampled",
      lease: {
        release: async () => {
          lateReleases += 1;
        },
      },
    });
    return "sample";
  });
  try {
    await tracked.reached(sample, "tracked work");
    earlierReleased = true;
    let retried = false;
    const retry = scope.retryCleanup().then(() => {
      retried = true;
    });
    await Promise.resolve();
    expect(retried).toBe(false);
    tracked.release();
    await expect(sample).resolves.toBe("sample");
    await retry;
    // The drain joined the tracked work, so the owner it retained was retried.
    expect(lateReleases).toBe(1);
    expect(scope.cleanupResources).toEqual([]);
  } finally {
    earlierReleased = true;
    tracked.release();
    await scope.close();
  }
});

it("joins diagnostic work admitted while a cleanup retry releases an earlier owner", async () => {
  const scope = new ArtifactResourceScope();
  const earlierRelease = phaseGate();
  scope.retain({
    kind: "lease",
    resource: "earlier",
    lease: {
      release: async () => {
        await earlierRelease.hold();
      },
    },
  });
  let lateReleases = 0;
  const tracked = phaseGate();
  let retried = false;
  const retry = scope.retryCleanup().then(() => {
    retried = true;
  });
  let sample: Promise<string> | undefined;
  try {
    await earlierRelease.reached(retry, "earlier release");
    // Admitted after the drain already found no active work.
    sample = scope.track(async () => {
      await tracked.hold();
      scope.retain({
        kind: "lease",
        resource: "sampled",
        lease: {
          release: async () => {
            lateReleases += 1;
          },
        },
      });
      return "sample";
    });
    await tracked.reached(sample, "tracked work");
    earlierRelease.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(retried).toBe(false);
    tracked.release();
    await expect(sample).resolves.toBe("sample");
    await retry;
    expect(lateReleases).toBe(1);
    expect(scope.hasPending).toBe(false);
  } finally {
    earlierRelease.release();
    tracked.release();
    await Promise.allSettled(sample === undefined ? [retry] : [retry, sample]);
    await scope.close();
  }
});
