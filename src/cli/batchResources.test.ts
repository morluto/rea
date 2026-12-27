import { expect, it } from "vitest";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { withBatchResources } from "./batchResources.js";
import { closeCliResources } from "./cliResources.js";
import { parseBatchCalls } from "./batchCalls.js";
import { isImmutableJsonSnapshot } from "../domain/immutableJson.js";
import { sealOwnedJsonInput } from "../application/OwnedJsonInput.js";

it("keeps the primary error and retries only failed owners with their exact resource names", async () => {
  const attempts: string[] = [];
  const primary = new EvidenceFileError("write", "exists", {
    path: "out/first.json",
  });
  let retry = false;
  const result = await withBatchResources(
    new AbortController().signal,
    async (own) => {
      for (const label of ["session", "client", "server"])
        own(label, async () => {
          attempts.push(label);
          if (!retry && label !== "client")
            throw new ProviderCleanupError(
              "rea-batch",
              [label + ".tmp", "shared.tmp"],
              {},
            );
        });
      throw primary;
    },
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  try {
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        reason: "exists",
        path: "out/first.json",
        resources: ["session.tmp", "shared.tmp", "server.tmp"],
      },
    });
  } finally {
    retry = true;
    await closeCliResources();
  }
  expect(attempts).toEqual([
    "session",
    "client",
    "server",
    "session",
    "server",
  ]);
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("finishes every close when cancellation arrives during final cleanup", async () => {
  const controller = new AbortController();
  let closed = false;
  const result = await withBatchResources(controller.signal, async (own) => {
    own("session", async () => {
      controller.abort();
    });
    own("client", async () => {
      closed = true;
    });
    return { failed: false, publishedSnapshotPath: "snapshot.json" };
  });
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisCancelledError",
      diagnostics: { batch_failed: false, published_path: "snapshot.json" },
    },
  });
  expect(closed).toBe(true);
});

it("borrows each sealed argument tree without rewriting the call list", async () => {
  const args = { rows: [{ value: 1 }] };
  const source = [{ id: "a", tool: "list_unknowns", arguments: args }];
  const sealed = await sealOwnedJsonInput(source, "batch");
  expect(sealed.ok).toBe(true);
  if (!sealed.ok) return;
  const result = parseBatchCalls(sealed.value);
  expect(result.success).toBe(true);
  if (!result.success) return;
  expect(result.data[0]?.arguments).toBe(args);
  expect(isImmutableJsonSnapshot(args)).toBe(true);
  expect(result.data).not.toBe(source);
  expect(Object.isFrozen(args.rows[0])).toBe(true);
});
