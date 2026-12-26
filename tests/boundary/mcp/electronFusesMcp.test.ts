import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import type { Client } from "@modelcontextprotocol/client";
import { Ajv2020 } from "ajv/dist/2020.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createServer } from "../../../src/server/createServer.js";
import { ELECTRON_FUSE_STATE_BYTES } from "../../../src/domain/electron/electronFuses.js";
import {
  elfFuseImage,
  elfHeaderFuseImage,
  peHeaderFuseImage,
  OBSIDIAN_FUSE_BYTES,
  truncatedFuseImage,
  twoSentinelElf,
} from "../../fixtures/electron/fuseImage.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const fuseMcpTest = mcpTest.extend<{
  fuse: { client: Client; session: ReturnType<typeof createTestBinarySession> };
}>({
  fuse: async ({ mcp }, use) => {
    const session = createTestBinarySession(() => {
      throw new Error(
        "Electron fuse inspection must not start a deep provider",
      );
    });
    try {
      const client = await mcp.connect(
        createServer({ kind: "session", session }),
      );
      await use({ client, session });
    } finally {
      await session.close();
    }
  },
});

// distinct-adapter: MCP checks advertised schemas, session Evidence retention, and relative-path refusal.
fuseMcpTest(
  "advertises fuse inspection and preserves unknown fuse bytes through MCP",
  async ({ fuse: { client, session } }) => {
    const status = await client.callTool({
      name: "binary_session",
      arguments: {},
    });
    const availability = expandToolAvailability(
      toolContract("binary_session").outputSchema.parse(
        status.structuredContent,
      ).result.tool_availability,
    );
    expect(availability).toContainEqual(
      expect.objectContaining({
        name: "inspect_electron_fuses",
        available: true,
        reason: "available",
      }),
    );
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_electron_fuses",
    );
    if (advertised === undefined)
      throw new Error("Electron fuse inspection must publish both schemas");
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const inputSchema: Record<string, unknown> = advertised.inputSchema;
    const outputSchema: Record<string, unknown> = canonicalOutputSchema(
      advertised.name,
    );
    expect(ajv.validateSchema(inputSchema)).toBe(true);
    expect(ajv.validateSchema(outputSchema)).toBe(true);
    expect(advertised.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const root = await createTestTempDirectory("rea-electron-fuses-mcp-");
    const elf = elfFuseImage([ELECTRON_FUSE_STATE_BYTES.removed, 0x99]);
    const path = join(root, "application");
    await writeFile(path, elf.bytes);
    const response = await client.callTool(
      { name: "inspect_electron_fuses", arguments: { path } },
      { toolDefinition: withCanonicalOutputSchema(advertised) },
    );
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const parsed = toolContract("inspect_electron_fuses").outputSchema.parse(
      response.structuredContent,
    );
    const evidence = parseEvidence(parsed);
    expect(evidence.confidence).toBe("observed");
    expect(parsed.normalized_result.artifact.format).toBe("elf");
    expect(
      parsed.normalized_result.slices[0]?.sentinels[0]?.fuses,
    ).toMatchObject([
      { index: 0, name: "RunAsNode", state: "removed", raw_byte: 0x72 },
      {
        index: 1,
        name: "EnableCookieEncryption",
        state: "unknown",
        raw_byte: 0x99,
      },
    ]);
    expect(parsed.normalized_result.runtime_implications).toEqual([
      expect.objectContaining({
        subject: "electron_run_as_node",
        relationship: "derivation",
        outcome: "not_honored",
        fuse_index: 0,
      }),
    ]);
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);

    const duplicated = twoSentinelElf();
    const duplicatePath = join(root, "duplicated");
    await writeFile(duplicatePath, duplicated.bytes);
    const duplicates = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: duplicatePath },
    });
    expect(duplicates.isError).not.toBe(true);
    const duplicateEvidence = toolContract(
      "inspect_electron_fuses",
    ).outputSchema.parse(duplicates.structuredContent);
    expect(
      duplicateEvidence.normalized_result.slices[0]?.sentinels.map(
        (item) => item.sentinel_offset,
      ),
    ).toEqual([...duplicated.offsets]);

    const truncatedPath = join(root, "truncated");
    await writeFile(truncatedPath, truncatedFuseImage());
    const truncated = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: truncatedPath },
    });
    expect(truncated.isError).not.toBe(true);
    const truncatedEvidence = toolContract(
      "inspect_electron_fuses",
    ).outputSchema.parse(truncated.structuredContent);
    expect(
      truncatedEvidence.normalized_result.slices[0]?.sentinels[0],
    ).toMatchObject({
      complete: false,
      declared_length: 4,
      wire_version: 1,
    });

    const relative = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: "relative.bin" },
    });
    expect(relative.isError).toBe(true);
    expect(parseMcpToolError(relative)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          operation: "inspect_electron_fuses",
          issues: [expect.objectContaining({ path: ["path"] })],
        },
      },
    });
  },
);

fuseMcpTest.for([
  { format: "elf", machine: 3, architecture: "x86" },
  { format: "pe", machine: 0x01f0, architecture: null },
] as const)(
  "preserves $format machine $machine architecture in MCP Evidence",
  async ({ format, machine, architecture }, { fuse: { client } }) => {
    const root = await createTestTempDirectory("rea-fuse-mcp-architecture-");
    const path = join(root, "selected");
    const image =
      format === "elf"
        ? elfHeaderFuseImage(machine, OBSIDIAN_FUSE_BYTES, {
            bits: architecture === "x86" ? 32 : 64,
            byteOrder: "little",
          })
        : peHeaderFuseImage(machine, OBSIDIAN_FUSE_BYTES);
    await writeFile(path, image.bytes);
    const response = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = toolContract("inspect_electron_fuses").outputSchema.parse(
      response.structuredContent,
    );
    expect(fileIdentity(evidence.subject).architecture).toBe(architecture);
    expect(evidence.normalized_result.slices).toMatchObject([
      {
        architecture,
        sentinel_count: 1,
        sentinels: [{ sentinel_offset: image.sentinelOffset, complete: true }],
      },
    ]);
    expect(
      evidence.normalized_result.slices[0]?.sentinels[0]?.fuses.map(
        (fuse) => fuse.raw_byte,
      ),
    ).toEqual(OBSIDIAN_FUSE_BYTES);
  },
);

fuseMcpTest(
  "enforces per-call file and sentinel budgets and omits defaults in MCP Evidence",
  async ({ fuse: { client } }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_electron_fuses",
    );
    if (advertised === undefined)
      throw new Error("Electron fuse inspection must be advertised");
    const properties = (
      advertised.inputSchema as {
        readonly properties?: Readonly<Record<string, unknown>>;
      }
    ).properties;
    expect(properties?.max_file_bytes).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 4 * 1024 * 1024 * 1024,
    });
    expect(properties?.max_sentinels_per_slice).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 4096,
    });
    expect(properties?.max_fuses).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 262_144,
    });

    const root = await createTestTempDirectory("rea-fuse-mcp-budget-");
    const image = elfFuseImage([ELECTRON_FUSE_STATE_BYTES.enabled]);
    const path = join(root, "single");
    await writeFile(path, image.bytes);

    const defaulted = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path },
    });
    expect(defaulted.isError, JSON.stringify(defaulted.content)).not.toBe(true);
    const defaultEvidence = toolContract(
      "inspect_electron_fuses",
    ).outputSchema.parse(defaulted.structuredContent);
    expect(defaultEvidence.parameters).toEqual({ path });

    const refusedFile = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path, max_file_bytes: image.bytes.length - 1 },
    });
    expect(refusedFile.isError).toBe(true);
    expect(parseMcpToolError(refusedFile)).toMatchObject({
      error: {
        code: "resource_constraint",
        retryable: false,
        details: {
          reported_limits: { maximum_input_bytes: image.bytes.length - 1 },
          limit: {
            control_kind: "parameter",
            parameter: "max_file_bytes",
            effective_value: image.bytes.length - 1,
            unit: "bytes",
            minimum: 1,
            maximum: 4 * 1024 * 1024 * 1024,
            default_value: 1024 * 1024 * 1024,
            applies_at: "next_call",
            required_value: image.bytes.length,
          },
        },
      },
    });

    const raisedFile = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path, max_file_bytes: image.bytes.length },
    });
    expect(raisedFile.isError, JSON.stringify(raisedFile.content)).not.toBe(
      true,
    );
    const raisedFileEvidence = toolContract(
      "inspect_electron_fuses",
    ).outputSchema.parse(raisedFile.structuredContent);
    expect(raisedFileEvidence.parameters).toEqual({
      path,
      max_file_bytes: image.bytes.length,
    });
    expect(raisedFileEvidence.limitations.join(" ")).toContain(
      `at most ${image.bytes.length} bytes`,
    );

    const two = twoSentinelElf();
    const twoPath = join(root, "two");
    await writeFile(twoPath, two.bytes);

    const refusedSentinels = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: twoPath, max_sentinels_per_slice: 1 },
    });
    expect(refusedSentinels.isError).toBe(true);
    const sentinelError = parseMcpToolError(refusedSentinels);
    expect(sentinelError).toMatchObject({
      error: {
        code: "resource_constraint",
        retryable: false,
        details: {
          reported_limits: { maximum_sentinels_per_slice: 1 },
          limit: {
            control_kind: "parameter",
            parameter: "max_sentinels_per_slice",
            effective_value: 1,
            unit: "count",
            minimum: 1,
            maximum: 4096,
            default_value: 32,
            applies_at: "next_call",
          },
        },
      },
    });
    const sentinelLimit = (
      sentinelError as {
        readonly error?: {
          readonly details?: { readonly limit?: Record<string, unknown> };
        };
      }
    ).error?.details?.limit;
    expect(sentinelLimit).toBeDefined();
    expect("required_value" in (sentinelLimit ?? {})).toBe(false);

    const raisedSentinels = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: twoPath, max_sentinels_per_slice: 2 },
    });
    expect(
      raisedSentinels.isError,
      JSON.stringify(raisedSentinels.content),
    ).not.toBe(true);
    const raisedSentinelEvidence = toolContract(
      "inspect_electron_fuses",
    ).outputSchema.parse(raisedSentinels.structuredContent);
    expect(raisedSentinelEvidence.parameters).toEqual({
      path: twoPath,
      max_sentinels_per_slice: 2,
    });
    expect(
      raisedSentinelEvidence.normalized_result.slices[0]?.sentinel_count,
    ).toBe(2);
    expect(raisedSentinelEvidence.limitations.join(" ")).toContain(
      "at most 2 sentinels",
    );

    const refusedFuses = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: twoPath, max_fuses: 1 },
    });
    expect(refusedFuses.isError).toBe(true);
    const fuseError = parseMcpToolError(refusedFuses);
    expect(fuseError).toMatchObject({
      error: {
        code: "resource_constraint",
        retryable: false,
        details: {
          reported_limits: { maximum_fuses: 1 },
          limit: {
            control_kind: "parameter",
            parameter: "max_fuses",
            effective_value: 1,
            unit: "count",
            minimum: 1,
            maximum: 262_144,
            default_value: 65_536,
            applies_at: "next_call",
          },
        },
      },
    });
    const fuseLimit = (
      fuseError as {
        readonly error?: {
          readonly details?: { readonly limit?: Record<string, unknown> };
        };
      }
    ).error?.details?.limit;
    expect(fuseLimit).toBeDefined();
    expect("required_value" in (fuseLimit ?? {})).toBe(false);

    const raisedFuses = await client.callTool({
      name: "inspect_electron_fuses",
      arguments: { path: twoPath, max_fuses: 16 },
    });
    expect(raisedFuses.isError, JSON.stringify(raisedFuses.content)).not.toBe(
      true,
    );
    const raisedFuseEvidence = toolContract(
      "inspect_electron_fuses",
    ).outputSchema.parse(raisedFuses.structuredContent);
    expect(raisedFuseEvidence.parameters).toEqual({
      path: twoPath,
      max_fuses: 16,
    });
    expect(raisedFuseEvidence.limitations.join(" ")).toContain(
      "at most 16 decoded fuses",
    );
  },
);
