import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { withCanonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Client } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { SESSION_TOOL_CONTRACTS } from "../../../src/contracts/sessionToolContracts.js";
import { peResourcesSchema } from "../../../src/domain/native/peResources.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";

type PeResourceCall = (
  arguments_: Record<string, unknown>,
) => ReturnType<Client["callTool"]>;

const expectPeInputFailureAcrossAdapters = async (input: {
  readonly cli: TestCli;
  readonly call: PeResourceCall;
  readonly path: string;
  readonly reason: "invalid_format" | "invalid_value" | "unrecognized";
}) => {
  const { cli, call, path, reason } = input;
  const result = await cli.run({
    arguments: ["inspect-pe-resources", path, "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject(
    reason === "invalid_value"
      ? {
          code: "invalid_request",
          category: "invalid_input",
          details: {
            operation: "inspect_pe_resources",
            issues: [{ path: ["path"], reason }],
          },
        }
      : {
          code: "unsupported_target",
          category: "unsupported_target",
          details: {
            operation: "inspect_pe_resources",
            path,
            failure_kind:
              reason === "unrecognized"
                ? reason
                : expect.stringMatching(/^(?:malformed|truncated)$/u),
          },
        },
  );
  const response = await call({ path });
  expect(response.isError).toBe(true);
  expect(response.structuredContent).toBeUndefined();
  expectAdapterErrorParity(
    parseMcpToolError(response).error,
    result.json,
    "inspect_pe_resources",
  );
};

const expectPeInputFailuresAcrossAdapters = async (input: {
  readonly cli: TestCli;
  readonly call: PeResourceCall;
  readonly root: string;
}) => {
  const { cli, call, root } = input;
  const foreignPath = join(root, "foreign.exe");
  await writeFile(foreignPath, Buffer.from("not a PE image"));
  const damagedPath = join(root, "damaged.exe");
  const damaged = peResourceFixture();
  damaged.bytes.writeUInt32LE(0x80000000, (damaged.entryOffsets[0] ?? 0) + 4);
  await writeFile(damagedPath, damaged.bytes);

  for (const [path, reason] of [
    [join(root, "missing.exe"), "invalid_value"],
    [foreignPath, "unrecognized"],
    [damagedPath, "invalid_format"],
  ] as const)
    await expectPeInputFailureAcrossAdapters({
      cli,
      call,
      path,
      reason,
    });
};

const contract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_pe_resources",
);

const expectPeMetadataRefusalAcrossAdapters = async (
  cli: TestCli,
  call: PeResourceCall,
  root: string,
): Promise<void> => {
  const payload = Buffer.from("text");
  const retainedName = "Evidence".repeat(5_000);
  const fixture = peResourceFixture(
    false,
    [
      ...Array.from({ length: 38 }, (_, index) => ({
        type: 10,
        name: retainedName,
        language: index + 1,
        payload,
      })),
      {
        type: 11,
        name: "S".repeat(65_535),
        language: 1033,
        payload,
      },
    ],
    256 * 1024,
  );
  const path = join(root, "resource-names.exe");
  await writeFile(path, fixture.bytes);
  const result = await cli.run({
    arguments: ["inspect-pe-resources", path, "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    code: "resource_constraint",
    details: {
      resource: "memory",
      reported_limits: {
        boundary: "pe_resource_metadata_bytes",
        maximum: 8 * 1024 * 1024,
        maximum_metadata_bytes: 8 * 1024 * 1024,
      },
    },
  });
  const response = await call({ path });
  expect(response.isError).toBe(true);
  const { error } = parseMcpToolError(response);
  const cliJson = result.json as {
    readonly remediation: { readonly action: string };
    readonly details: { readonly limit: { readonly cli_flag?: string } };
  };
  expect(cliJson.details.limit.cli_flag).toBe("--max-metadata-bytes");
  expect(cliJson.remediation.action).toContain("--max-metadata-bytes");
  expect(error.remediation.action).toContain(
    "Pass a larger max_metadata_bytes on the next inspect_pe_resources call",
  );
  const { cli_flag: _flag, ...cliLimit } = cliJson.details.limit;
  const { remediation: _mcpRemediation, ...mcpFacts } = error;
  const { remediation: _cliRemediation, ...cliFacts } = cliJson;
  expect(mcpFacts).toEqual({
    ...cliFacts,
    details: { ...cliJson.details, limit: cliLimit },
  });
};

const expectPeInventoriesAcrossAdapters = async (
  cli: TestCli,
  call: PeResourceCall,
  root: string,
): Promise<void> => {
  for (const plus of [false, true]) {
    const fixture = peResourceFixture(plus);
    const virtualSize = fixture.bytes.readUInt32LE(fixture.sectionAt + 8);
    const secondIcon = fixture.dataOffsets[1];
    if (secondIcon === undefined)
      throw new Error("Missing second icon data entry");
    fixture.bytes.writeUInt32LE(0x2000 + virtualSize, secondIcon);
    fixture.bytes.writeUInt32LE(0, secondIcon + 4);
    const path = join(root, `resource${plus ? "64" : "32"}.exe`);
    await writeFile(path, fixture.bytes);
    const result = await cli.run({
      arguments: ["inspect-pe-resources", path, "--json"],
      freshProcess: true,
    });
    expect(result.exitCode).toBe(0);
    const evidence = contract.outputSchema.parse(result.json);
    const report = peResourcesSchema.parse(evidence.normalized_result);
    expect(evidence.subject?.identity).toMatchObject({
      sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
    });
    expect(fileIdentity(evidence.subject).architecture).toBe(
      plus ? "x86_64" : "x86",
    );
    expect(report.coverage).toMatchObject({
      status: "complete",
      resources: 5,
    });
    expect(report.artifact).toEqual({
      path,
      sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
      bytes: fixture.bytes.length,
    });
    expect(report.resources[0]?.payload.sha256).toBe(
      createHash("sha256").update("ICON").digest("hex"),
    );
    expect(report.resources[1]?.payload).toMatchObject({
      location: { offset: 0x400 + virtualSize, bytes: 0 },
      sha256: createHash("sha256").update("").digest("hex"),
    });
    expect(
      report.resources.find(({ name }) => name.kind === "name")?.name,
    ).toMatchObject({ kind: "name", name: "7", utf16le_hex: "3700" });
    expect(report.icon_groups[0]?.images).toMatchObject([
      {
        resource_id: 1,
        candidate_resource_indices: [0, 1],
        same_language_resource_index: 0,
      },
      {
        resource_id: 99,
        candidate_resource_indices: [],
        same_language_resource_index: null,
      },
    ]);
    const response = await call({ path });
    expect(response.isError).not.toBe(true);
    const mcp = contract.outputSchema.parse(response.structuredContent);
    expect(mcp.subject).toEqual(evidence.subject);
    expect(mcp.evidence_id).toBe(evidence.evidence_id);
    expect(mcp.normalized_result).toEqual(evidence.normalized_result);
    const text = response.content.find(({ type }) => type === "text");
    if (text?.type !== "text") throw new Error("Missing MCP text Evidence");
    expect(contract.outputSchema.parse(JSON.parse(text.text)).evidence_id).toBe(
      evidence.evidence_id,
    );
    expect(Buffer.compare(await readFile(path), fixture.bytes)).toBe(0);
  }
};

cliTest(
  "inspects PE32/PE32+ resources through compiled CLI and real stdio MCP without an active target",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-pe-resource-acceptance-");
    const { client } = await connectLocalToolsMcp();
    const inventory = await client.listTools();
    const definition = inventory.tools.find(
      ({ name }) => name === contract.name,
    );
    if (definition === undefined)
      throw new Error("Missing PE resource tool contract");
    expect(inventory.tools).toContainEqual(
      expect.objectContaining({
        name: contract.name,
        annotations: expect.objectContaining({
          readOnlyHint: false,
          openWorldHint: false,
        }),
      }),
    );
    const call: PeResourceCall = (arguments_) =>
      client.callTool(
        { name: definition.name, arguments: arguments_ },
        { toolDefinition: withCanonicalOutputSchema(definition) },
      );
    const sessionDefinition = inventory.tools.find(
      ({ name }) => name === "binary_session",
    );
    if (sessionDefinition === undefined)
      throw new Error("Missing binary_session tool contract");
    const session = await client.callTool(
      { name: sessionDefinition.name, arguments: {} },
      { toolDefinition: withCanonicalOutputSchema(sessionDefinition) },
    );
    expect(session.isError, JSON.stringify(session)).not.toBe(true);
    const status = contractNamed(
      SESSION_TOOL_CONTRACTS,
      "binary_session",
    ).outputSchema.parse(session.structuredContent).result;
    expect(
      status.tool_availability.groups.find((group) =>
        group.names.includes("inspect_pe_resources"),
      ),
    ).toMatchObject({ available: true });
    await expectPeInventoriesAcrossAdapters(cli, call, root);
    await expectPeMetadataRefusalAcrossAdapters(cli, call, root);
    await expectPeInputFailuresAcrossAdapters({
      cli,
      call,
      root,
    });
    const absent = peResourceFixture();
    absent.bytes.fill(0, absent.directoryAt, absent.directoryAt + 8);
    const path = join(root, "absent.exe");
    await writeFile(path, absent.bytes);
    const empty = await call({ path });
    expect(empty.isError).not.toBe(true);
    expect(
      contract.outputSchema.parse(empty.structuredContent).normalized_result,
    ).toMatchObject({
      directory: null,
      directories: [],
      resources: [],
      coverage: { status: "complete", resources: 0 },
    });
    for (const arguments_ of [
      { path, max_file_bytes: 64 },
      { path: "relative.exe" },
      { path, extra: true },
    ]) {
      const rejected = await call(arguments_);
      expect(rejected.isError).toBe(true);
      expect(
        contract.outputSchema.safeParse(rejected.structuredContent).success,
      ).toBe(false);
    }
    await client.ping();
  },
);
