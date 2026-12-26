import {
  phaseArrival,
  phaseGate,
} from "../../../tests/support/lifecycleHarness.js";
import { expect, it } from "vitest";

import { combineBundleResourceClients } from "./BundleResourceSession.js";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { err, ok } from "../../domain/result.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";

const identity: ProviderIdentity = {
  id: "bundle-resource-close-fixture",
  name: "Bundle resource close fixture",
  version: "1",
};

const clientWithClose = (close: AnalysisClient["close"]): AnalysisClient => ({
  execute: async () => ok(createAnalysisExecution(null, identity)),
  close,
});

it("retains both child close failures when a resource owner rejects", async () => {
  const attempts: string[] = [];
  const artifactCause = new Error("artifact close rejected");
  const nativeCause = new Error("native close rejected");
  const rejecting = (name: string, cause: Error) =>
    clientWithClose(async () => {
      attempts.push(name);
      throw cause;
    });
  const closed = await combineBundleResourceClients(
    rejecting("artifact", artifactCause),
    rejecting("native", nativeCause),
  ).close();
  expect(attempts.sort()).toEqual(["artifact", "native"]);
  if (closed.ok) throw new Error("Expected both child close failures");
  expect(closed.error.cleanupIncomplete).toBe(true);
  expect(closed.error.cause).toBeInstanceOf(AggregateError);
  const failures = (closed.error.cause as AggregateError).errors;
  expect(failures).toHaveLength(2);
  expect((failures[0] as Error).cause).toBe(artifactCause);
  expect((failures[1] as Error).cause).toBe(nativeCause);
});

it("reports a rejected child close before awaiting its peer and only retries the unfinished owner", async () => {
  const artifactCause = new Error("artifact close rejected");
  let artifactCloseAttempts = 0;
  let nativeCloseAttempts = 0;
  const nativeClose = phaseGate();
  const failure = phaseArrival<Error>();
  const artifact = clientWithClose(async () => {
    if (++artifactCloseAttempts === 1) throw artifactCause;
    return ok(null);
  });
  const native = clientWithClose(async () => {
    nativeCloseAttempts += 1;
    await nativeClose.hold();
    return ok(null);
  });
  const combined = combineBundleResourceClients(artifact, native);
  const closing = combined.close({ onCleanupFailure: failure.arrive });
  let observed: Error;
  try {
    await nativeClose.reached(closing, "native close");
    observed = await failure.reached(closing, "artifact rejection");
  } finally {
    nativeClose.release();
    await Promise.allSettled([closing]);
  }
  const first = await closing;
  if (first.ok) throw new Error("Expected mixed close failure");
  expect(observed).toBe(first.error);
  expect(first.error.cause).toBe(artifactCause);
  expect(projectAnalysisError(first.error)).toMatchObject({
    code: "cleanup_incomplete",
    details: { cleanup: "incomplete", resources: ["provider-client"] },
  });

  expect(await combined.close()).toEqual(ok(null));
  const projected = projectAnalysisError(first.error);
  expect({
    artifactCloseAttempts,
    nativeCloseAttempts,
    incomplete: first.error.cleanupIncomplete,
    projectedCleanup: projected.details?.cleanup,
  }).toEqual({
    artifactCloseAttempts: 2,
    nativeCloseAttempts: 1,
    incomplete: false,
    projectedCleanup: undefined,
  });
});

it("updates retained cleanup facts as the two child owners release independently", async () => {
  const artifactFailure = new ProviderCleanupError(
    identity.id,
    ["artifact-reader"],
    {},
  );
  const nativeFailure = new ProviderCleanupError(
    identity.id,
    ["native-reader"],
    {},
  );
  let releaseArtifact = false;
  let releaseNative = false;
  const client = (failure: ProviderCleanupError, released: () => boolean) =>
    clientWithClose(async () => {
      if (!released()) return err(failure);
      releaseOwnedCleanup(failure);
      return ok(null);
    });
  const artifact = client(artifactFailure, () => releaseArtifact);
  const native = client(nativeFailure, () => releaseNative);
  const combined = combineBundleResourceClients(artifact, native);
  const first = await combined.close();
  if (first.ok) throw new Error("Expected both child owners to remain open");
  expect(new Set(first.error.cleanupResources)).toEqual(
    new Set(["artifact-reader", "native-reader"]),
  );

  releaseArtifact = true;
  expect(await artifact.close()).toMatchObject({ ok: true });
  expect(first.error.cleanupIncomplete).toBe(true);
  expect(first.error.cleanupResources).toEqual(["native-reader"]);

  releaseNative = true;
  expect(await combined.close()).toMatchObject({ ok: true });
  expect(first.error.cleanupIncomplete).toBe(false);
  expect(first.error.cleanupResources).toEqual([]);
  expect(new Set(first.error.cleanup?.resources)).toEqual(
    new Set(["artifact-reader", "native-reader"]),
  );
});

it("keeps cleanup unknown when a child close failure has no cleanup lifecycle", async () => {
  const owned = new ProviderCleanupError(identity.id, ["artifact-reader"], {});
  const client = (failure: AnalysisInputError | ProviderCleanupError) =>
    clientWithClose(async () => err(failure));
  const closed = await combineBundleResourceClients(
    client(owned),
    client(new AnalysisInputError("close_binary")),
  ).close();
  if (closed.ok) throw new Error("Expected child close failures");
  releaseOwnedCleanup(owned);
  expect(closed.error.cleanupIncomplete).toBe(true);
});
