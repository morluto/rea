import { parseEvidence } from "../../dist/domain/evidence.js";
import { electronActiveObservationResultSchema } from "../../dist/domain/javascript/electronActiveObservation.js";
import { DarwinProcessOwnershipInspectionError } from "../../dist/process/DarwinProcessRunTokenReader.js";
import { processInspectionCleanupFailures } from "../../dist/process/ProcessInspectionCleanup.js";
import { requireMcpToolError } from "../../scripts/lib/mcp-verifier-results.mjs";

// An unresolved Promise alone does not keep Node alive when all resource
// handles have disappeared (for example, after a partially failed close).
export const retainVerifierOwner = () =>
  new Promise(() => {
    setInterval(() => {}, 60_000);
  });

const replyFacts = (operation, reply) => {
  if (reply.isError) {
    const error = requireMcpToolError(reply);
    return {
      cleanup: error.code === "cleanup_incomplete" ? "incomplete" : "verified",
      error,
    };
  }
  if (operation === "capture_electron_scenario") {
    const evidence = parseEvidence(reply.structuredContent);
    const capture = electronActiveObservationResultSchema.parse(
      evidence.normalized_result,
    );
    return {
      cleanup:
        capture.application.cleanup === "terminated-owned-process"
          ? "verified"
          : "unknown",
      evidence,
    };
  }
  return { cleanup: "verified" };
};

/** Own cleanup truth independently of transport settlement and artifact storage. */
export function createVerifierRun({
  lifecycle,
  closeClient,
  closeTransport,
  settleInspection,
  closeHost,
  writeArtifact,
  retainOwner,
  reportRetention,
  onFailure,
}) {
  let cleanupUnsafe = false;
  let inspectorCleanupPending = false;
  let unsafeReply;
  const failures = [];
  const inspectionCleanup = new Map();
  const inspect = async (action) => {
    try {
      return await action();
    } catch (cause) {
      for (const failure of processInspectionCleanupFailures(cause)) {
        const owner =
          failure instanceof DarwinProcessOwnershipInspectionError
            ? failure.cleanupOwner
            : failure.owner;
        inspectionCleanup.set(owner ?? failure, { owner, failure });
      }
      throw cause;
    }
  };
  const recordFailure = (stage, cause) => {
    failures.push({ stage, cause });
    // Reporting is observational; even a broken diagnostic sink cannot release ownership.
    try {
      onFailure?.(stage, cause);
    } catch (reportCause) {
      failures.push({ stage: "failure-reporting", cause: reportCause });
    }
  };
  const observeReply = (operation, reply) => {
    const wasUnsafe = cleanupUnsafe;
    cleanupUnsafe = true;
    // Hold the original reply before parsing. Malformed cleanup remains unknown.
    const previousUnsafeReply = unsafeReply;
    unsafeReply ??= { operation, reply };
    const facts = replyFacts(operation, reply);
    cleanupUnsafe = wasUnsafe || facts.cleanup !== "verified";
    if (!cleanupUnsafe) unsafeReply = previousUnsafeReply;
    return facts;
  };
  const cleanupUnverified = () =>
    cleanupUnsafe || inspectorCleanupPending || inspectionCleanup.size > 0;
  const canReleaseTransport = () =>
    !cleanupUnsafe && lifecycle.state().safe_to_close;
  const mustRetain = () => cleanupUnverified() || !canReleaseTransport();
  const attempt = async (stage, action, ownsResource = false) => {
    try {
      return { ok: true, value: await action() };
    } catch (cause) {
      if (ownsResource) cleanupUnsafe = true;
      recordFailure(stage, cause);
      return {
        ok: false,
        error: { _tag: "VerifierStepFailure", stage, cause },
      };
    }
  };
  const diagnostic = (name, produceBytes) =>
    attempt(`artifact:${name}`, async () =>
      writeArtifact(name, await produceBytes()),
    );
  const closeInspector = async () => {
    inspectorCleanupPending = !(await attempt("close-inspector", closeHost)).ok;
    const pendingResources = inspectionCleanup.size;
    for (const [key, { owner, failure }] of inspectionCleanup) {
      await attempt("close-inspector-resource", async () => {
        if (owner === undefined) throw failure;
        await owner.close();
        inspectionCleanup.delete(key);
      });
    }
    if (inspectorCleanupPending && inspectionCleanup.size < pendingResources) {
      // A released preparation resource can unblock the inspector's close.
      inspectorCleanupPending = !(
        await attempt("retry-close-inspector", closeHost)
      ).ok;
    }
  };
  const finalize = async (writeDiagnostics) => {
    try {
      await attempt("settle-inspection", settleInspection, true);
      if (canReleaseTransport()) {
        await attempt("close-client", closeClient, true);
        if (canReleaseTransport())
          await attempt("close-transport", closeTransport, true);
        // The transport uses this inspector to verify its own process cleanup.
        if (canReleaseTransport()) await closeInspector();
      }
      await attempt("diagnostics", writeDiagnostics);
    } finally {
      // Every fallible close, serialization, write and notification stays inside
      // this guard. Diagnostics never take control away from the resource owner.
      if (mustRetain()) {
        await attempt("retention-reporting", reportRetention);
        await retainOwner();
      }
    }
  };
  return {
    inspect,
    observeReply,
    recordFailure,
    diagnostic,
    finalize,
    state: () => ({
      cleanup_unverified: cleanupUnverified(),
      must_retain: mustRetain(),
      failures: [...failures],
    }),
    unsafeReply: () => unsafeReply,
  };
}
