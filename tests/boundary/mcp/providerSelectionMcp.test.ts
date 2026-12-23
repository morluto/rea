import {
  supportedFixtureTarget,
  fixtureAddressNameCapability as capability,
} from "../../fixtures/analysisExecution.js";
import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { jsonObjectSchema } from "../../../src/domain/jsonValue.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../../src/domain/evidenceBundle.js";
import { sha256Hex } from "../../../src/kernel/sha256Hex.js";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createStubHopperProject } from "../../fixtures/hopperProjectFile.js";
import { phaseArrival, phaseGate } from "../../support/lifecycleHarness.js";
import type { BinarySession } from "../../../src/application/binary/BinarySession.js";

import {
  createAnalysisExecution,
  type AnalysisOperation,
  type AnalysisProviderCandidate,
  type AnalysisProviderInspectionOptions,
  type CapabilityDescriptor,
  type ProviderIdentity,
} from "../../../src/ports/AnalysisProvider.js";
import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { analysisErrorRemediationAction } from "../../../src/domain/analysisErrorPresentation.js";
import { AnalysisSnapshotMismatchError } from "../../../src/domain/evidenceErrors.js";
import { err, ok } from "../../../src/domain/result.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../../../src/domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import {
  existingProjectCapabilities,
  windowsP0Capabilities,
} from "../../../src/ghidra/GhidraProviderCapabilities.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { BINARY_SESSION_SUMMARY_OMITTED_FIELDS } from "../../../src/contracts/sessionStatusContract.js";
import {
  toolContract,
  TOOL_CONTRACTS,
} from "../../../src/contracts/toolContracts.js";
import {
  analysisProviderCandidate,
  analysisProviderCandidateSummary,
  expandToolAvailability,
  toolAvailabilityInventory,
  toolAvailabilitySummaryInventory,
} from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { releaseOwnedCleanup } from "../../support/cleanupRelease.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const resources: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(resources.splice(0).map((resource) => resource.close()));
});

it("delivers provider-owned diagnostic keys without narrowing their JSON facts", async () => {
  const diagnostics = jsonObjectSchema.parse(
    JSON.parse(
      '{"__proto__":{"observed":true},"constructor":null,"empty":"","count":0}',
    ),
  );
  const provider = candidate("alpha", []);
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...provider,
        inspectAvailability: () => ({
          status: "available",
          code: null,
          reason: null,
          diagnostics,
        }),
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "provider-diagnostics", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  const response = await mcp.callTool({
    name: "binary_session",
    arguments: { detail: "complete" },
  });
  expect(response.isError).toBeFalsy();
  const payload = toolContract("binary_session").outputSchema.parse(
    response.structuredContent,
  );
  const found = analysisProviderCandidate
    .array()
    .parse(payload.result.analysis_provider_candidates)
    .find((entry) => entry.provider.id === "alpha");
  if (found === undefined) throw new Error("Missing provider candidate");
  expect(found.availability.diagnostics).toEqual(diagnostics);
  expect(Object.hasOwn(found.availability.diagnostics, "__proto__")).toBe(true);
  const text = response.content.find((item) => item.type === "text");
  if (text?.type !== "text")
    throw new Error("Missing serialized session status");
  expect(JSON.parse(text.text)).toEqual(response.structuredContent);
});

const createAliasedTargetMcp = async (beforeLookup?: () => Promise<void>) => {
  const directory = await createTestTempDirectory("rea-session-aliases-");
  const physical = join(directory, "fixture.com");
  const bytes = Buffer.from([0xb8, 0, 0x4c, 0xcd, 0x21]);
  const digest = sha256Hex(bytes);
  await writeFile(physical, bytes);
  const canonical = await realpath(physical);
  const firstAlias = join(directory, "first");
  const secondAlias = join(directory, "second");
  await Promise.all([
    symlink(canonical, firstAlias),
    symlink(canonical, secondAlias),
  ]);
  const starts: string[] = [];
  const provider = candidate("alpha", starts);
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...provider,
        createClient: (...args) => {
          const child = provider.createClient(...args);
          return {
            ...child,
            execute: async (operation, ...parameters) => {
              if (operation === "address_name") await beforeLookup?.();
              return child.execute(operation, ...parameters);
            },
          };
        },
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const client = new Client(
    { name: "target-aliases", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(client, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const tools = new Map(
    (await client.listTools()).tools.map((tool) => [tool.name, tool]),
  );
  const call = (name: string, input: Record<string, unknown> = {}) => {
    const definition = tools.get(name);
    if (definition === undefined) throw new Error(`Missing tool ${name}`);
    return client.callTool(
      { name, arguments: input },
      {
        toolDefinition: withCanonicalOutputSchema(definition),
      },
    );
  };
  const open = (path: string) =>
    call("open_binary", { path, format: "dos-com" });
  const current = async () => structured(await call("binary_session")).result;
  const observation = async (document?: string) =>
    parseEvidence(
      structured(
        await call("address_name", {
          address: "0x100",
          ...(document === undefined ? {} : { document }),
        }),
      ),
    );

  const selected = (path: string) => ({
    path: canonical,
    sha256: digest,
    caller_input_path: path,
  });
  return {
    directory,
    canonical,
    digest,
    firstAlias,
    secondAlias,
    session,
    starts,
    call,
    open,
    current,
    observation,
    selected,
  };
};

it.skipIf(process.platform === "win32")(
  "keeps caller-selected aliases separate from native session and Evidence identity",
  async () => {
    const firstDispatch = phaseGate();
    const {
      directory,
      canonical,
      digest,
      firstAlias,
      secondAlias,
      session,
      starts,
      call,
      open,
      current,
      observation,
      selected,
    } = await createAliasedTargetMcp(() => firstDispatch.hold());
    expect(structured(await open(firstAlias)).result).toMatchObject(
      selected(firstAlias),
    );
    const firstStatus = await current();
    expect(firstStatus).toMatchObject(selected(firstAlias));
    const reopening = phaseArrival();
    const openTarget = session.open.bind(session);
    const openSpy = vi.spyOn(session, "open").mockImplementation((...args) => {
      const opened = openTarget(...args);
      reopening.arrive();
      return opened;
    });
    const inFlight = observation();
    let secondOpen: Promise<CallToolResult> | undefined;
    try {
      await firstDispatch.reached(inFlight, "first-alias analysis dispatch");
      secondOpen = open(secondAlias);
      await reopening.reached(secondOpen, "second-alias open queued");
      expect(await current()).toMatchObject(selected(firstAlias));
    } finally {
      firstDispatch.release();
      await Promise.allSettled([inFlight, secondOpen]);
      openSpy.mockRestore();
    }
    const first = await inFlight;
    expect(first).toMatchObject({
      caller_input_path: firstAlias,
      subject: { local_path: canonical, identity: { sha256: digest } },
    });
    if (secondOpen === undefined) throw new Error("Expected an alias reopen");
    expect(structured(await secondOpen).result).toMatchObject(
      selected(secondAlias),
    );
    const secondStatus = await current();
    expect(secondStatus).toMatchObject(selected(secondAlias));
    const firstRun = z
      .object({ analysis_run: z.object({ run_id: z.string() }) })
      .parse(firstStatus).analysis_run;
    expect(secondStatus).toMatchObject({ analysis_run: firstRun });
    expect(starts).toEqual(["alpha"]);
    const second = await observation();
    expect(second).toMatchObject({
      evidence_id: first.evidence_id,
      caller_input_path: secondAlias,
      subject: first.subject,
    });

    const rejected = await open(join(directory, "missing"));
    expect(parseMcpToolError(rejected).error.details).toMatchObject({
      selection_at_failure: selected(secondAlias),
      target_at_open_completion: selected(secondAlias),
    });
    expect(await current()).toMatchObject(selected(secondAlias));
    const bundle = parseEvidenceBundle(
      structured(await call("get_evidence_bundle", { detail: "complete" }))
        .result,
    );
    expect(bundle.records).toHaveLength(2);
    expect(
      bundle.records.filter(
        ({ predicate_type }) => predicate_type === "rea.provider-selection",
      ),
    ).toMatchObject([
      {
        operation: "open_binary",
        caller_input_path: firstAlias,
        subject: { local_path: canonical, identity: { sha256: digest } },
      },
    ]);
    expect(
      bundle.records.filter(
        ({ predicate_type }) => predicate_type === "rea.analysis",
      ),
    ).toMatchObject([
      { evidence_id: first.evidence_id, caller_input_path: firstAlias },
    ]);

    expect(structured(await open(canonical)).result).not.toHaveProperty(
      "caller_input_path",
    );
    expect(await current()).not.toHaveProperty("caller_input_path");
    expect(await observation()).not.toHaveProperty("caller_input_path");
    expect(starts).toEqual(["alpha"]);
  },
);

it.skipIf(process.platform === "win32")(
  "replays a snapshot against the same file through a different selected alias",
  async () => {
    const {
      directory,
      canonical,
      firstAlias,
      secondAlias,
      call,
      open,
      observation,
      selected,
    } = await createAliasedTargetMcp();
    expect((await open(firstAlias)).isError).not.toBe(true);
    const seeded = await observation(canonical);
    expect(seeded.caller_input_path).toBe(firstAlias);
    const snapshotPath = join(directory, "analysis.json");
    expect(
      structured(await call("close_binary", { snapshot_path: snapshotPath }))
        .result,
    ).toMatchObject({ primitive_entries: 1 });
    expect(
      structured(
        await call("open_binary", {
          path: secondAlias,
          format: "dos-com",
          snapshot_path: snapshotPath,
        }),
      ).result,
    ).toMatchObject(selected(secondAlias));
    const replay = await observation(canonical);
    expect(replay).toMatchObject({
      caller_input_path: secondAlias,
      subject: seeded.subject,
      normalized_result: seeded.normalized_result,
    });
    expect(replay.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Loaded from a local REA analysis snapshot"),
      ]),
    );
  },
);

const expectUnknownProviderKeepsBinding = async (
  mcp: Client,
  session: ReturnType<typeof composeBinarySession>,
  target: string,
  opened: Awaited<ReturnType<Client["callTool"]>>,
): Promise<void> => {
  const unknown = await mcp.callTool({
    name: "open_binary",
    arguments: { path: target, provider_id: "missing" },
  });
  expect(unknown.isError).toBe(true);
  const refusal = structured(unknown);
  expect(refusal).toMatchObject({
    error: {
      details: {
        selection_reason: "unknown_provider",
        target_at_open_completion: structured(opened).result,
        provider_id_at_open_completion: "beta",
      },
    },
  });
  expect(
    structured(
      await mcp.callTool({
        name: "binary_session",
        arguments: {},
      }),
    ).result,
  ).toMatchObject({
    analysis_provider_binding: { provider: { id: "beta" } },
  });
  await checkQueuedSwitchReceipt(mcp, session, target, opened, refusal);
};

const expectRefreshedExplicitBinding = async (mcp: Client): Promise<void> => {
  for (const detail of ["summary", "complete"] as const) {
    const refreshed = structured(
      await mcp.callTool({
        name: "binary_session",
        arguments: { detail, refresh_candidates: true },
      }),
    );
    expect(refreshed.result).toMatchObject({
      analysis_provider_binding: { selection_source: "request" },
      analysis_provider_candidates: [
        {
          provider: { id: "alpha" },
          selected: false,
          selection_source: null,
        },
        {
          provider: { id: "beta" },
          selected: true,
          selection_source: "request",
        },
      ],
    });
  }
};

describe("provider selection over MCP", () => {
  it.each([
    { ghidra: "unavailable", choices: ["hopper", "ida"], selected: "ida" },
    { ghidra: "absent", choices: ["hopper", "ida"], selected: "hopper" },
    {
      ghidra: "available",
      choices: ["ghidra", "hopper", "ida"],
      selected: "ghidra",
    },
  ])(
    "offers every provider with a complete binary overview source when Ghidra is $ghidra",
    async ({ ghidra, choices, selected }) => {
      const target = await createStubHopperProject("rea-overview-provider-");
      const starts: string[] = [];
      const overviewResult = {
        document: "fixture",
        procedure_count: 0,
        string_count: 0,
      };
      const observations: Partial<Record<AnalysisOperation, unknown>> = {
        read_binary_inventory_summary: overviewResult,
        current_document: "fixture",
        list_documents: ["fixture"],
      };
      const overviewCandidate = (
        id: string,
        operations: readonly CapabilityDescriptor["operation"][],
        available = true,
      ): AnalysisProviderCandidate => {
        const provider = candidate(id, starts, available);
        return {
          ...provider,
          capabilities: () =>
            operations.map((operation) => ({
              ...capability(provider.identity()),
              operation,
            })),
          createClient: (binary, profile, context) => {
            const client = provider.createClient(binary, profile, context);
            return {
              ...client,
              execute: (operation) =>
                Promise.resolve(
                  ok(
                    createAnalysisExecution(
                      observations[operation] ?? [],
                      profile?.provider ?? provider.identity(),
                    ),
                  ),
                ),
            };
          },
        };
      };
      const session = composeBinarySession(
        new AnalysisProviderRegistry([
          overviewCandidate("ida", [
            "list_documents",
            "list_procedures",
            "list_strings",
          ]),
          overviewCandidate("partial", ["current_document", "list_procedures"]),
          overviewCandidate("hopper", [
            "current_document",
            "list_procedures",
            "list_strings",
          ]),
          ...(ghidra === "absent"
            ? []
            : [
                overviewCandidate(
                  "ghidra",
                  ["read_binary_inventory_summary"],
                  ghidra === "available",
                ),
              ]),
        ]),
      );
      const { client } = await createApplicationMcpHarness({ session });
      const open = (provider_id: string) =>
        client.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id },
        });
      const overview = () =>
        client.callTool({ name: "binary_overview", arguments: {} });

      expect((await open("auto")).isError).not.toBe(true);
      const pending = await overview();
      expect(pending.isError).toBe(true);
      expect(parseMcpToolError(pending)).toMatchObject({
        error: {
          code: "capability_unavailable",
          details: {
            operation: "binary_overview",
            selection_reason: "ambiguous",
            candidate_ids: choices,
          },
        },
      });
      const status = await sessionStatusOf(client, { detail: "summary" });
      expect(
        expandToolAvailability(status.parsed.tool_availability).find(
          ({ name }) => name === "binary_overview",
        ),
      ).toMatchObject({
        reason: "provider_selection_required",
        remediation: expect.stringContaining(`one of: ${choices.join(", ")}.`),
      });
      expect(starts).toEqual([]);

      expect((await open(selected)).isError).not.toBe(true);
      const observed = await overview();
      expect(observed.isError).not.toBe(true);
      expect(structured(observed)).toMatchObject({
        normalized_result: overviewResult,
      });
      expect(starts).toEqual([selected]);
    },
  );

  it("keeps open_binary and binary_session binding semantics exact", async () => {
    const target = await createStubHopperProject("rea-provider-mcp-");
    const starts: string[] = [];
    const session = composeBinarySession(
      new AnalysisProviderRegistry([
        candidate("beta", starts),
        candidate("alpha", starts, true, true),
      ]),
    );
    const server = createServer(
      { kind: "session", session },
      { logger: silentLogger },
    );
    const mcp = new Client(
      { name: "provider-selection", version: "1.0.0" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    resources.push(mcp, server);
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);

    const before = structured(
      await mcp.callTool({
        name: "binary_session",
        arguments: {},
      }),
    );
    expect(before.result).toMatchObject({
      open: false,
      analysis_run: null,
      analysis_provider_binding: null,
      analysis_provider_candidates: [
        {
          provider: { id: "alpha" },
          target_support: { status: "unknown" },
          selected: false,
        },
        {
          provider: { id: "beta" },
          target_support: { status: "unknown" },
          selected: false,
        },
      ],
    });
    expect(starts).toEqual([]);

    const malformed = await mcp.callTool({
      name: "open_binary",
      arguments: { path: target, provider_id: "Beta" },
    });
    expect(malformed.isError).toBe(true);
    expect(starts).toEqual([]);

    const pending = await mcp.callTool({
      name: "open_binary",
      arguments: { path: target },
    });
    expect(pending.isError).not.toBe(true);
    for (const detail of ["summary", "complete"] as const) {
      const status = await sessionStatusOf(mcp, { detail });
      expect(status.parsed).toMatchObject({
        open: true,
        analysis_provider_selection_state: "selection_required",
        analysis_provider_binding: null,
        analysis_provider_candidates: [
          { provider: { id: "alpha", version: "1" }, eligibility: "eligible" },
          { provider: { id: "beta", version: "1" }, eligibility: "eligible" },
        ],
      });
      expect(
        expandToolAvailability(status.parsed.tool_availability).find(
          ({ name }) => name === "read_bytes",
        ),
      ).toMatchObject({
        reason: "provider_selection_required",
        remediation: expect.stringMatching(/one of: alpha\.$/u),
      });
    }
    const ambiguous = await mcp.callTool({
      name: "read_bytes",
      arguments: { address: "0x1000", length: 4 },
    });
    expect(ambiguous.isError).toBe(true);
    expect(structured(ambiguous)).toMatchObject({
      error: {
        code: "capability_unavailable",
        details: {
          selection_reason: "ambiguous",
          requested_provider_id: "auto",
          candidate_ids: ["alpha"],
        },
      },
    });
    expect(starts).toEqual([]);

    const opened = await mcp.callTool({
      name: "open_binary",
      arguments: { path: target, provider_id: "beta" },
    });
    expect(opened.isError).not.toBe(true);
    expect(starts).toEqual([]);

    const observed = await mcp.callTool({
      name: "address_name",
      arguments: {},
    });
    expect(observed.isError).not.toBe(true);
    expect(structured(observed)).toMatchObject({
      normalized_result: "beta:address_name",
      evidence_id: expect.stringMatching(/^ev_/u),
    });
    expect(starts).toEqual(["beta"]);

    const unsupported = await mcp.callTool({
      name: "read_bytes",
      arguments: { address: "0x1000", length: 4 },
    });
    expect(unsupported.isError).toBe(true);
    expect(structured(unsupported)).toMatchObject({
      error: {
        code: "capability_unavailable",
        message: expect.stringContaining("read_bytes"),
        details: { provider_id: "beta", operation: "read_bytes" },
        remediation: {
          action: expect.stringMatching(
            /open_binary with provider_id "alpha".*retry the next read_bytes call/u,
          ),
        },
      },
    });
    const unsupportedError = parseMcpToolError(unsupported).error;
    expect(unsupportedError.message).not.toContain(
      unsupportedError.remediation.action,
    );
    expect(starts).toEqual(["beta"]);

    const status = structured(
      await mcp.callTool({
        name: "binary_session",
        arguments: {},
      }),
    );
    expect(status.result).toMatchObject({
      open: true,
      analysis_run: {
        run_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        process_lineage: { status: "not_observed" },
      },
      analysis_provider_binding: {
        provider: { id: "beta", version: "1" },
        selection_source: "request",
      },
      analysis_provider_candidates: [
        { provider: { id: "alpha" }, selected: false },
        { provider: { id: "beta", version: "1" }, selected: true },
      ],
    });

    await expectRefreshedExplicitBinding(mcp);
    expect(starts).toEqual(["beta"]);

    await expectUnknownProviderKeepsBinding(mcp, session, target, opened);
  });
});

it("offers admitted providers and retains unconfigured rejections", async () => {
  const target = await createStubHopperProject("rea-provider-mcp-mixed-");
  const starts: string[] = [];
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      candidate("beta", starts),
      candidate("ghidra", starts, false),
      candidate("alpha", starts),
      candidate("kuna", starts, false),
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "provider-selection", version: "1.0.0" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server);
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);

  const pending = await mcp.callTool({
    name: "open_binary",
    arguments: { path: target },
  });
  expect(pending.isError).not.toBe(true);
  const ambiguous = await mcp.callTool({ name: "address_name", arguments: {} });
  expect(ambiguous.isError).toBe(true);
  expect(structured(ambiguous)).toMatchObject({
    error: {
      code: "capability_unavailable",
      details: {
        selection_reason: "ambiguous",
        candidate_ids: ["alpha", "beta"],
        rejections: [
          { provider_id: "ghidra", code: "not_configured" },
          { provider_id: "kuna", code: "not_configured" },
        ],
      },
    },
  });
  expect(starts).toEqual([]);

  const retried = await mcp.callTool({
    name: "open_binary",
    arguments: { path: target, provider_id: "alpha" },
  });
  expect(retried.isError).not.toBe(true);
  expect(
    structured(
      await mcp.callTool({
        name: "binary_session",
        arguments: {},
      }),
    ).result,
  ).toMatchObject({
    analysis_provider_binding: {
      provider: { id: "alpha", version: "1" },
      selection_source: "request",
    },
  });
  expect(starts).toEqual([]);
});

const sessionStatusOf = async (
  mcp: Client,
  arguments_: Record<string, unknown>,
) => {
  const reply = await mcp.callTool({
    name: "binary_session",
    arguments: arguments_,
  });
  expect(reply.isError).not.toBe(true);
  const parsed = toolContract("binary_session").outputSchema.parse(
    reply.structuredContent,
  ).result;
  const text = reply.content?.[0];
  if (text?.type !== "text") throw new Error("binary_session omitted text");
  expect(JSON.parse(text.text)).toEqual(reply.structuredContent);
  return {
    parsed,
    raw: z
      .object({ result: z.record(z.string(), z.unknown()) })
      .parse(reply.structuredContent),
    bytes: Buffer.byteLength(text.text),
  };
};

type SessionStatus = Awaited<ReturnType<typeof sessionStatusOf>>;

const toolStatus = (inventory: Parameters<typeof expandToolAvailability>[0]) =>
  expandToolAvailability(inventory)
    .map(
      ({
        name,
        available,
        reason,
        remediation,
        modes,
        client_requirements,
      }) => ({
        name,
        available,
        reason,
        remediation,
        modes,
        client_requirements,
      }),
    )
    .toSorted((left, right) => left.name.localeCompare(right.name));

const candidateStatus = (candidates: unknown) =>
  analysisProviderCandidateSummary.array().parse(
    z
      .array(z.record(z.string(), z.unknown()))
      .parse(candidates)
      .map(
        ({
          provider,
          selected,
          eligibility,
          selection_source,
          availability,
          target_support,
          rejections,
        }) => {
          const state = (value: unknown) => {
            const { status, code, reason } = z
              .object({
                status: z.string(),
                code: z.unknown(),
                reason: z.unknown(),
              })
              .parse(value);
            return { status, code, reason };
          };
          return {
            provider,
            selected,
            eligibility,
            selection_source,
            availability: state(availability),
            target_support: state(target_support),
            rejections: z
              .array(z.record(z.string(), z.unknown()))
              .parse(rejections)
              .map(({ provider_id, origin, code, reason }) => ({
                provider_id,
                origin,
                code,
                reason,
              })),
          };
        },
      ),
  );

const expectSummaryKeepsDecisionFacts = (
  summary: SessionStatus,
  complete: SessionStatus,
  open: boolean,
) => {
  expect(summary.parsed).toMatchObject({
    open,
    detail: "summary",
    omitted_fields: [...BINARY_SESSION_SUMMARY_OMITTED_FIELDS],
  });
  expect(complete.parsed.detail).toBe("complete");
  expect(Object.hasOwn(complete.parsed, "omitted_fields")).toBe(false);
  expect(summary.bytes).toBeLessThan(complete.bytes);
  expect(JSON.stringify(summary.parsed)).not.toContain('"diagnostics"');

  expect(
    analysisProviderCandidateSummary
      .array()
      .parse(summary.parsed.analysis_provider_candidates),
  ).toEqual(candidateStatus(complete.parsed.analysis_provider_candidates));
  expect(summary.parsed.capabilities).toEqual(complete.parsed.capabilities);
  expect(summary.parsed.analysis_provider_binding).toEqual(
    complete.parsed.analysis_provider_binding,
  );

  const summaryTools = toolAvailabilitySummaryInventory.parse(
    summary.parsed.tool_availability,
  );
  const completeTools = toolAvailabilityInventory.parse(
    complete.parsed.tool_availability,
  );
  expect(summaryTools.groups.length).toBeLessThan(completeTools.groups.length);
  expect(toolStatus(summaryTools)).toEqual(toolStatus(completeTools));
  expect(toolStatus(summaryTools).map(({ name }) => name)).toEqual(
    TOOL_CONTRACTS.map(({ name }) => name).toSorted((left, right) =>
      left.localeCompare(right),
    ),
  );
};

const expectDetailSchemas = (
  closedSummary: SessionStatus,
  closedComplete: SessionStatus,
) => {
  const summary = closedSummary.raw.result;
  const complete = closedComplete.raw.result;
  const validate = new AjvJsonSchemaValidator().getValidator(
    canonicalOutputSchema("binary_session"),
  );
  const canonical = toolContract("binary_session").outputSchema;
  const { omitted_fields: _omitted, ...summaryWithoutOmissions } = summary;
  const cases = {
    summary,
    complete,
    "complete labelled summary": { ...complete, detail: "summary" },
    "summary labelled complete": { ...summary, detail: "complete" },
    "summary without omitted_fields": summaryWithoutOmissions,
    "complete with omitted_fields": {
      ...complete,
      omitted_fields: summary.omitted_fields,
    },
    "summary with complete candidates": {
      ...summary,
      analysis_provider_candidates: complete.analysis_provider_candidates,
    },
    "summary with complete tool groups": {
      ...summary,
      tool_availability: complete.tool_availability,
    },
    "complete with summary candidates": {
      ...complete,
      analysis_provider_candidates: summary.analysis_provider_candidates,
    },
    "complete with summary tool groups": {
      ...complete,
      tool_availability: summary.tool_availability,
    },
  };
  for (const [name, result] of Object.entries(cases)) {
    const valid = name === "summary" || name === "complete";
    expect(canonical.safeParse({ result }).success, name).toBe(valid);
    expect(validate({ result }).valid, name).toBe(valid);
  }
};

describe("binary_session detail over MCP", () => {
  it("defaults to a summary that keeps every decision fact and names what complete detail adds", async () => {
    const target = await createStubHopperProject("rea-session-detail-mcp-");
    const starts: string[] = [];
    const alpha = candidate("alpha", starts);
    const inspectAvailability = vi.fn(alpha.inspectAvailability);
    const session = composeBinarySession(
      new AnalysisProviderRegistry([
        { ...alpha, inspectAvailability },
        candidate("beta", starts, false),
      ]),
    );
    const server = createServer(
      { kind: "session", session },
      { logger: silentLogger },
    );
    const mcp = new Client(
      { name: "session-detail", version: "1.0.0" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    resources.push(mcp, server, { close: () => session.close() });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);

    const probesBeforeInvalidRequest = inspectAvailability.mock.calls.length;
    expect(
      await mcp.callTool({
        name: "binary_session",
        arguments: { detail: "verbose" },
      }),
    ).toMatchObject({ isError: true });
    expect(inspectAvailability).toHaveBeenCalledTimes(
      probesBeforeInvalidRequest,
    );

    for (const open of [false, true]) {
      if (open) {
        const opened = await mcp.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id: "alpha" },
        });
        expect(opened.isError).not.toBe(true);
      }
      const summary = await sessionStatusOf(mcp, {});
      const complete = await sessionStatusOf(mcp, { detail: "complete" });
      expectSummaryKeepsDecisionFacts(summary, complete, open);
      if (open) {
        const explicit = await sessionStatusOf(mcp, { detail: "summary" });
        expect(explicit.parsed).toEqual(summary.parsed);
      } else {
        expect(inspectAvailability.mock.calls.length).toBeGreaterThan(
          probesBeforeInvalidRequest,
        );
        expectDetailSchemas(summary, complete);
      }
      expect(
        analysisProviderCandidate
          .array()
          .parse(complete.parsed.analysis_provider_candidates),
      ).toMatchObject([
        {
          provider: { id: "alpha" },
          selected: open,
          availability: {
            status: "available",
            diagnostics: { executable_path: "/opt/alpha/bin/analyze" },
          },
          capabilities: [{ provider: { id: "alpha" } }],
        },
        {
          provider: { id: "beta" },
          selected: false,
          availability: {
            status: "unavailable",
            code: "not_configured",
            reason: "beta is not configured",
          },
        },
      ]);
    }
    expect(starts).toEqual([]);
  });
});

const expectedOpenSelection = (path: string, sha256: string) => ({
  kind: "binary",
  path,
  sha256,
});

const firstSha = sha256Hex("first fixture");
const secondSha = sha256Hex("second fixture");

const expectQueuedOpenReceipt = async (
  mcp: Client,
  session: BinarySession,
  first: string,
  second: string,
  snapshotPath: string,
) => {
  const call = (name: string, args: Record<string, unknown>) =>
    mcp.callTool({ name, arguments: args });
  const originalOpen = session.open.bind(session);
  const failedSnapshotOpen = phaseGate();
  const intercept = vi
    .spyOn(session, "open")
    .mockImplementation(async (path, options) => {
      const result = await originalOpen(path, options);
      if (path === second && options?.loadSnapshot !== undefined) {
        await failedSnapshotOpen.hold();
      }
      return result;
    });
  const failedSwitch = call("open_binary", {
    path: second,
    provider_id: "beta",
    snapshot_path: snapshotPath,
  });
  try {
    await failedSnapshotOpen.reached(failedSwitch, "failed snapshot open");
    const nextReply = await call("open_binary", {
      path: second,
      provider_id: "beta",
    });
    expect(nextReply.isError).not.toBe(true);
    expect((await call("binary_session", {})).structuredContent).toMatchObject({
      result: { path: second, sha256: secondSha },
    });
    failedSnapshotOpen.release();
    const failedReply = await failedSwitch;
    expect(
      parseMcpToolError(failedReply).error.details?.selection_at_failure,
    ).toEqual(expectedOpenSelection(first, firstSha));
  } finally {
    failedSnapshotOpen.release();
    await failedSwitch.catch(() => undefined);
    intercept.mockRestore();
  }
};

const writeSnapshotMismatchTargets = async () => {
  const testDirectory = await createTestTempDirectory(
    "rea-snapshot-mismatch-mcp-",
  );
  const first = join(testDirectory, "first.hop");
  const second = join(testDirectory, "second.hop");
  const snapshotPath = join(testDirectory, "analysis.json");
  await writeFile(first, "first fixture");
  await writeFile(second, "second fixture");
  return { testDirectory, first, second, snapshotPath };
};

const expectRawEntryPointMismatch = async (
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => ReturnType<Client["callTool"]>,
  testDirectory: string,
) => {
  const raw = join(testDirectory, "raw.bin");
  const rawSnapshot = join(testDirectory, "raw-snapshot.json");
  await writeFile(raw, Buffer.from([0, 1, 2, 3]));
  const rawTarget = {
    path: raw,
    provider_id: "alpha",
    format: "raw-binary",
    architecture: "arm64",
  };
  expect(
    (await call("open_binary", { ...rawTarget, entry_point: "0x1000" }))
      .isError,
  ).not.toBe(true);
  expect(
    (await call("close_binary", { snapshot_path: rawSnapshot })).isError,
  ).not.toBe(true);
  const differentEntry = await call("open_binary", {
    ...rawTarget,
    entry_point: "0x2000",
    snapshot_path: rawSnapshot,
  });
  expect(differentEntry.isError).toBe(true);
  expect(parseMcpToolError(differentEntry).error.details).toMatchObject({
    binding_mismatch: {
      target: {
        snapshot: { identity: { selection: { entry_point: "0x1000" } } },
        selected: { identity: { selection: { entry_point: "0x2000" } } },
      },
    },
  });
};

it("reports confirmed snapshot binding differences and keeps the active session", async () => {
  const { testDirectory, first, second, snapshotPath } =
    await writeSnapshotMismatchTargets();
  let revision = 1;
  const alphaProfile = createAnalysisProfile(
    { id: "alpha", name: "alpha provider", version: "1" },
    { revision: 1 },
  );
  const betaProfile = createAnalysisProfile(
    { id: "beta", name: "beta provider", version: "1" },
    { fixture: "beta" },
  );
  const alpha = candidate("alpha", []);
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...alpha,
        resolveAnalysisProfile: () =>
          Promise.resolve(
            ok({
              profile: createAnalysisProfile(
                { id: "alpha", name: "alpha provider", version: "1" },
                { revision },
              ),
            }),
          ),
      },
      candidate("beta", []),
    ]),
  );
  const server = createServer({ kind: "session", session });
  const mcp = new Client(
    { name: "snapshot-mismatch", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  const call = (name: string, args: Record<string, unknown>) =>
    mcp.callTool({ name, arguments: args });
  expect(
    (await call("open_binary", { path: first, provider_id: "alpha" })).isError,
  ).not.toBe(true);
  expect(
    (await call("close_binary", { snapshot_path: snapshotPath })).isError,
  ).not.toBe(true);
  expect(
    (await call("open_binary", { path: first, provider_id: "alpha" })).isError,
  ).not.toBe(true);
  const mismatch = async (path: string, provider: string) => {
    const result = await call("open_binary", {
      path,
      provider_id: provider,
      snapshot_path: snapshotPath,
    });
    const error = parseMcpToolError(result).error;
    expect(error.code).toBe("evidence_integrity_mismatch");
    expect(error.details).toMatchObject({
      target_at_open_completion: { sha256: firstSha },
      selection_at_failure: expectedOpenSelection(first, firstSha),
    });
    expect(error.remediation.action).toBe(
      analysisErrorRemediationAction(new AnalysisSnapshotMismatchError("")),
    );
    expect((await call("binary_session", {})).structuredContent).toMatchObject({
      result: {
        open: true,
        path: first,
        analysis_provider_binding: {
          analysis_profile: { digest: alphaProfile.digest },
        },
      },
    });
    return error.details?.binding_mismatch;
  };
  expect(await mismatch(second, "alpha")).toEqual({
    target: {
      snapshot: expect.objectContaining({
        identity: expect.objectContaining({
          sha256: firstSha,
        }),
      }),
      selected: expect.objectContaining({
        identity: expect.objectContaining({
          sha256: secondSha,
        }),
      }),
    },
  });
  const otherProvider = await mismatch(first, "beta");
  expect(otherProvider).toMatchObject({
    provider: { snapshot: { id: "alpha" }, selected: { id: "beta" } },
    profile_digest: {
      snapshot: alphaProfile.digest,
      selected: betaProfile.digest,
    },
  });
  expect(otherProvider).not.toHaveProperty("target");
  revision = 2;
  const otherProfile = await mismatch(first, "alpha");
  expect(otherProfile).toMatchObject({
    profile_digest: {
      snapshot: expect.any(String),
      selected: expect.any(String),
    },
  });
  expect(otherProfile).not.toHaveProperty("provider");
  expect(otherProfile).not.toHaveProperty("target");
  const combined = await mismatch(second, "beta");
  expect(combined).toMatchObject({
    target: {
      snapshot: { identity: { sha256: firstSha } },
      selected: { identity: { sha256: secondSha } },
    },
    provider: { snapshot: { id: "alpha" }, selected: { id: "beta" } },
  });
  expect((await call("address_name", { address: "0x10" })).isError).not.toBe(
    true,
  );

  await expectQueuedOpenReceipt(mcp, session, first, second, snapshotPath);

  revision = 1;
  await expectRawEntryPointMismatch(call, testDirectory);
});

it.each([true, false])(
  "offers an entry-comment handoff only when the selected provider admits it (%s)",
  async (entryCommentAvailable) => {
    const target = await createStubHopperProject("rea-comment-recovery-");
    const starts: string[] = [];
    const selected = candidate("beta", starts);
    const identity = selected.identity();
    const annotation = capability(identity);
    const session = composeBinarySession(
      new AnalysisProviderRegistry([
        {
          ...selected,
          capabilities: () => [
            capability(identity),
            entryCommentAvailable
              ? { ...annotation, operation: "annotate_native_function" }
              : {
                  ...annotation,
                  operation: "annotate_native_function",
                  available: false,
                  reason: "Selected analysis is read-only.",
                  availabilityCode: "open_options_invalid",
                },
          ],
        },
      ]),
    );
    const server = createServer(
      { kind: "session", session },
      { logger: silentLogger },
    );
    const mcp = new Client(
      { name: "comment-recovery", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    resources.push(mcp, server, { close: () => session.close() });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    expect(
      (
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id: "beta" },
        })
      ).isError,
    ).not.toBe(true);
    for (const [operation, field, flag] of [
      ["set_comment", "comment", "--comment"],
      ["set_inline_comment", "inline_comment", "--inline-comment"],
    ] as const) {
      const reply = await mcp.callTool({
        name: operation,
        arguments: { address: "0x1000", comment: "note" },
      });
      const error = parseMcpToolError(reply).error;
      expect(error.code).toBe("capability_unavailable");
      expect(error.details).toMatchObject({ provider_id: "beta", operation });
      expect(error.remediation.action).toMatch(
        /binary_session.*complete.*open_binary.*provider_id/u,
      );
      if (entryCommentAvailable) {
        expect(error.remediation.action).toContain("annotate_native_function");
        expect(error.remediation.action).toContain(field);
        expect(error.remediation.action).toContain(flag);
      } else
        expect(error.remediation.action).not.toContain(
          "annotate_native_function",
        );
    }
    expect(starts).toEqual([]);
    const after = structured(
      await mcp.callTool({ name: "binary_session", arguments: {} }),
    );
    expect(after.result).toMatchObject({
      analysis_provider_binding: { provider: { id: "beta" } },
    });
  },
);

it("keeps containing-function recovery for undeclared comment facets", async () => {
  const target = await createStubHopperProject("rea-undeclared-comment-facet-");
  const starts: string[] = [];
  const selected = candidate("beta", starts);
  const identity = selected.identity();
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...selected,
        capabilities: () => [
          capability(identity),
          {
            ...capability(identity),
            operation: "resolve_containing_procedure",
          },
        ],
        createClient: (_target, profile) => ({
          execute: async (operation) =>
            ok(
              createAnalysisExecution(
                operation === "resolve_containing_procedure"
                  ? {
                      query_address: "0x1001",
                      found: true,
                      procedure: {
                        address: "0x1000",
                        name: "entry",
                        classification: null,
                        body: { available: false, reason: "not recorded" },
                      },
                    }
                  : "entry",
                profile?.provider ?? identity,
              ),
            ),
          close: async () => ok(null),
        }),
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "undeclared-comment-facet", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  expect(
    (
      await mcp.callTool({
        name: "open_binary",
        arguments: { path: target, provider_id: "beta" },
      })
    ).isError,
  ).not.toBe(true);
  const reply = await mcp.callTool({
    name: "inspect_address_context",
    arguments: { address: "0x1001", document: "fixture" },
  });
  expect(reply.isError).not.toBe(true);
  expect(structured(reply)).toMatchObject({
    result: {
      comment: {
        state: "unavailable",
        remediation: expect.stringContaining("inspect_analysis_view"),
      },
      inline_comment: {
        state: "unavailable",
        remediation: expect.stringContaining("inspect_analysis_view"),
      },
      bookmarks: {
        state: "unavailable",
        remediation: expect.stringContaining("open_binary"),
      },
    },
  });
});

const candidate = (
  id: string,
  starts: string[],
  available = true,
  readsBytes = false,
): AnalysisProviderCandidate => {
  const identity: ProviderIdentity = {
    id,
    name: `${id} provider`,
    version: null,
  };
  return {
    identity: () => identity,
    capabilities: () => [
      capability(identity),
      ...(readsBytes
        ? [{ ...capability(identity), operation: "read_bytes" as const }]
        : []),
    ],
    inspectAvailability: () =>
      available
        ? {
            status: "available",
            code: null,
            reason: null,
            diagnostics: { executable_path: `/opt/${id}/bin/analyze` },
          }
        : {
            status: "unavailable",
            code: "not_configured",
            reason: `${id} is not configured`,
            remediation: "Repair the fixture provider.",
            diagnostics: {},
          },
    inspectTargetSupport: supportedFixtureTarget,
    resolveAnalysisProfile: () =>
      Promise.resolve(
        ok({
          profile: createAnalysisProfile(
            { id, name: identity.name, version: "1" },
            { fixture: id },
          ),
        }),
      ),
    createClient: (_target, profile) => {
      starts.push(id);
      return {
        execute: (operation) =>
          Promise.resolve(
            ok(
              createAnalysisExecution(
                `${id}:${operation}`,
                profile?.provider ?? identity,
              ),
            ),
          ),
        close: () => Promise.resolve(ok(null)),
      };
    },
  };
};

const structured = (result: CallToolResult): Record<string, unknown> =>
  result.isError === true
    ? parseMcpToolError(result)
    : z.record(z.string(), z.unknown()).parse(result.structuredContent);

it.each(["compact"] as const)(
  "keeps provider-owned release verification bound to the selected session (%s)",
  async (profile) => {
    const target = await createStubHopperProject("rea-provider-verification-");
    const starts: string[] = [];
    const alpha = candidate("alpha", starts);
    const verification = {
      status: "unverified" as const,
      basis: "reported_version" as const,
      reported_version: "1",
      verified_version: "2",
      explanation: "The reported version does not authenticate the executable.",
      remediation:
        "Continue with the selected version or choose another explicitly.",
    };
    const session = composeBinarySession(
      new AnalysisProviderRegistry([
        {
          ...alpha,
          resolveAnalysisProfile: async (...args) => {
            const resolved = await alpha.resolveAnalysisProfile(...args);
            return resolved.ok
              ? ok({ ...resolved.value, releaseVerification: verification })
              : resolved;
          },
        },
        candidate("beta", starts),
      ]),
    );
    const server = createServer(
      { kind: "session", session },
      {
        logger: silentLogger,
        environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: profile },
      },
    );
    const mcp = new Client(
      { name: "provider-verification", version: "1" },
      {
        jsonSchemaValidator: new AjvJsonSchemaValidator(),
      },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    resources.push(mcp, server, { close: () => session.close() });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    const definitions = new Map(
      (await mcp.listTools()).tools.map((tool) => [tool.name, tool]),
    );
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const definition = definitions.get(name);
      if (definition === undefined) throw new Error(`Missing tool ${name}`);
      return mcp.callTool(
        { name, arguments: args },
        { toolDefinition: withCanonicalOutputSchema(definition) },
      );
    };
    expect(structured(await call("binary_session")).result).toMatchObject({
      analysis_provider_binding: null,
    });
    expect(
      (await call("open_binary", { path: target, provider_id: "alpha" }))
        .isError,
    ).toBeFalsy();
    for (const detail of ["summary", "complete"]) {
      expect(
        structured(await call("binary_session", { detail })).result,
      ).toMatchObject({
        analysis_provider_binding: {
          provider: { id: "alpha" },
          release_verification: verification,
        },
      });
    }
    expect(
      (await call("open_binary", { path: target, provider_id: "beta" }))
        .isError,
    ).toBeFalsy();
    const status = toolContract("binary_session").outputSchema.parse(
      (await call("binary_session")).structuredContent,
    );
    expect(status.result.analysis_provider_binding?.provider.id).toBe("beta");
    expect(status.result.analysis_provider_binding).not.toHaveProperty(
      "release_verification",
    );
    expect((await call("close_binary")).isError).toBeFalsy();
  },
);

const checkQueuedSwitchReceipt = async (
  mcp: Client,
  session: ReturnType<typeof composeBinarySession>,
  target: string,
  opened: CallToolResult,
  refusal: Record<string, unknown>,
): Promise<void> => {
  const other = join(dirname(target), "other.hop");
  await writeFile(other, "other fixture");
  const failedOpenReceipt = phaseGate();
  const open = session.open.bind(session);
  const spy = vi
    .spyOn(session, "open")
    .mockImplementation(async (path, options) => {
      const result = await open(path, options);
      if (options?.providerId === "missing") {
        await failedOpenReceipt.hold();
      }
      return result;
    });
  const pending = mcp.callTool({
    name: "open_binary",
    arguments: { path: target, provider_id: "missing" },
  });
  try {
    await failedOpenReceipt.reached(pending, "failed-open receipt");
    const switched = await mcp.callTool({
      name: "open_binary",
      arguments: { path: other, provider_id: "alpha" },
    });
    expect(switched.isError).not.toBe(true);
    expect(session.activeTarget()?.sha256).toBe(sha256Hex("other fixture"));
    failedOpenReceipt.release();
    const queuedRefusal = await pending;
    for (const result of [structured(queuedRefusal), refusal])
      expect(result).toMatchObject({
        error: {
          details: {
            target_at_open_completion: structured(opened).result,
            provider_id_at_open_completion: "beta",
          },
        },
      });
  } finally {
    failedOpenReceipt.release();
    await Promise.allSettled([pending]);
    spy.mockRestore();
  }
};

it("preserves a selected Ghidra project's read-only guidance when an edit is requested", async () => {
  const target = await createStubHopperProject("rea-project-refusal-mcp-");
  const starts: string[] = [];
  const base = candidate("ghidra", starts);
  const projectCapabilities = existingProjectCapabilities("linux");
  const annotation = projectCapabilities.find(
    (entry) => entry.operation === "annotate_native_function",
  );
  if (annotation === undefined || annotation.available)
    throw new Error("Expected read-only annotation capability");
  expect(annotation.userMessage).toBeDefined();
  expect(annotation.remediation).toBeDefined();
  const provider = {
    ...base,
    capabilities: () =>
      projectCapabilities.map((entry) => ({
        ...entry,
        provider: base.identity(),
      })),
  };
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "project-refusal", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  expect(
    (await mcp.callTool({ name: "open_binary", arguments: { path: target } }))
      .isError,
  ).not.toBe(true);

  const refused = await mcp.callTool({
    name: "annotate_native_function",
    arguments: { procedure: "fixture", comment: "must not be applied" },
  });
  expect(refused.isError).toBe(true);
  expect(parseMcpToolError(refused)).toMatchObject({
    error: {
      code: "capability_unavailable",
      message: annotation.userMessage,
      details: { reason: "Existing Ghidra project sessions are read-only." },
      remediation: { action: annotation.remediation },
    },
  });
  const status = await sessionStatusOf(mcp, { detail: "complete" });
  const availability = status.parsed.tool_availability.groups.find((group) =>
    group.names.includes("annotate_native_function"),
  );
  expect(availability).toMatchObject({
    available: false,
    remediation: annotation.remediation,
  });
  expect(starts).toEqual([]);
});

it("points unavailable tools to recorded candidate reasons for an unbound target", async () => {
  const target = await createStubHopperProject("rea-unbound-recovery-");
  const starts: string[] = [];
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...candidate("alpha", starts),
        inspectTargetSupport: () => ({
          status: "unsupported",
          code: "target_format_unsupported",
          reason: "The fixture provider cannot open this format.",
          diagnostics: {},
        }),
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "unbound-recovery", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  expect(
    (await mcp.callTool({ name: "open_binary", arguments: { path: target } }))
      .isError,
  ).not.toBe(true);

  const candidateRecovery = expect.stringMatching(
    /analysis_provider_candidates.*refresh_candidates/,
  );
  for (const detail of ["summary", "complete"] as const) {
    const { parsed } = await sessionStatusOf(mcp, { detail });
    expect(parsed).toMatchObject({
      analysis_provider_binding: null,
      analysis_provider_candidates_observed: "target_selection",
      analysis_provider_candidates: [
        {
          availability: { status: "available" },
          target_support: {
            status: "unsupported",
            code: "target_format_unsupported",
            reason: "The fixture provider cannot open this format.",
          },
        },
      ],
    });
    for (const tool of ["address_name", "get_call_graph"]) {
      expect(
        parsed.tool_availability.groups.find((group) =>
          group.names.includes(tool),
        ),
      ).toMatchObject({
        available: false,
        reason: "provider_missing",
        remediation: candidateRecovery,
      });
    }
    const graph = parsed.tool_availability.groups.find((group) =>
      group.names.includes("get_call_graph"),
    );
    for (const name of ["forward", "backward"]) {
      expect(graph?.modes?.find((mode) => mode.name === name)).toMatchObject({
        available: false,
        remediation: candidateRecovery,
      });
    }
  }
  expect(starts).toEqual([]);
});

it("labels unbound provider observations as selection-time after a repair", async () => {
  const target = await createStubHopperProject("rea-candidate-observation-");
  let available = false;
  const base = candidate("alpha", []);
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...base,
        inspectAvailability: () =>
          candidate("alpha", [], available).inspectAvailability(),
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "candidate-scope", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  expect(
    (await mcp.callTool({ name: "open_binary", arguments: { path: target } }))
      .isError,
  ).toBeFalsy();
  available = true;
  const stale = toolContract("binary_session").outputSchema.parse(
    (await mcp.callTool({ name: "binary_session", arguments: {} }))
      .structuredContent,
  ).result;
  expect(stale.analysis_provider_binding).toBeNull();
  expect(stale.analysis_provider_candidates_observed).toBe("target_selection");
  expect(stale.analysis_provider_candidates[0]?.availability.status).toBe(
    "unavailable",
  );
  const inspected = toolContract("binary_session").outputSchema.parse(
    (
      await mcp.callTool({
        name: "binary_session",
        arguments: { refresh_candidates: true },
      })
    ).structuredContent,
  ).result;
  expect(inspected.analysis_provider_binding).toBeNull();
  expect(inspected.analysis_provider_candidates_observed).toBe(
    "status_request",
  );
  expect(inspected.analysis_provider_candidates[0]?.availability.status).toBe(
    "available",
  );
  const retained = toolContract("binary_session").outputSchema.parse(
    (await mcp.callTool({ name: "binary_session", arguments: {} }))
      .structuredContent,
  ).result;
  expect(retained.analysis_provider_candidates[0]?.availability.status).toBe(
    "unavailable",
  );
  expect(
    (await mcp.callTool({ name: "open_binary", arguments: { path: target } }))
      .isError,
  ).toBeFalsy();
  const reused = toolContract("binary_session").outputSchema.parse(
    (await mcp.callTool({ name: "binary_session", arguments: {} }))
      .structuredContent,
  ).result;
  expect(reused.analysis_provider_binding).toBeNull();
  expect(reused.analysis_provider_candidates[0]?.availability.status).toBe(
    "unavailable",
  );
  expect(
    (
      await mcp.callTool({
        name: "open_binary",
        arguments: { path: target, provider_id: "alpha" },
      })
    ).isError,
  ).toBeFalsy();
  const refreshed = toolContract("binary_session").outputSchema.parse(
    (await mcp.callTool({ name: "binary_session", arguments: {} }))
      .structuredContent,
  ).result;
  expect(refreshed.analysis_provider_candidates_observed).toBe(
    "target_selection",
  );
  expect(refreshed.analysis_provider_binding?.provider.id).toBe("alpha");
});

it("preserves the bound client when a candidate refresh is cancelled during finalization", async () => {
  const target = await createStubHopperProject("rea-candidate-refresh-cancel-");
  const starts: string[] = [];
  const base = candidate("alpha", starts);
  let hold = false;
  let finalized!: () => void;
  const candidateRefresh = phaseGate();
  const done = new Promise<void>((resolve) => {
    finalized = resolve;
  });
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...base,
        inspectAvailability: async ({
          signal,
        }: AnalysisProviderInspectionOptions = {}) => {
          const result = await base.inspectAvailability();
          if (!hold) return result;
          await candidateRefresh.hold();
          finalized();
          if (signal?.aborted)
            throw new AnalysisCancelledError("binary_session", {
              cause: signal.reason,
            });
          return result;
        },
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "candidate-refresh-cancel", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  let refreshing: ReturnType<typeof mcp.callTool> | undefined;
  try {
    expect(
      (
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id: "alpha" },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await mcp.callTool({ name: "address_name", arguments: {} })).isError,
    ).toBeFalsy();
    expect(starts).toEqual(["alpha"]);
    hold = true;
    const controller = new AbortController();
    refreshing = mcp.callTool(
      { name: "binary_session", arguments: { refresh_candidates: true } },
      { signal: controller.signal },
    );
    await candidateRefresh.reached(refreshing, "candidate refresh");
    controller.abort();
    await expect(refreshing).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining("AbortError"),
    });
    candidateRefresh.release();
    await done;
    hold = false;
    expect(
      structured(await mcp.callTool({ name: "binary_session", arguments: {} }))
        .result,
    ).toMatchObject({
      analysis_provider_binding: { provider: { id: "alpha" } },
      analysis_provider_candidates_observed: "target_selection",
    });
    expect(
      (await mcp.callTool({ name: "address_name", arguments: {} })).isError,
    ).toBeFalsy();
    expect(starts).toEqual(["alpha"]);
  } finally {
    hold = false;
    candidateRefresh.release();
    await Promise.allSettled(refreshing === undefined ? [] : [refreshing]);
  }
});

it("orders a provider switch after an in-flight candidate refresh", async () => {
  const target = await createStubHopperProject("rea-candidate-refresh-switch-");
  const starts: string[] = [];
  const alpha = candidate("alpha", starts);
  let hold = false;
  const candidateRefresh = phaseGate();
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...alpha,
        inspectAvailability: async () => {
          if (hold) {
            hold = false;
            await candidateRefresh.hold();
          }
          return alpha.inspectAvailability();
        },
      },
      candidate("beta", starts),
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "refresh-switch-race", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  let refreshing: ReturnType<typeof mcp.callTool> | undefined;
  let switching: ReturnType<typeof mcp.callTool> | undefined;
  try {
    expect(
      (
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id: "alpha" },
        })
      ).isError,
    ).toBeFalsy();
    hold = true;
    refreshing = mcp.callTool({
      name: "binary_session",
      arguments: { refresh_candidates: true },
    });
    await candidateRefresh.reached(refreshing, "candidate refresh");
    let switched = false;
    switching = mcp
      .callTool({
        name: "open_binary",
        arguments: { path: target, provider_id: "beta" },
      })
      .then((result) => {
        switched = true;
        return result;
      });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(switched).toBe(false);
    candidateRefresh.release();
    const result = await refreshing;
    expect(result.isError).toBeFalsy();
    expect(structured(result).result).toMatchObject({
      analysis_provider_binding: { provider: { id: "alpha" } },
    });
    expect((await switching).isError).toBeFalsy();
    expect(
      structured(await mcp.callTool({ name: "binary_session", arguments: {} }))
        .result,
    ).toMatchObject({
      analysis_provider_binding: { provider: { id: "beta" } },
    });
  } finally {
    candidateRefresh.release();
    await Promise.allSettled(
      [refreshing, switching].filter((operation) => operation !== undefined),
    );
  }
});

it("does not cancel an already admitted prompt lookup for a candidate refresh", async () => {
  const target = await createStubHopperProject("rea-refresh-prompt-");
  const base = candidate("alpha", []);
  const promptLookup = phaseGate();
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        ...base,
        createClient: (selected, profile, context) => {
          const client = base.createClient(selected, profile, context);
          return {
            ...client,
            executeIfReady: async (operation, args, options) => {
              await promptLookup.hold();
              if (options?.signal?.aborted)
                throw new Error("Prompt lookup was cancelled");
              return client.execute(operation, args, options);
            },
          };
        },
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "refresh-prompt", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  let lookup: ReturnType<typeof session.executeIfProviderReady> | undefined;
  try {
    expect(
      (
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id: "alpha" },
        })
      ).isError,
    ).toBeFalsy();
    expect(
      (await mcp.callTool({ name: "address_name", arguments: {} })).isError,
    ).toBeFalsy();
    lookup = session.executeIfProviderReady("address_name", {});
    await promptLookup.reached(lookup, "prompt lookup");
    expect(
      (
        await mcp.callTool({
          name: "binary_session",
          arguments: { refresh_candidates: true },
        })
      ).isError,
    ).toBeFalsy();
    promptLookup.release();
    expect((await lookup)?.ok).toBe(true);
  } finally {
    promptLookup.release();
    await Promise.allSettled(lookup === undefined ? [] : [lookup]);
  }
});

it("retains failed candidate-refresh cleanup while preserving the selected binding", async () => {
  const target = await createStubHopperProject(
    "rea-candidate-refresh-cleanup-",
  );
  const starts: string[] = [];
  const beta = candidate("beta", starts);
  let fail = false;
  let release = false;
  const failure = new ProviderCleanupError("beta", ["beta-refresh-owner"], {
    reason: "controlled cleanup failure",
  });
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      candidate("alpha", starts),
      {
        ...beta,
        inspectAvailability: () => {
          if (fail) throw failure;
          return beta.inspectAvailability();
        },
        closeOwnedResources: async () => {
          if (!fail) return ok(null);
          if (!release) return err(failure);
          releaseOwnedCleanup(failure);
          return ok(null);
        },
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "candidate-refresh-cleanup", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  try {
    expect(
      (
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: target, provider_id: "alpha" },
        })
      ).isError,
    ).toBeFalsy();
    fail = true;
    const failed = parseMcpToolError(
      await mcp.callTool({
        name: "binary_session",
        arguments: { refresh_candidates: true },
      }),
    );
    expect(failed.error).toMatchObject({
      code: "cleanup_incomplete",
      details: { resources: ["beta-refresh-owner"] },
    });
    const status = structured(
      await mcp.callTool({ name: "binary_session", arguments: {} }),
    );
    expect(status.result).toMatchObject({
      cleanup_pending: true,
      analysis_provider_binding: { provider: { id: "alpha" } },
    });
    release = true;
    expect(
      (await mcp.callTool({ name: "close_binary", arguments: {} })).isError,
    ).toBeFalsy();
    expect(failure.cleanupIncomplete).toBe(false);
  } finally {
    release = true;
    await session.close();
  }
});

it("retains attributed mixed profile cleanup through registered MCP calls and partial retry", async () => {
  const path = await createStubHopperProject("rea-profile-completion-mcp-");
  const starts: string[] = [];
  const released = new Set<string>();
  const failures = {
    alpha: new AnalysisCancelledError("resolve_analysis_profile", {
      cause: { caller: "controlled producer cancellation" },
      cleanup: { reason: "alpha close failed", resources: ["alpha-file"] },
    }),
    beta: new ProviderCleanupError("beta", ["beta-file"], {
      reason: "beta close failed",
    }),
  };
  const providers = (["alpha", "beta"] as const).map((id) => ({
    ...candidate(id, starts),
    resolveAnalysisProfile: async () => err(failures[id]),
    closeOwnedResources: async () => {
      if (!released.has(id)) return err(failures[id]);
      releaseOwnedCleanup(failures[id]);
      return ok(null);
    },
  }));
  const session = composeBinarySession(new AnalysisProviderRegistry(providers));
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = new Client(
    { name: "profile-completion", version: "1.0.0" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  resources.push(mcp, server, { close: () => session.close() });
  try {
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    const opening = parseMcpToolError(
      await mcp.callTool({
        name: "open_binary",
        arguments: { path, provider_id: "auto" },
      }),
    );
    expect(opening.error).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        target_at_open_completion: null,
        provider_id_at_open_completion: null,
        resources: ["alpha-file", "beta-file"],
        diagnostics: {
          profile_errors: expect.arrayContaining([
            expect.objectContaining({ provider_id: "alpha" }),
            expect.objectContaining({ provider_id: "beta" }),
          ]),
        },
      },
    });
    expect(starts).toEqual([]);
    released.add("alpha");
    const closing = parseMcpToolError(
      await mcp.callTool({ name: "close_binary", arguments: {} }),
    );
    expect(closing.error).toMatchObject({
      code: "cleanup_incomplete",
      details: { resources: ["beta-file"] },
    });
    expect(await session.status()).toMatchObject({ cleanup_pending: true });
    released.add("beta");
    expect(
      (await mcp.callTool({ name: "close_binary", arguments: {} })).isError,
    ).not.toBe(true);
    expect(await session.status()).toMatchObject({ cleanup_pending: false });
    expect(failures.alpha.cleanupIncomplete).toBe(false);
    expect(failures.beta.cleanupIncomplete).toBe(false);
  } finally {
    released.add("alpha");
    released.add("beta");
    await session.close();
  }
});

it.each(["ready", "cancelled", "physical"] as const)(
  "awaits asynchronous candidate finalization through registered MCP status (%s)",
  async (mode) => {
    const starts: string[] = [];
    const base = candidate("alpha", starts);
    const providerReadiness = phaseGate();
    const session = composeBinarySession(
      new AnalysisProviderRegistry([
        {
          ...base,
          inspectAvailability: async ({
            signal,
          }: AnalysisProviderInspectionOptions = {}) => {
            await providerReadiness.hold();
            if (mode === "physical")
              throw new ProviderAdapterError("alpha", "binary_session", {
                diagnostics: {
                  reason: "controlled physical readiness failure",
                },
              });
            if (signal?.aborted)
              throw new AnalysisCancelledError("binary_session", {
                cause: signal.reason,
              });
            return base.inspectAvailability();
          },
        },
      ]),
    );
    const server = createServer(
      { kind: "session", session },
      { logger: silentLogger },
    );
    const mcp = new Client(
      { name: "async-readiness", version: "1.0.0" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    resources.push(mcp, server, { close: () => session.close() });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    let settled = false;
    const observing = mcp
      .callTool({ name: "binary_session", arguments: {} })
      .then((result) => {
        settled = true;
        return result;
      });
    let closing: ReturnType<typeof session.close> | undefined;
    try {
      await providerReadiness.reached(observing, "provider readiness");
      if (mode !== "ready") {
        closing = session.close();
        const during = structured(
          await mcp.callTool({
            name: "binary_session",
            arguments: { detail: "complete" },
          }),
        );
        expect(during.result).toMatchObject({
          cleanup_pending: true,
          analysis_provider_candidates: [
            {
              provider: { id: "alpha" },
              availability: {
                status: "unknown",
                diagnostics: { finalization: "in_progress" },
              },
            },
          ],
        });
        const summary = structured(
          await mcp.callTool({ name: "binary_session", arguments: {} }),
        );
        expect(summary.result).toMatchObject({
          cleanup_pending: true,
          analysis_provider_candidates: [
            {
              provider: { id: "alpha" },
              availability: {
                status: "unknown",
                code: null,
                reason: expect.stringContaining("finalization is in progress"),
              },
            },
          ],
        });
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      providerReadiness.release();
      const result = await observing;
      if (mode === "ready") {
        expect(result.isError).not.toBe(true);
        expect(structured(result).result).toMatchObject({
          analysis_provider_candidates: [
            {
              provider: { id: "alpha" },
              availability: { status: "available" },
            },
          ],
        });
      } else {
        expect(parseMcpToolError(result).error).toMatchObject(
          mode === "cancelled"
            ? { code: "cancelled", details: { operation: "binary_session" } }
            : {
                code: "execution_failure",
                details: {
                  operation: "binary_session",
                  diagnostics: {
                    reason: "controlled physical readiness failure",
                  },
                },
              },
        );
        expect(await closing).toEqual(ok(null));
      }
      expect(starts).toEqual([]);
    } finally {
      providerReadiness.release();
      try {
        await Promise.all([observing, closing]);
      } finally {
        await session.close();
      }
    }
  },
);

it("preserves Windows P0 edit recovery through MCP while keeping reads available", async () => {
  const target = await createStubHopperProject("rea-windows-edit-refusal-");
  const starts: string[] = [];
  const base = candidate("ghidra", starts);
  const capabilities = windowsP0Capabilities({ available: true });
  const annotation = capabilities.find(
    (entry) => entry.operation === "annotate_native_function",
  );
  if (annotation === undefined || annotation.available)
    throw new Error("Expected Windows P0 annotation refusal");
  expect(annotation.remediation).toContain(
    "No configuration flag enables database edits",
  );
  expect(annotation.remediation).toContain("WSL2/Linux");
  const provider = {
    ...base,
    capabilities: () =>
      capabilities.map((entry) => ({ ...entry, provider: base.identity() })),
  };
  const session = composeBinarySession(
    new AnalysisProviderRegistry([provider]),
  );
  const { client } = await createApplicationMcpHarness({ session });
  expect(
    (
      await client.callTool({
        name: "open_binary",
        arguments: { path: target },
      })
    ).isError,
  ).not.toBe(true);
  const refused = await client.callTool({
    name: "annotate_native_function",
    arguments: { procedure: "fixture", comment: "must not be applied" },
  });
  expect(refused.isError).toBe(true);
  expect(parseMcpToolError(refused)).toMatchObject({
    error: {
      code: "capability_unavailable",
      details: {
        reason: "Windows Ghidra P0 does not admit database mutation.",
      },
      remediation: { action: annotation.remediation },
    },
  });
  const status = await sessionStatusOf(client, { detail: "complete" });
  expect(
    status.parsed.tool_availability.groups.find((group) =>
      group.names.includes("annotate_native_function"),
    ),
  ).toMatchObject({
    available: false,
    remediation: annotation.remediation,
  });
  expect(starts).toEqual([]);
  expect(
    (await session.execute("address_name", { address: "0x1000" })).ok,
  ).toBe(true);
  expect(starts).toEqual(["ghidra"]);
});
