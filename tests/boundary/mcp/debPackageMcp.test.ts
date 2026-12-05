import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, expect, it } from "vitest";

import { DEB_PACKAGE_TOOL_CONTRACTS } from "../../../src/contracts/deb/debPackageToolContracts.js";
import { debPackageSchema } from "../../../src/domain/deb/debPackage.js";
import {
  debPackageFixture,
  notArBytes,
} from "../../../src/deb/DebPackage.fixture.js";
import { createServer } from "../../../src/server/createServer.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const debContract = DEB_PACKAGE_TOOL_CONTRACTS.find(
  (item) => item.name === "inspect_deb_package",
);
if (debContract === undefined)
  throw new Error("Missing inspect_deb_package contract");
const completeDebEvidenceSchema = debContract.outputSchema.safeExtend({
  normalized_result: debPackageSchema,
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
    // The data member's header follows the even-padded control member; its
    // offset depends on the compressed control size, so derive it.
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

it("refuses malformed ar bytes and inspects xz-compressed members", async () => {
  const { client, close } = await connect();
  try {
    const root = await createTestTempDirectory("rea-deb-mcp-refuse-");
    const malformed = join(root, "not.deb");
    const xz = join(root, "hello.xz.deb");
    await writeFile(malformed, notArBytes());
    await writeFile(
      xz,
      debPackageFixture({
        controlCompression: "xz",
        dataCompression: "xz",
      }),
    );
    const invalid = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path: malformed },
    });
    expect(parseMcpToolError(invalid).error).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_deb_package",
        failure_kind: "malformed",
        format: "deb",
      },
    });
    const inspected = await client.callTool({
      name: "inspect_deb_package",
      arguments: { path: xz },
    });
    expect(inspected.isError, JSON.stringify(inspected.content)).not.toBe(true);
    const evidence = completeDebEvidenceSchema.parse(
      inspected.structuredContent,
    );
    expect(evidence.normalized_result.control?.package).toBe("hello");
    expect(
      evidence.normalized_result.ar.members.map((member) => member.name),
    ).toEqual(["debian-binary", "control.tar.xz", "data.tar.xz"]);
  } finally {
    await close();
  }
});

mcpTest(
  "summarizes a package over the agent result budget and keeps complete Evidence retained",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Debian package inspection must not start a deep provider",
      );
    });
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    try {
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
      await writeFile(
        large,
        debPackageFixture({
          dataEntries: Array.from({ length: 400 }, (_, index) => ({
            name: `./usr/share/many-files/file-${String(index).padStart(4, "0")}.txt`,
            content: "x",
            mode: 0o644,
          })),
        }),
      );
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
      // The retained parent is read without reopening the package.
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
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "refuses with paging facts when the summary itself is over the agent result budget",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Debian package inspection must not start a deep provider",
      );
    });
    // The smallest budget, so the summary's own ar member rows exceed it.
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
    try {
      const root = await createTestTempDirectory("rea-deb-summary-budget-");
      const path = join(root, "many-members_1.0_all.deb");
      await writeFile(
        path,
        debPackageFixture({
          // 29 more members stay under the 32-member ar admission.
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
              // The note describes the refusal, not a delivered summary.
              note: expect.stringContaining("so neither was delivered"),
            },
          },
        },
        // inspect_deb_package is idempotent, so repeating it is offered.
        remediation: { action: expect.stringContaining("detail complete") },
      });
      // The named next call pages the retained complete Evidence.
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
      // The page that next names fits the same 4,096-byte budget.
      const [text] = page.content as { type: string; text?: string }[];
      expect(Buffer.byteLength(String(text?.text))).toBeLessThanOrEqual(4096);
    } finally {
      await session.close();
    }
  },
);
