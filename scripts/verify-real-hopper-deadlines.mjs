import assert from "node:assert/strict";
import { copyFile } from "node:fs/promises";
import { platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { firstProcedureAddress } from "./lib/real-hopper-assertions.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import { parseBinaryTarget } from "../dist/application/BinaryTargetResolver.js";
import { ArtifactResourceScope } from "../dist/resources/ArtifactResourceScope.js";
import { AnalysisCleanupLease } from "../dist/resources/AnalysisCleanupLease.js";
import { resolveHopperAnalysisProfile } from "../dist/hopper/HopperAnalysisProfile.js";
import { HopperApplicationLauncher } from "../dist/hopper/BridgeLauncher.js";
import { HopperClient } from "../dist/hopper/HopperClient.js";
import { HOPPER_PROVIDER_IDENTITY } from "../dist/hopper/HopperProviderMetadata.js";
import { HOPPER_SHUTDOWN_TIMEOUT_MS } from "../dist/hopper/HopperSessionValues.js";
import { loadRealHopperFixtureTargets } from "./lib/real-hopper-fixture.mjs";

assert.equal(platform(), "darwin", "This lane requires native macOS Hopper");
const fixtures = await loadRealHopperFixtureTargets(
  process.env.REA_HOPPER_CONFORMANCE_MANIFEST_PATH ??
    "build/conformance/manifest.json",
);
const workspace = await VerifierFixture.open({
  prefix: "rea-hopper-deadlines-",
  private: false,
});
const root = workspace.path;
const target = join(root, "deadline-fixture");
const profileResources = new ArtifactResourceScope();
const profileResourceScope = {
  retain: (owner, resource) =>
    profileResources.retain({
      kind: "lease",
      resource,
      lease: AnalysisCleanupLease.forCloseOwner(owner, resource),
    }),
  run: (operation) => profileResources.run(operation),
};
let client;
workspace.releaseAfter(async () => {
  if (client === undefined) return;
  const closed = await client.close();
  if (!closed.ok) throw closed.error;
});
workspace.releaseAfter(() => profileResources.close());
const report = await withVerifierFixture(workspace, async () => {
  await copyFile(fixtures.primary.path, target);
  const parsed = await parseBinaryTarget(target);
  if (!parsed.ok) throw parsed.error;
  const launcherPath =
    process.env.HOPPER_LAUNCHER_PATH ??
    "/Applications/Hopper Disassembler.app/Contents/MacOS/hopper";
  const resolved = await resolveHopperAnalysisProfile(parsed.value, {
    launcherPath,
    loaderArgsOverride: [],
    provider: HOPPER_PROVIDER_IDENTITY,
    resourceScope: profileResourceScope,
  });
  if (!resolved.ok) throw resolved.error;
  const profile = resolved.value.profile;
  assert.notEqual(
    profile,
    null,
    "This lane requires a resolved Hopper launcher profile",
  );
  const loaderArgs = profile.parameters.loader?.arguments;
  assert.ok(
    Array.isArray(loaderArgs) &&
      loaderArgs.every((argument) => typeof argument === "string"),
    "The Hopper profile must report its effective loader arguments",
  );
  const image = profile.parameters.prepared_image;
  client = new HopperClient({
    launcher: new HopperApplicationLauncher({
      environment: process.env,
      launcherPath,
      targetPath: target,
      targetKind: "executable",
      launchMode: "native",
      loaderArgs,
      ...(image === undefined
        ? {}
        : {
            preparedImage: { image, sourceSha256: parsed.value.sha256 },
          }),
      bridgeScriptPath: fileURLToPath(
        new URL("../bridge/hopper_bridge.py", import.meta.url),
      ),
    }),
  });
  const call = async (name, args = {}) => {
    const result = await client.callTool(name, args);
    if (!result.ok) throw result.error;
    return result.value;
  };
  const procedures = await call("list_procedures");
  const address = firstProcedureAddress(procedures);
  const original = await call("comment", { address });
  for (const timeoutMs of [0, 10]) {
    const result = await client.callTool(
      "set_comment",
      { address, comment: "expired mutation must never reach Hopper" },
      {
        timeoutMs,
        ...(timeoutMs === 0
          ? {}
          : {
              progress: {
                report: () => {
                  const started = performance.now();
                  while (performance.now() - started < 30) {
                    // Delay the timer callback beyond the admitted deadline.
                  }
                  return Promise.resolve();
                },
              },
            }),
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.error._tag, "HopperTimeoutError");
    assert.equal(result.error.providerState, "not_started");
    assert.equal(await call("comment", { address }), original);
    assert.equal(client.requestActivity(), null);
  }
  const deadline = await verifyActiveDeadline(client, address);
  return {
    expiredNativeMutations: "not_applied",
    delayedProgress: "deadline_enforced",
    ...deadline,
  };
});
console.log(JSON.stringify({ ...report, cleanShutdown: true }, null, 2));

async function verifyActiveDeadline(client, address) {
  const active = await client.callTool(
    "analyze_function",
    { procedure: address },
    { timeoutMs: 1 },
  );
  const timeout = active.ok ? undefined : active.error;
  if (timeout !== undefined) assert.equal(timeout._tag, "HopperTimeoutError");
  const activity = client.requestActivity();
  const notDispatched = timeout?.providerState === "not_started";
  const retainedRequest =
    timeout?.providerState === "busy" &&
    timeout.operation === "analyze_function" &&
    timeout.requestId !== undefined &&
    activity?.requestId === timeout.requestId &&
    activity.operation === timeout.operation &&
    activity.callerState === "timed_out";
  const signal = AbortSignal.timeout(HOPPER_SHUTDOWN_TIMEOUT_MS);
  const health = await client.callToolIfReady("health", {}, { signal });
  if (signal.aborted)
    throw new Error(
      "Timed out waiting for health on the existing Hopper bridge",
      {
        cause: signal.reason,
      },
    );
  assert.ok(health, "Cannot verify recovery on the existing Hopper bridge");
  if (!health.ok) throw health.error;
  assert.equal(client.requestActivity(), null);
  return {
    activeAnalysis: active.ok
      ? "completed_within_deadline"
      : notDispatched
        ? "not_dispatched"
        : "caller_timed_out",
    timedOutRequestRetained: retainedRequest
      ? true
      : active.ok || notDispatched
        ? false
        : null,
    sameBridgeRecovery: retainedRequest ? "passed" : "not_observed",
    lateReplyRecovery: "not_observed",
    nativeInterruption: "not_observed",
  };
}
