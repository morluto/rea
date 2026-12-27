import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { expect, vi, type OnTestFinishedHandler } from "vitest";

import { SystemdJournalArtifactReader } from "../../../src/artifacts/SystemdJournalArtifactReader.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import {
  projectAnalysisError,
  projectAnalysisErrorWithoutPartialObservation,
} from "../../../src/domain/analysisErrorProjection.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  HEADER_BYTES,
  journalBytes,
} from "../../../src/domain/linux/systemdJournal.fixture.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSingleEntryZip } from "../../fixtures/zipNames.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { openArtifactTarget } from "../../support/mcp/artifactSession.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const objectOffset = (index: number): number => HEADER_BYTES + index * 32;

const pageView = (path: string, offset: number, limit = 64) =>
  ({
    kind: "inventory",
    collection: "format_record_headers",
    artifact_path: path,
    offset,
    limit,
  }) as const;

const pageRequest = (
  parent: string,
  path: string,
  offset: number,
  limit = 64,
) => ({
  name: "inspect_analysis_view",
  arguments: {
    source: { kind: "retained-evidence", evidence_id: parent },
    view: pageView(path, offset, limit),
  },
});

const readPage = (
  client: Client,
  parent: string,
  path: string,
  offset: number,
  limit = 64,
) => client.callTool(pageRequest(parent, path, offset, limit));

const pageResult = (reply: CallToolResult) => {
  expect(reply.isError, JSON.stringify(reply.structuredContent)).not.toBe(true);
  const view = analysisViewResultSchema.parse(
    parseEvidence(reply.structuredContent).normalized_result,
  );
  if (view.kind !== "inventory") throw new Error("Expected an inventory page");
  return view;
};

const inventoryJournal = async (
  mcp: TestMcp,
  onTestFinished: (handler: OnTestFinishedHandler) => void,
  bytes: Buffer | string,
  name = "system.journal",
) => {
  const directory = await createTestTempDirectory("rea-journal-pages-");
  const path = join(directory, name);
  await writeFile(path, bytes);
  const client = await openArtifactTarget(mcp, onTestFinished, path);
  const inspected = await client.callTool({
    name: "inspect_artifact",
    arguments: { detail: "complete" },
  });
  expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
  return {
    client,
    path,
    parent: parseEvidence(inspected.structuredContent).evidence_id,
  };
};

cliTest(
  "pages journal object headers past the inline window from inline Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-journal-pages-cli-");
    const journal = join(root, "system.journal");
    const bytes = journalBytes({
      objects: Array.from({ length: 40 }, () => ({ type: 1, size: 32 })),
    });
    await writeFile(journal, bytes);
    const inspected = await cli.run({
      arguments: [
        "inspect-artifact",
        journal,
        "--detail",
        "complete",
        "--json",
      ],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const parent = parseEvidence(inspected.json);
    const page = async (offset: number) => {
      const request = join(root, `page-${String(offset)}.json`);
      await writeFile(
        request,
        JSON.stringify({
          source: { kind: "inline", evidence: parent },
          view: pageView(journal, offset),
        }),
      );
      return cli.run({
        arguments: ["inspect-analysis-view", request, "--json"],
      });
    };
    const later = await page(32);
    expect(later.exitCode, later.stderr).toBe(0);
    const view = analysisViewResultSchema.parse(
      parseEvidence(later.json).normalized_result,
    );
    if (view.kind !== "inventory")
      throw new Error("Expected an inventory page");
    expect(view.items).toHaveLength(8);
    expect(view.items[0]).toMatchObject({ offset: objectOffset(32) });
    expect(view.coverage).toMatchObject({ total: 40, exhausted: true });

    const call = await cli.sharedMcpCall!();
    await callOk(call, "open_binary", { path: journal });
    try {
      const mcpParent = await callOk(call, "inspect_artifact", {
        detail: "complete",
      });
      const parentId = parseEvidence(mcpParent.structuredContent).evidence_id;
      const mcpView = pageResult(
        await call("inspect_analysis_view", {
          source: { kind: "retained-evidence", evidence_id: parentId },
          view: pageView(journal, 32),
        }),
      );
      expect(mcpView.items).toEqual(view.items);
      expect(mcpView.coverage).toEqual(view.coverage);
    } finally {
      await callOk(call, "close_binary");
    }

    const changed = Buffer.from(bytes);
    changed.writeUInt8(3, objectOffset(33));
    await writeFile(journal, changed);
    const refused = await page(32);
    expect(refused.exitCode).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toMatch(/changed/u);
  },
);

mcpTest(
  "pages journal object headers past the inline window by re-reading the file",
  async ({ mcp, onTestFinished }) => {
    const objects = Array.from({ length: 40 }, () => ({ type: 1, size: 32 }));
    const { client, path, parent } = await inventoryJournal(
      mcp,
      onTestFinished,
      journalBytes({ objects }),
    );
    const later = pageResult(await readPage(client, parent, path, 32));
    expect(later.items).toHaveLength(8);
    expect(later.items[0]).toMatchObject({
      offset: objectOffset(32),
      type: "data",
    });
    expect(later.coverage).toMatchObject({
      status: "page",
      examined: 8,
      total: 40,
      next_offset: null,
      exhausted: true,
    });
    const first = pageResult(await readPage(client, parent, path, 0, 64));
    expect(first.items).toHaveLength(32);
    expect(first.coverage).toMatchObject({ next_offset: 32, total: 40 });
    const last = pageResult(await readPage(client, parent, path, 39, 5));
    expect(last.items).toEqual([
      expect.objectContaining({ offset: objectOffset(39) }),
    ]);
    const empty = pageResult(await readPage(client, parent, path, 40));
    expect(empty.items).toEqual([]);
    expect(empty.coverage).toMatchObject({ status: "empty", total: 40 });
  },
);

mcpTest(
  "preserves a cancelled journal page and retries its failed reader close",
  async ({ mcp, onTestFinished }) => {
    const objects = Array.from({ length: 40 }, () => ({ type: 1, size: 32 }));
    const { client, path, parent } = await inventoryJournal(
      mcp,
      onTestFinished,
      journalBytes({ objects }),
    );
    const request = pageRequest(parent, path, 32, 3);
    const gate = phaseGate();
    const controller = new AbortController();
    const reason = new Error("stop during journal page close");
    const serverSide = new Promise<never>(() => undefined);
    const closing = vi
      .spyOn(SystemdJournalArtifactReader.prototype, "close")
      .mockImplementationOnce(async () => {
        await gate.hold();
        throw new Error("journal page descriptor close failed");
      });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const observed = observeToolCall(request.name, { kind: "none" });
    try {
      const cancelled = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      await gate.reached(cancelled, "journal page reader close");
      controller.abort(reason);
      await observed.cancelled(serverSide, "journal page cancellation");
      expect(await cancelled).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      gate.release();
      await observed.settled(serverSide, "cancelled journal page");
      expect(observed.replies).toEqual([]);
      expect(delivery).toHaveBeenCalledTimes(1);
      const failure = delivery.mock.calls[0]?.[0];
      if (failure === undefined) throw new Error("Expected page failure");
      expect(failure.cleanupIncomplete).toBe(true);
      expect(failure.cleanupResources).toEqual([path]);
      expect(failure.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
      expect(failure.partialObservation).toMatchObject({
        operation: request.name,
        normalized_result: {
          items: [32, 33, 34].map((index) =>
            expect.objectContaining({
              offset: objectOffset(index),
              type: "data",
            }),
          ),
          coverage: { next_offset: 35, total: 40, exhausted: false },
        },
      });
      expect(
        JSON.stringify(projectAnalysisErrorWithoutPartialObservation(failure)),
      ).not.toContain(`"offset":${objectOffset(32)}`);
      expect(closing).toHaveBeenCalledTimes(1);

      const retried = pageResult(await client.callTool(request));
      expect(retried.items).toHaveLength(3);
      expect(retried.coverage.next_offset).toBe(35);
      expect(closing).toHaveBeenCalledTimes(3);
      expect(closing.mock.contexts[1]).toBe(closing.mock.contexts[0]);
      expect(failure.cleanupIncomplete).toBe(false);
      expect(projectAnalysisError(failure).code).toBe("cancelled");
    } finally {
      controller.abort();
      gate.release();
      observed.restore();
      delivery.mockRestore();
      closing.mockRestore();
    }
  },
);

mcpTest(
  "reports a malformed object inside a later page as a header",
  async ({ mcp, onTestFinished }) => {
    const objects = [
      ...Array.from({ length: 35 }, () => ({ type: 1, size: 32 })),
      { type: 3, size: 8 },
    ];
    const { client, path, parent } = await inventoryJournal(
      mcp,
      onTestFinished,
      journalBytes({ objects, tailBytes: 16 }),
    );
    const page = pageResult(await readPage(client, parent, path, 32));
    expect(page.items.map((item) => (item as { size: number }).size)).toEqual([
      32, 32, 32, 8,
    ]);
    expect(page.items[3]).toMatchObject({
      offset: objectOffset(35),
      type: "entry",
    });
    expect(page.coverage).toMatchObject({ total: 36, exhausted: true });
  },
);

mcpTest(
  "refuses a page when the file changed after inventory",
  async ({ mcp, onTestFinished }) => {
    const objects = Array.from({ length: 40 }, () => ({ type: 1, size: 32 }));
    const bytes = journalBytes({ objects });
    const { client, path, parent } = await inventoryJournal(
      mcp,
      onTestFinished,
      bytes,
    );
    pageResult(await readPage(client, parent, path, 32));
    const changed = Buffer.from(bytes);
    changed.writeUInt8(3, objectOffset(33));
    await writeFile(path, changed);
    expect(
      parseMcpToolError(await readPage(client, parent, path, 32)),
    ).toMatchObject({
      error: {
        code: "artifact_integrity_mismatch",
        details: {
          integrity_check: "container-identity",
          declared_sha256: expect.any(String),
          calculated_sha256: expect.any(String),
        },
      },
    });
  },
);

mcpTest(
  "refuses record pages for a format without a record window",
  async ({ mcp, onTestFinished }) => {
    const { client, path, parent } = await inventoryJournal(
      mcp,
      onTestFinished,
      await createSingleEntryZip("a.txt", "a"),
      "bundle.zip",
    );
    expect(
      parseMcpToolError(await readPage(client, parent, path, 0)),
    ).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [
            expect.objectContaining({
              path: ["view"],
              message: expect.stringContaining("declares none"),
            }),
          ],
        },
      },
    });
  },
);

mcpTest(
  "opens only the file the caller names, never Evidence's display path",
  async ({ mcp, onTestFinished }) => {
    const objects = Array.from({ length: 40 }, () => ({ type: 1, size: 32 }));
    const bytes = journalBytes({ objects });
    const { client, path, parent } = await inventoryJournal(
      mcp,
      onTestFinished,
      bytes,
    );
    const copy = join(await createTestTempDirectory("rea-journal-copy-"), "c");
    await writeFile(copy, bytes);
    await writeFile(path, "replaced\n");
    const page = pageResult(await readPage(client, parent, copy, 32));
    expect(page.items).toHaveLength(8);
    const missing = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent },
        view: { kind: "inventory", collection: "format_record_headers" },
      },
    });
    expect(missing.isError).toBe(true);
  },
);
