import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, expect, it, onTestFinished, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";

import { DEB_PACKAGE_TOOL_CONTRACTS } from "../../../src/contracts/deb/debPackageToolContracts.js";
import { debPackageSchema } from "../../../src/domain/deb/debPackage.js";
import { debPackageFixture } from "../../../src/deb/DebPackage.fixture.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

// distinct-adapter: Acceptance checks packaged CLI/MCP parity. This suite checks schemas, absolute paths, partial results, and retained paging.
const debContract = DEB_PACKAGE_TOOL_CONTRACTS.find(
  (item) => item.name === "inspect_deb_package",
);
if (debContract === undefined)
  throw new Error("Missing inspect_deb_package contract");
const completeDebEvidenceSchema = debContract.outputSchema.safeExtend({
  normalized_result: debPackageSchema,
});

const manyFilesPackage = () =>
  debPackageFixture({
    dataEntries: Array.from({ length: 400 }, (_, index) => ({
      name: `./usr/share/many-files/file-${String(index).padStart(4, "0")}.txt`,
      content: "x",
      mode: 0o644,
    })),
  });

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const connect = () =>
  createApplicationMcpHarness({
    session: createTestBinarySession(() => {
      throw new Error(
        "Debian package inspection must not start a deep provider",
      );
    }),
    serverOptions: {
      environment: {
        ...process.env,
        REA_MCP_MAX_INPUT_ELEMENTS: process.env.REA_MCP_MAX_INPUT_ELEMENTS,
      },
    },
    schemaValidator: schemaValidation,
  });

mcpTest(
  "stops scanning retained Debian package entries on MCP cancellation",
  async ({ mcp }) => {
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error(
          "Debian package inspection must not start a deep provider",
        );
      }),
    );
    const client = await mcp.connect(
      createServer({ kind: "session", session }),
    );
    const path = join(
      await createTestTempDirectory("rea-deb-summary-cancel-"),
      "many-files.deb",
    );
    await writeFile(path, manyFilesPackage());
    const complete = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path, detail: "complete" },
    });
    expect(complete.isError, JSON.stringify(complete.content)).not.toBe(true);
    const parent = completeDebEvidenceSchema.parse(complete.structuredContent);
    const paths = new Set(
      parent.normalized_result.data_entries.map((entry) => entry.path),
    );
    expect(paths.size).toBe(400);
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    expect(before).toContain(parent.evidence_id);

    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: { kind: "summary" },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel retained Debian package summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const visited = new Set<string>();
    const entryPath = (value: unknown) =>
      isRecord(value) && typeof value.path === "string" && paths.has(value.path)
        ? value.path
        : undefined;
    const visit = (row: unknown) => {
      const name = entryPath(row);
      if (name === undefined) return;
      if (visited.size === 0) {
        setImmediate(() => controller.abort(reason));
        queued.arrive();
      }
      visited.add(name);
    };
    const ownKeys = Reflect.ownKeys;
    const compare = vi.spyOn(Reflect, "ownKeys").mockImplementation((value) => {
      visit(value);
      return ownKeys(value);
    });
    const entries = Array.prototype.entries;
    const scan = vi
      .spyOn(Array.prototype, "entries")
      .mockImplementation(function (this: unknown[]) {
        const iterator = entries.call(this);
        if (this.length !== paths.size || entryPath(this[0]) === undefined)
          return iterator;
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const step = next();
          if (!step.done) visit(step.value[1]);
          return step;
        };
        return iterator;
      });
    const restore = () => {
      scan.mockRestore();
      compare.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "Debian package entry scan");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "Debian summary cancellation",
    );
    restore();
    expect.soft(visited.size).toBeLessThan(paths.size);
    expect.soft(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(before);

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(
      debContract.outputSchema.parse(retry.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      summary: { package: "hello", data_entry_count: paths.size },
    });
  },
);

it("advertises inspect_deb_package and reads package identity", async () => {
  const { client, close } = await connect();
  try {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_deb_package",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    if (advertised === undefined)
      throw new Error("Missing advertised inspect_deb_package tool");
    expect(advertised.outputSchema).toBeUndefined();
    expect(
      schemaValidation.assertions.validateSchema(
        canonicalOutputSchema(advertised.name),
      ),
    ).toBe(true);
    const root = await createTestTempDirectory("rea-deb-mcp-");
    const path = join(root, "hello_2.03-1_all.deb");
    await writeFile(path, debPackageFixture());
    const response = await client.callTool(
      { name: "inspect_deb_package", arguments: { path } },
      { toolDefinition: advertised },
    );
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = completeDebEvidenceSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result.control?.package).toBe("hello");
    expect(evidence.normalized_result.control?.version).toMatchObject({
      epoch: 1,
      upstream: "2.03",
      revision: "1",
    });
    expect(evidence.normalized_result.ar.format_version).toBe("2.0");
  } finally {
    await close();
  }
});

it("requires an absolute path for inspect_deb_package", async () => {
  const { client, close } = await connect();
  try {
    const response = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path: "hello.deb" },
    });
    expect(response.isError).toBe(true);
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "invalid_request",
      details: { operation: "inspect_deb_package" },
    });
  } finally {
    await close();
  }
});

it("delivers the parsed control facts when data.tar is refused", async () => {
  const { client, close } = await connect();
  try {
    const root = await createTestTempDirectory("rea-deb-mcp-partial-");
    const path = join(root, "bad-data.deb");
    const bytes = debPackageFixture({ corruptDataChecksum: true });
    await writeFile(path, bytes);
    const dataHeader = bytes.indexOf("data.tar.gz", 8, "latin1");
    const dataOffset = dataHeader + 60;
    const response = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path },
    });
    expect(response.isError).toBe(true);
    const { error } = parseMcpToolError(response);
    expect(error).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_deb_package",
        failure_kind: "malformed",
        format: "deb",
        diagnostics: {
          partial: {
            ar: {
              members: expect.arrayContaining([
                expect.objectContaining({
                  name: "data.tar.gz",
                  offset: dataOffset,
                }),
              ]),
            },
            control: {
              package: "hello",
              version: { raw: "1:2.03-1" },
              maintainer_scripts: expect.arrayContaining([
                expect.objectContaining({ name: "postinst" }),
              ]),
            },
          },
        },
      },
    });
  } finally {
    await close();
  }
});

mcpTest(
  "summarizes a package over the agent result budget and keeps complete Evidence retained",
  async ({ mcp }) => {
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error(
          "Debian package inspection must not start a deep provider",
        );
      }),
    );
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    const root = await createTestTempDirectory("rea-deb-mcp-budget-");
    const small = join(root, "hello_2.03-1_all.deb");
    await writeFile(small, debPackageFixture());
    const inline = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path: small },
    });
    expect(inline.isError, JSON.stringify(inline.content)).not.toBe(true);
    expect(
      completeDebEvidenceSchema.parse(inline.structuredContent).operation,
    ).toBe("inspect_deb_package");

    const large = join(root, "many-files_1.0_all.deb");
    await writeFile(large, manyFilesPackage());
    const summarized = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path: large },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const summary = debContract.outputSchema.parse(
      budgetedSummaryOf(summarized),
    );
    expect(summary).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        kind: "summary",
        parent_operation: "inspect_deb_package",
        summary: { package: "hello", data_entry_count: 400 },
      },
    });
    const { parent_evidence_id: parentId } = summary.normalized_result as {
      readonly parent_evidence_id: string;
    };
    const moved = `${large}.moved`;
    await rename(large, moved);
    const retained = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parentId },
        view: { kind: "evidence-json", offset: 0 },
      },
    });
    expect(retained.isError, JSON.stringify(retained.content)).not.toBe(true);
    expect(JSON.stringify(retained.structuredContent)).toContain(
      "file-0000.txt",
    );
    await rename(moved, large);
    const complete = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path: large, detail: "complete" },
    });
    const evidence = completeDebEvidenceSchema.parse(
      complete.structuredContent,
    );
    expect(evidence.evidence_id).toBe(parentId);
    expect(evidence.normalized_result.data_entries).toHaveLength(400);
  },
);

mcpTest(
  "refuses with paging facts when the summary itself is over the agent result budget",
  async ({ mcp }) => {
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error(
          "Debian package inspection must not start a deep provider",
        );
      }),
    );
    const environment = {
      ...testDeliveryEnvironment(process.env, "budgeted"),
      REA_AGENT_RESULT_BUDGET_BYTES: "4096",
    };
    const client = await mcp.connect(
      createServer({ kind: "session", session }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    const root = await createTestTempDirectory("rea-deb-summary-budget-");
    const path = join(root, "many-members_1.0_all.deb");
    await writeFile(
      path,
      debPackageFixture({
        extraMembers: Array.from({ length: 29 }, (_, index) => ({
          name: `_extra-member${String(index).padStart(2, "0")}`,
          data: Buffer.from("x"),
        })),
      }),
    );
    const refused = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path },
    });
    const { error } = parseMcpToolError(refused);
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: {
          agent_budget: {
            kind: "agent-budget-summary",
            budget_bytes: 4096,
            retained: "session",
            next: { operation: "inspect_analysis_view" },
            note: expect.stringContaining("so neither was delivered"),
          },
        },
      },
      remediation: { action: expect.stringContaining("detail complete") },
    });
    const next = (
      error.details as {
        reported_limits: {
          agent_budget: { next: { arguments: Record<string, unknown> } };
        };
      }
    ).reported_limits.agent_budget.next.arguments;
    const page = await client.callTool({
      name: "inspect_analysis_view",
      arguments: next,
    });
    expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
    const [text] = page.content as { type: string; text?: string }[];
    expect(Buffer.byteLength(String(text?.text))).toBeLessThanOrEqual(4096);
  },
);
