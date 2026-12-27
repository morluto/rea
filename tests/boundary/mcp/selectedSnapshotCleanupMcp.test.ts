import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { parseAnalysisSnapshot } from "../../../src/domain/analysisSnapshot.js";
import {
  createEvidence,
  evidenceSubjectTarget,
  parseEvidence,
} from "../../../src/domain/evidence.js";
import * as evidenceAuthentication from "../../../src/domain/evidence.js";
import { createEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { createCacheProvider } from "../../fixtures/binarySession.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import {
  createSessionMcpHarness,
  readInventory,
  type SessionMcpHarness,
} from "./sessionMcpHarness.js";

const query = {
  name: "address_name",
  arguments: { address: "0x1000", document: "fixture" },
};

const saveSelectedSnapshot = async (
  mcp: SessionMcpHarness["mcp"],
  path: string,
  snapshotPath: string,
) => {
  const opened = await mcp.callTool({
    name: "open_binary",
    arguments: { path },
  });
  expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
  const original = await mcp.callTool(query);
  expect(original.isError, JSON.stringify(original.content)).not.toBe(true);
  const evidence = parseEvidence(original.structuredContent);
  const saved = await mcp.callTool({
    name: "close_binary",
    arguments: { snapshot_path: snapshotPath },
  });
  expect(saved.isError, JSON.stringify(saved.content)).not.toBe(true);
  return evidence;
};

it("stops authenticating selected snapshot Evidence when the MCP caller cancels", async () => {
  const root = await createTestTempDirectory(
    "rea-mcp-snapshot-admission-cancel-",
  );
  const resources: Array<{ close(): Promise<unknown> }> = [];
  let starts = 0;
  const { mcp, first, second } = await createSessionMcpHarness(
    root,
    () => {
      const provider = createCacheProvider([]);
      return {
        ...provider,
        createClient: (...args) => {
          starts += 1;
          return provider.createClient(...args);
        },
      };
    },
    resources,
  );
  try {
    const snapshotPath = join(root, "selected-snapshot.json");
    const original = await saveSelectedSnapshot(mcp, second, snapshotPath);
    const saved = parseAnalysisSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    );
    const selectedTarget = evidenceSubjectTarget(original.subject);
    if (selectedTarget === undefined)
      throw new Error("Missing saved file identity");
    const records = Array.from({ length: 520 }, (_, index) =>
      createEvidence(selectedTarget, original.provider, {
        operation: "address_name",
        parameters: { address: `0x${(0x2000 + index).toString(16)}` },
        result: `fixture procedure ${String(index)}`,
      }),
    );
    await writeFile(
      snapshotPath,
      JSON.stringify({
        ...saved,
        entries: [],
        workflow_entries: [],
        evidence_bundle: createEvidenceBundle(records),
      }),
    );
    const prior = await mcp.callTool({
      name: "open_binary",
      arguments: { path: first },
    });
    expect(prior.isError).not.toBe(true);
    const priorEvidence = await mcp.callTool(query);
    expect(priorEvidence.isError).not.toBe(true);
    const readBundle = async () =>
      parseMcpEvidenceBundle(
        await mcp.callTool({
          name: "get_evidence_bundle",
          arguments: { detail: "complete" },
        }),
      );
    const before = await readBundle();
    const priorStarts = starts;
    const inventory = await readInventory(mcp);

    const request = {
      name: "open_binary",
      arguments: { path: second, snapshot_path: snapshotPath },
    };
    const controller = new AbortController();
    const fixtureIds = new Set(records.map((record) => record.evidence_id));
    const authenticate = evidenceAuthentication.authenticateParsedEvidence;
    let visited = 0;
    const validation = vi
      .spyOn(evidenceAuthentication, "authenticateParsedEvidence")
      .mockImplementation((...args) => {
        if (fixtureIds.has(args[0].evidence_id) && ++visited === 1)
          setImmediate(() => controller.abort());
        return authenticate(...args);
      });
    const observed = observeToolCall("open_binary", { kind: "none" });
    try {
      await expect(
        mcp.callTool(request, { signal: controller.signal }),
      ).rejects.toBeDefined();
      await observed.settled(
        new Promise<never>(() => undefined),
        "cancelled snapshot open",
      );
      expect.soft(visited).toBeGreaterThan(0);
      expect.soft(visited).toBeLessThan(records.length);
      expect(observed.replies).toHaveLength(0);
      expect(starts).toBe(priorStarts);
      expect((await readInventory(mcp)).result).toEqual(inventory.result);
      expect(await readBundle()).toEqual(before);
    } finally {
      controller.abort();
      observed.restore();
      validation.mockRestore();
    }

    const retried = await mcp.callTool(request);
    if (retried.isError) throw new Error(JSON.stringify(retried.content));
    const restoredIds = new Set(
      (await readBundle()).records.map(({ evidence_id }) => evidence_id),
    );
    expect(
      records.every(({ evidence_id }) => restoredIds.has(evidence_id)),
    ).toBe(true);
  } finally {
    await Promise.all(resources.map((resource) => resource.close()));
  }
});

it("retains a selected snapshot descriptor through MCP cleanup discovery and same-connection recovery", async () => {
  const root = await createTestTempDirectory("rea-mcp-snapshot-read-cleanup-");
  const resources: Array<{ close(): Promise<unknown> }> = [];
  const calls: string[] = [];
  let starts = 0;
  const { mcp, first, second } = await createSessionMcpHarness(
    root,
    () => {
      const provider = createCacheProvider(calls);
      return {
        ...provider,
        createClient: (...args) => {
          starts += 1;
          return provider.createClient(...args);
        },
      };
    },
    resources,
  );
  const snapshotPath = join(root, "selected-snapshot.json");
  let retained: OwnedFileHandle | undefined;
  let restoreClose = () => {};
  try {
    const original = await saveSelectedSnapshot(mcp, first, snapshotPath);
    const snapshotBytes = await readFile(snapshotPath);
    const snapshot = parseAnalysisSnapshot(
      JSON.parse(snapshotBytes.toString("utf8")),
    );
    expect(snapshot.entries).toHaveLength(1);
    const targetBytes = await readFile(first);
    const selectedIdentity = await stat(snapshotPath);
    const priorCalls = [...calls];
    const priorStarts = starts;
    const nativeClose = OwnedFileHandle.prototype.close;
    const closeFailure = new Error("Selected snapshot close refused");
    let denied = true;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if (this.handle.fd >= 0) {
          const identity = await this.handle.stat();
          if (
            identity.dev === selectedIdentity.dev &&
            identity.ino === selectedIdentity.ino &&
            denied
          ) {
            retained ??= this;
            expect(this).toBe(retained);
            throw closeFailure;
          }
        }
        return nativeClose.call(this);
      });
    restoreClose = () => close.mockRestore();
    const failed = parseMcpToolError(
      await mcp.callTool({
        name: "open_binary",
        arguments: { path: first, snapshot_path: snapshotPath },
      }),
    );
    expect(failed.error).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        resources: [snapshotPath],
        cleanup_reason: expect.stringContaining(closeFailure.message),
      },
    });
    if (retained === undefined)
      throw new Error("Selected snapshot owner was not retained");
    const descriptor = retained.handle.fd;
    expect(descriptor).toBeGreaterThanOrEqual(0);
    expect(await retained.handle.stat()).toMatchObject({
      dev: selectedIdentity.dev,
      ino: selectedIdentity.ino,
    });
    const pending = await readInventory(mcp);
    expect(pending.result).toMatchObject({
      open: false,
      cleanup_pending: true,
    });
    const blocked = parseMcpToolError(
      await mcp.callTool({ name: "open_binary", arguments: { path: second } }),
    );
    expect(blocked.error.code).toBe("cleanup_incomplete");
    expect(starts).toBe(priorStarts);
    expect(calls).toEqual(priorCalls);
    const stillBlocked = parseMcpToolError(
      await mcp.callTool({ name: "close_binary", arguments: {} }),
    );
    expect(stillBlocked.error).toMatchObject({
      code: "cleanup_incomplete",
      details: { resources: [snapshotPath] },
    });
    expect(retained.handle.fd).toBe(descriptor);
    denied = false;
    const recovered = await mcp.callTool({
      name: "close_binary",
      arguments: {},
    });
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    expect(retained.handle.fd).toBe(-1);
    const cleared = await readInventory(mcp);
    expect(cleared.result).toMatchObject({
      open: false,
      cleanup_pending: false,
    });
    const replayed = await mcp.callTool({
      name: "open_binary",
      arguments: { path: first, snapshot_path: snapshotPath },
    });
    expect(replayed.isError, JSON.stringify(replayed.content)).not.toBe(true);
    const replayEvidence = parseEvidence(
      (await mcp.callTool(query)).structuredContent,
    );
    expect(replayEvidence).toEqual({
      ...original,
      evidence_id: expect.any(String),
      evidence_links: [original.evidence_id],
      limitations: [
        ...original.limitations,
        expect.stringMatching(/snapshot.*did not re.run the provider/iu),
      ],
    });
    expect(replayEvidence.evidence_id).not.toBe(original.evidence_id);
    expect(starts).toBe(priorStarts);
    expect(calls).toEqual(priorCalls);
    expect(Buffer.compare(await readFile(snapshotPath), snapshotBytes)).toBe(0);
    expect(Buffer.compare(await readFile(first), targetBytes)).toBe(0);
  } finally {
    restoreClose();
    try {
      await mcp.callTool({ name: "close_binary", arguments: {} });
    } finally {
      try {
        await Promise.all(resources.map((resource) => resource.close()));
      } finally {
        await retained?.close();
      }
    }
  }
});
