import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import { expect, type OnTestFinishedHandler } from "vitest";

import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  HEADER_BYTES,
  journalBytes,
} from "../../../src/domain/linux/systemdJournal.fixture.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSingleEntryZip } from "../../fixtures/zipNames.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { openArtifactTarget } from "../../support/mcp/artifactSession.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";

const objectOffset = (index: number): number => HEADER_BYTES + index * 32;

const readPage = async (
  client: Client,
  parent: string,
  path: string,
  offset: number,
  limit = 64,
) =>
  client.callTool({
    name: "inspect_analysis_view",
    arguments: {
      source: { kind: "retained-evidence", evidence_id: parent },
      view: {
        kind: "inventory",
        collection: "format_record_headers",
        artifact_path: path,
        offset,
        limit,
      },
    },
  });

const pageResult = (reply: Awaited<ReturnType<typeof readPage>>) => {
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
          view: {
            kind: "inventory",
            collection: "format_record_headers",
            artifact_path: journal,
            offset,
            limit: 64,
          },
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
    expect(view.items[0]).toMatchObject({ offset: HEADER_BYTES + 32 * 32 });
    expect(view.coverage).toMatchObject({ total: 40, exhausted: true });

    const changed = Buffer.from(bytes);
    changed.writeUInt8(3, HEADER_BYTES + 33 * 32);
    await writeFile(journal, changed);
    const refused = await page(32);
    expect(refused.exitCode).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toMatch(/changed/u);

    // The CLI path also returns a retained identity that the MCP adapter pages
    // by evidence id.
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path: journal });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const mcpParent = await call("inspect_artifact", { detail: "complete" });
    expect(mcpParent.isError, JSON.stringify(mcpParent.content)).not.toBe(true);
    const parentId = parseEvidence(mcpParent.structuredContent).evidence_id;
    const mcpPage = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: parentId },
      view: {
        kind: "inventory",
        collection: "format_record_headers",
        artifact_path: journal,
        offset: 32,
        limit: 64,
      },
    });
    expect(mcpPage.isError, JSON.stringify(mcpPage)).not.toBe(true);
    const mcpView = analysisViewResultSchema.parse(
      parseEvidence(mcpPage.structuredContent).normalized_result,
    );
    if (mcpView.kind !== "inventory")
      throw new Error("Expected an inventory page");
    expect(mcpView.items).toHaveLength(8);
    expect(mcpView.items[0]).toMatchObject({ offset: objectOffset(32) });
    expect(mcpView.coverage).toMatchObject({ total: 40, exhausted: true });
    await call("close_binary", {});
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
