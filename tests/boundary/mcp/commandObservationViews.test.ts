import { z } from "zod";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import pino from "pino";
import { expect, it, onTestFinished, vi } from "vitest";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import type { GdbToolOptions } from "../../../src/server/debuggerToolBindings.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { ok } from "../../../src/domain/result.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";
import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { TestReverseEngineeringService } from "../../support/reverseEngineeringService.js";
import { ownedOutput } from "../../support/reverseEngineeringCompositionFixtures.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { callOk } from "../../support/mcp/toolResult.js";

const sessionId = "00000000-0000-4000-8000-000000000001";
const capture = {
  command: "show architecture",
  mi: "7^done",
  records: [
    '~"architecture\\n"',
    '=thread-created,id="1"',
    "unrecognized 🧪 record",
    "7^done",
  ],
  console: '~"architecture\\n"',
  target: "",
  log: "",
  process_exit_observed: false,
  process_exit_code: null,
  process_exit_signal: null,
  output_truncated: true,
  output_invalid_utf8: true as const,
  completion_status: "unknown" as const,
};
const gdbEvidence = (
  parameters = { session_id: sessionId, command: capture.command },
) =>
  createEvidence(
    unknownTarget("not-observed"),
    { id: "gdb", name: "GDB", version: null },
    {
      operation: "gdb_console",
      parameters,
      result: capture,
      rawResult: capture,
      limitations: ["Capture is partial."],
    },
  );

const connect = async (retain = true, profile?: "compact" | "off") => {
  const ledger = new Map<string, Evidence>();
  const record = (evidence: Evidence) => {
    ledger.set(evidence.evidence_id, evidence);
    return ok("added" as const);
  };
  const lookup = (id: string) => ledger.get(id);
  const delivery = createToolResultDelivery(2 * 1024 * 1024);
  const server = new EvidenceMcpServer(
    { name: "command-views", version: "1" },
    {},
    retain ? record : undefined,
    delivery,
    undefined,
    profile,
  );
  const execute = vi.fn(async () =>
    ok({ result: capture, evidence: gdbEvidence() }),
  );
  const manager: GdbToolOptions["manager"] = {
    start: async () =>
      ok({ session_id: sessionId, mi_version: "mi3" as const }),
    execute,
    status: () => undefined,
    close: async () => ok({ target_state: "none_observed" as const }),
    retryCleanupFailures: async () => ok(null),
  };
  const run = vi.fn(async () =>
    ownedOutput("BFD advertised targets\n", "diagnostic\n"),
  );
  const service = new TestReverseEngineeringService({ runOwned: run });
  const logger = pino({ enabled: false });
  registerServiceTools(
    server,
    {
      analysisView: {},
      gdb: { manager, session: undefined },
      reverseEngineering: { service, session: undefined },
    },
    {
      logger,
      evidenceById: retain ? lookup : undefined,
      recordEvidence: retain ? record : undefined,
    },
  );
  const client = new Client(
    { name: "command-view-client", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await service.close();
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return { client, ledger, execute, run };
};

const expectCommandDetail = (schema: Record<string, unknown>) => {
  const description = z
    .object({
      properties: z.object({ detail: z.object({ description: z.string() }) }),
    })
    .parse(schema).properties.detail.description;
  expect(description).toContain("available_counts");
  expect(description).toContain("evidence-json");
  expect(description).toContain("details.reported_limits.agent_budget.next");
  expect(description).not.toContain("returns command output once");
};

it("delivers ordered GDB records once and queries their retained parent after close through advertised SDK schemas", async () => {
  const { client, ledger } = await connect();
  const schemas = await advertisedMcpToolSchemas(client, "gdb_console");
  expectCommandDetail(schemas.inputSchema);
  const viewSchemas = await advertisedMcpToolSchemas(
    client,
    "inspect_analysis_view",
  );
  const input = { session_id: sessionId, command: capture.command };
  const full = await client.callTool(
    { name: "gdb_console", arguments: input },
    { toolDefinition: schemas.toolDefinition },
  );
  const summary = await client.callTool(
    { name: "gdb_console", arguments: { ...input, detail: "summary" } },
    { toolDefinition: schemas.toolDefinition },
  );
  for (const reply of [full, summary]) {
    expect(reply.isError).not.toBe(true);
  }
  expect(parseEvidence(full.structuredContent)).toEqual(gdbEvidence());
  const selected = parseEvidence(summary.structuredContent);
  expect(selected.raw_result).toBeNull();
  expect(selected.subject.identity.kind).toBe("unknown");
  expect(selected.normalized_result).toMatchObject({
    parent_evidence_id: gdbEvidence().evidence_id,
    artifact: null,
    source_provider: gdbEvidence().provider,
    source_parameters: gdbEvidence().parameters,
    summary: {
      records: ['=thread-created,id="1"', "unrecognized 🧪 record", "7^done"],
      mi: capture.mi,
      completion_status: "unknown",
      output_truncated: true,
      output_invalid_utf8: true,
      process_exit_code: null,
      available_counts: {
        records: 4,
        stream_records: 1,
        console_utf16_units: capture.console.length,
        target_utf16_units: 0,
        log_utf16_units: 0,
      },
    },
  });
  expect(selected.normalized_result).not.toHaveProperty("summary.console");
  expect(selected.normalized_result).not.toHaveProperty("summary.target");
  expect(selected.normalized_result).not.toHaveProperty("summary.log");
  await callOk(client, "close_gdb_session", { session_id: sessionId });
  const queried = await client.callTool(
    {
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: gdbEvidence().evidence_id,
        },
        view: { kind: "summary" },
      },
    },
    { toolDefinition: viewSchemas.toolDefinition },
  );
  expect(parseEvidence(queried.structuredContent)).toEqual(selected);
  expect(ledger.get(gdbEvidence().evidence_id)).toEqual(gdbEvidence());
});

it("keeps pathless objdump observations subjectless and preserves the default complete capture", async () => {
  const { client, ledger } = await connect();
  const schemas = await advertisedMcpToolSchemas(
    client,
    "inspect_with_objdump",
  );
  expectCommandDetail(schemas.inputSchema);
  expect(
    schemas.ajv.validate(schemas.inputSchema, {
      operation: "architectures",
      detail: "summary",
    }),
  ).toBe(true);
  const full = await client.callTool(
    { name: "inspect_with_objdump", arguments: { operation: "architectures" } },
    { toolDefinition: schemas.toolDefinition },
  );
  const selected = await client.callTool(
    {
      name: "inspect_with_objdump",
      arguments: { operation: "architectures", detail: "summary" },
    },
    { toolDefinition: schemas.toolDefinition },
  );
  const parent = parseEvidence(full.structuredContent);
  const summary = parseEvidence(selected.structuredContent);
  const { stdout, stderr, ...facts } = z
    .object({ stdout: z.string(), stderr: z.string() })
    .passthrough()
    .parse(parent.normalized_result);
  expect(summary.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    artifact: null,
    source_parameters: { operation: "architectures" },
    summary: {
      ...facts,
      available_counts: {
        stdout_utf16_units: stdout.length,
        stderr_utf16_units: stderr.length,
      },
    },
  });
  expect(summary.normalized_result).not.toHaveProperty("summary.stdout");
  expect(summary.normalized_result).not.toHaveProperty("summary.stderr");
  expect(summary.raw_result).toBeNull();
  expect(summary.subject.identity.kind).toBe("unknown");
  expect(ledger.get(parent.evidence_id)).toEqual(parent);
});

it.each(["off", "compact"] as const)(
  "pages a retained objdump stream from its summary without rerunning it (schemas %s)",
  async (profile) => {
    const { client, run, ledger } = await connect(true, profile);
    const reply = await client.callTool({
      name: "inspect_with_objdump",
      arguments: { operation: "architectures", detail: "summary" },
    });
    const { parent_evidence_id: id } = z
      .object({ parent_evidence_id: z.string() })
      .parse(parseEvidence(reply.structuredContent).normalized_result);
    expect(ledger.get(id)?.operation).toBe("inspect_with_objdump");
    const schemas = await advertisedMcpToolSchemas(
      client,
      "inspect_analysis_view",
    );
    const arguments_ = {
      source: { kind: "retained-evidence", evidence_id: id },
      view: { kind: "objdump-output", stream: "stderr", offset: 0, limit: 4 },
    };
    expect(schemas.ajv.validate(schemas.inputSchema, arguments_)).toBe(true);
    expect(schemas.ajv.validate(schemas.canonicalInputSchema, arguments_)).toBe(
      true,
    );
    expect(
      schemas.ajv.validate(schemas.canonicalInputSchema, {
        ...arguments_,
        view: { kind: "objdump-output" },
      }),
    ).toBe(false);
    const page = await client.callTool({
      name: "inspect_analysis_view",
      arguments: arguments_,
    });
    expect(
      schemas.ajv.validate(schemas.outputSchema, page.structuredContent),
      JSON.stringify(schemas.ajv.errors),
    ).toBe(true);
    expect(parseEvidence(page.structuredContent)).toMatchObject({
      evidence_links: [id],
      normalized_result: {
        parent_operation: "inspect_with_objdump",
        parent_evidence_id: id,
        artifact: null,
        source_parameters: { operation: "architectures" },
        item: { text: "diag", unit: "utf16-code-units" },
        capture: { output_truncated: false, completion_status: "complete" },
        coverage: { total: 11, next_offset: 4, exhausted: false },
      },
    });
    expect(run).toHaveBeenCalledOnce();
  },
);

it("rejects an objdump stream request on a GDB parent", async () => {
  const result = await inspectAnalysisView({
    source: { kind: "inline", evidence: gdbEvidence() },
    view: { kind: "objdump-output", stream: "stdout" },
  });
  expect(result).toMatchObject({
    ok: false,
    error: { issues: [expect.objectContaining({ path: ["view"] })] },
  });
});

it("rejects summary without retention before executing either native command", async () => {
  const { client, execute, run } = await connect(false);
  for (const input of [
    {
      name: "gdb_console",
      arguments: {
        session_id: sessionId,
        command: capture.command,
        detail: "summary",
      },
    },
    {
      name: "inspect_with_objdump",
      arguments: { operation: "architectures", detail: "summary" },
    },
  ])
    expect((await client.callTool(input)).isError).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("rejects malformed historical GDB facts and conflicting source commands", async () => {
  const source = gdbEvidence({
    session_id: sessionId,
    command: "a different command",
  });
  expect(
    (
      await inspectAnalysisView({
        source: { kind: "inline", evidence: source },
        view: { kind: "summary" },
      })
    ).ok,
  ).toBe(false);
  const malformed = createEvidence(
    unknownTarget("not-observed"),
    source.provider,
    {
      operation: "gdb_console",
      parameters: {},
      result: { ...capture, records: [123] },
    },
  );
  expect(
    (
      await inspectAnalysisView({
        source: { kind: "inline", evidence: malformed },
        view: { kind: "summary" },
      })
    ).ok,
  ).toBe(false);
});

it.each([true, false, null])(
  "summarizes opaque objdump capture by its size and keeps unknown/change facts (%s)",
  async (changed) => {
    const report = {
      stdout: "opaque output 🧪\n".repeat(64 * 1024),
      stderr: "diagnostic",
      exit_code: "ETIMEDOUT",
      signal: "SIGTERM",
      output_truncated: true,
      completion_status: "unknown",
      artifact_sha256_after:
        changed === null ? null : (changed ? "b" : "a").repeat(64),
      artifact_changed: changed,
    };
    const parent = createEvidence(
      {
        path: "/artifacts/input",
        sha256: "a".repeat(64),
        format: "elf",
        architecture: "x86_64",
      },
      { id: "gnu.objdump", name: "GNU objdump", version: null },
      {
        operation: "inspect_with_objdump",
        parameters: { path: "/artifacts/input", operation: "symbols" },
        result: report,
        rawResult: report,
      },
    );
    const selected = await inspectAnalysisView({
      source: { kind: "inline", evidence: parent },
      view: { kind: "summary" },
    });
    if (!selected.ok) throw selected.error;
    const { stdout, stderr, ...facts } = report;
    expect(selected.value.normalized_result).toMatchObject({
      summary: {
        ...facts,
        available_counts: {
          stdout_utf16_units: stdout.length,
          stderr_utf16_units: stderr.length,
        },
      },
    });
    expect(JSON.stringify(selected.value).length).toBeLessThan(8 * 1024);
    if (changed !== null) {
      const conflicting = createEvidence(
        {
          path: "/artifacts/input",
          sha256: "a".repeat(64),
          format: "elf",
          architecture: "x86_64",
        },
        parent.provider,
        {
          operation: parent.operation,
          parameters: parent.parameters,
          result: { ...report, artifact_changed: !changed },
        },
      );
      for (const view of [
        { kind: "summary" },
        { kind: "objdump-output", stream: "stdout" },
      ]) {
        const result = await inspectAnalysisView({
          source: { kind: "inline", evidence: conflicting },
          view,
        });
        expect(result).toMatchObject({
          ok: false,
          error: {
            issues: [
              expect.objectContaining({
                path: ["source", "normalized_result", "artifact_changed"],
              }),
            ],
          },
        });
      }
    }
  },
);

it("reassembles exact Unicode text while preserving incomplete producer coverage", async () => {
  const parent = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: null },
    {
      operation: "inspect_with_objdump",
      parameters: { operation: "architectures" },
      result: {
        stdout: "ab🧪z",
        stderr: "",
        exit_code: "ETIMEDOUT",
        signal: "SIGTERM",
        output_truncated: true,
        completion_status: "unknown",
        artifact_sha256_after: null,
        artifact_changed: null,
      },
    },
  );
  const query = async (stream: "stdout" | "stderr", offset: number) => {
    const result = await inspectAnalysisView({
      source: { kind: "inline", evidence: parent },
      view: { kind: "objdump-output", stream, offset, limit: 3 },
    });
    if (!result.ok) throw result.error;
    return result.value.normalized_result;
  };
  const first = await query("stdout", 0);
  expect(first).toMatchObject({
    item: { text: "ab" },
    coverage: { next_offset: 2, total: 5 },
    capture: {
      output_truncated: true,
      completion_status: "unknown",
      exit_code: "ETIMEDOUT",
      signal: "SIGTERM",
      stdout_utf16_units: 5,
      stderr_utf16_units: 0,
    },
  });
  expect(await query("stdout", 2)).toMatchObject({
    item: { text: "🧪z" },
    coverage: { next_offset: null, exhausted: true },
    capture: { output_truncated: true },
  });
  expect(await query("stderr", 0)).toMatchObject({
    item: { text: "" },
    coverage: { total: 0, exhausted: true },
  });
  await expect(query("stdout", 3)).rejects.toMatchObject({
    issues: [
      expect.objectContaining({
        path: ["view", "offset"],
        message: expect.stringContaining("surrogate pair"),
      }),
    ],
  });
});

it.each([
  ["plain", "x".repeat(65_536), true],
  ["escaped", "\u0001".repeat(200_000) + "🧪", false],
] as const)(
  "fits %s objdump text to the encoded page budget and resumes without gaps",
  async (_kind, stdout, fits) => {
    const parent = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: null },
      {
        operation: "inspect_with_objdump",
        parameters: { operation: "architectures" },
        result: {
          stdout,
          stderr: "",
          exit_code: 0,
          signal: null,
          output_truncated: false,
          completion_status: "complete",
          artifact_sha256_after: null,
          artifact_changed: null,
        },
      },
    );
    const read = async (offset: number) => {
      const page = await inspectAnalysisView({
        source: { kind: "inline", evidence: parent },
        view: {
          kind: "objdump-output",
          stream: "stdout",
          offset,
          limit: stdout.length,
        },
      });
      if (!page.ok) throw page.error;
      const value = page.value.normalized_result;
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(
        ANALYSIS_VIEW_PAGE_BYTES,
      );
      return z
        .object({
          item: z.object({ text: z.string() }),
          coverage: z.object({
            next_offset: z.int().nullable(),
            exhausted: z.boolean(),
            total: z.int(),
          }),
        })
        .parse(value);
    };
    const first = await read(0);
    expect(first.coverage).toMatchObject({
      total: stdout.length,
      exhausted: fits,
    });
    if (fits) {
      expect(first.item.text).toBe(stdout);
      return;
    }
    expect(first.coverage.next_offset).toBe(first.item.text.length);
    const rest = await read(first.item.text.length);
    expect(rest.coverage).toMatchObject({ next_offset: null, exhausted: true });
    expect(first.item.text + rest.item.text).toBe(stdout);
  },
);
