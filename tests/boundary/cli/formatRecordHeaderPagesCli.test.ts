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
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  HEADER_BYTES,
  journalBytes,
} from "../../../src/domain/linux/systemdJournal.fixture.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  mftAttributedHeaderPageFixture,
  mftHeaderPageFixture,
  mftLargeHeaderPageFixture,
} from "../../fixtures/ntfsMftHeaderPage.js";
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

const inventoryFormat = async (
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
    const { client, path, parent } = await inventoryFormat(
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
    const { client, path, parent } = await inventoryFormat(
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
    const { client, path, parent } = await inventoryFormat(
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
    const { client, path, parent } = await inventoryFormat(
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
    const { client, path, parent } = await inventoryFormat(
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
    const { client, path, parent } = await inventoryFormat(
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
cliTest(
  "reads a later MFT FILE header page from inline Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-mft-pages-cli-");
    const path = join(root, "$MFT");
    await writeFile(path, mftHeaderPageFixture());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const request = join(root, "mft-page.json");
    await writeFile(
      request,
      JSON.stringify({
        source: { kind: "inline", evidence: parseEvidence(inspected.json) },
        view: {
          kind: "inventory",
          collection: "format_record_headers",
          artifact_path: path,
          offset: 32,
          limit: 1,
        },
      }),
    );
    const page = await cli.run({
      arguments: ["inspect-analysis-view", request, "--json"],
    });
    expect(page.exitCode, page.stderr).toBe(0);
    const view = analysisViewResultSchema.parse(
      parseEvidence(page.json).normalized_result,
    );
    if (view.kind !== "inventory")
      throw new Error("Expected an inventory page");
    expect(view.items).toMatchObject([{ index: 34, fileOffset: 34 * 1024 }]);
    expect(view.coverage).toMatchObject({
      examined: 1,
      next_offset: 33,
      total: 40,
    });
  },
);

mcpTest(
  "pages MFT FILE headers in ordinal order across physical slot gaps",
  async ({ mcp, onTestFinished }) => {
    const bytes = mftHeaderPageFixture();
    const { client, path, parent } = await inventoryFormat(
      mcp,
      onTestFinished,
      bytes,
      "$MFT",
    );
    const first = pageResult(await readPage(client, parent, path, 0));
    expect(first.items).toHaveLength(32);
    expect(first.items[31]).toMatchObject({ index: 32, fileOffset: 32 * 1024 });
    expect(first.coverage).toMatchObject({ next_offset: 32, total: 40 });

    const later = pageResult(await readPage(client, parent, path, 32, 2));
    expect(later.items).toMatchObject([
      { index: 34, fileOffset: 34 * 1024, fixups: { verifiedSectors: 2 } },
      { index: 35, fileOffset: 35 * 1024 },
    ]);
    expect(later.coverage).toMatchObject({ next_offset: 34, total: 40 });

    const last = pageResult(await readPage(client, parent, path, 34));
    expect(last.items).toHaveLength(6);
    expect(last.items[0]).toMatchObject({ index: 36 });
    expect(last.items[5]).toMatchObject({ index: 41 });
    expect(last.coverage).toMatchObject({ next_offset: null, exhausted: true });
    const empty = pageResult(await readPage(client, parent, path, 40));
    expect(empty.items).toEqual([]);
    expect(empty.coverage).toMatchObject({ status: "empty", total: 40 });

    const changed = Buffer.from(bytes);
    changed.writeUInt16LE(2, 34 * 1024 + 16);
    await writeFile(path, changed);
    expect(
      parseMcpToolError(await readPage(client, parent, path, 32)),
    ).toMatchObject({
      error: {
        code: "artifact_integrity_mismatch",
        details: { integrity_check: "container-identity" },
      },
    });
  },
);

mcpTest(
  "returns filenames and the earlier extension from a later MFT page",
  async ({ mcp, onTestFinished }) => {
    const bytes = mftAttributedHeaderPageFixture();
    const { client, path, parent } = await inventoryFormat(
      mcp,
      onTestFinished,
      bytes,
      "$MFT",
    );
    const later = pageResult(await readPage(client, parent, path, 32, 1));
    expect(later.coverage).toMatchObject({
      examined: 1,
      next_offset: 33,
      total: 40,
    });
    expect(later.items).toEqual([
      expect.objectContaining({
        index: 34,
        fileOffset: 34 * 1024,
        sequenceNumber: 5,
        hardLinkCount: 1,
        flags: { raw: 1, names: ["in-use"], unknownMask: 0 },
        inUse: true,
        directory: false,
        usedBytes: 224,
        totalBytes: 1024,
        extentValid: true,
        baseRecordReference: null,
        declaredRecordNumber: 34,
        recordNumberMatchesSlot: true,
        logFileSequenceNumber: "0",
        firstAttributeOffset: 56,
        nextAttributeId: 3,
        fileNames: [
          expect.objectContaining({
            fileOffset: 34 * 1024 + 80,
            name: "later",
            namespace: 1,
            parent: { recordNumber: 9, sequenceNumber: 4 },
            createdFileTime: "133000000000000001",
            modifiedFileTime: "0",
            mftChangedFileTime: "0",
            accessedFileTime: "0",
            allocatedBytes: "0",
            dataBytes: "9007199254740993",
            fileAttributes: 0x20,
            reparseOrEa: 0,
          }),
        ],
        fileNameCoverage: "incomplete",
        attributeCoverage: "complete",
        attributes: [
          expect.objectContaining({
            fileOffset: 34 * 1024 + 56,
            type: 0x30,
            id: 1,
            name: "",
          }),
          expect.objectContaining({
            fileOffset: 34 * 1024 + 160,
            type: 0x20,
            id: 2,
            name: "",
          }),
        ],
        attributeListResolution: {
          coverage: "complete",
          knownEntryCount: 1,
          omittedKnownEntries: 0,
          unreadListAttributeOffsets: [],
          incompleteRecordIndices: [],
          references: [
            {
              listEntryFileOffset: 34 * 1024 + 184,
              result: { kind: "resolved", attributeFileOffset: 1080 },
            },
          ],
          linkedAttributes: [
            expect.objectContaining({ fileOffset: 1080, type: 0x30, id: 3 }),
          ],
          linkedFileNames: [
            expect.objectContaining({
              fileOffset: 1104,
              name: "linked",
              namespace: 1,
              parent: { recordNumber: 9, sequenceNumber: 4 },
              createdFileTime: "133000000000000001",
              dataBytes: "9007199254740993",
            }),
          ],
        },
        fixups: {
          sequenceNumber: 0xa55a,
          entries: 3,
          verifiedSectors: 2,
          coveredSectors: 2,
          mismatchSector: null,
          malformed: false,
        },
      }),
    ]);
  },
);

mcpTest(
  "bounds a large later MFT FILE header page and resumes by returned ordinals",
  async ({ mcp, onTestFinished }) => {
    const { client, path, parent } = await inventoryFormat(
      mcp,
      onTestFinished,
      mftLargeHeaderPageFixture(),
      "$MFT",
    );
    const response = await readPage(client, parent, path, 32, 32);
    if (response.isError) {
      const error = parseMcpToolError(response);
      throw new Error(JSON.stringify(error).slice(0, 1000));
    }
    const first = pageResult(response);
    expect(first.byte_limited).toBe(true);
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(32);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(
      first.items.map((item) => ("index" in item ? item.index : null)),
    ).toEqual(
      Array.from({ length: first.items.length }, (_, index) => 32 + index),
    );
    expect(first.items[0]).toMatchObject({
      index: 32,
      attributes: [
        expect.anything(),
        expect.objectContaining({
          storage: expect.objectContaining({
            listEntries: expect.any(Array),
          }),
        }),
      ],
      attributeListResolution: { knownEntryCount: 2000 },
    });
    expect(first.coverage).toMatchObject({
      examined: first.items.length,
      total: 64,
      next_offset: 32 + first.items.length,
      exhausted: false,
    });
    const second = pageResult(
      await readPage(client, parent, path, first.coverage.next_offset!, 32),
    );
    expect(second.items.length).toBeGreaterThan(0);
    expect(second.items[0]).toMatchObject({
      index: first.coverage.next_offset,
    });
    expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    expect(second.coverage).toMatchObject({
      examined: second.items.length,
      total: 64,
      next_offset: first.coverage.next_offset! + second.items.length,
    });
    const one = pageResult(await readPage(client, parent, path, 32, 1));
    expect(one.items).toEqual(first.items.slice(0, 1));
    expect(one.byte_limited).toBeUndefined();
    const last = pageResult(await readPage(client, parent, path, 63, 32));
    expect(last.items).toHaveLength(1);
    expect(last.items[0]).toMatchObject({ index: 63 });
    expect(last.coverage).toMatchObject({
      next_offset: null,
      exhausted: true,
      total: 64,
    });
  },
);
