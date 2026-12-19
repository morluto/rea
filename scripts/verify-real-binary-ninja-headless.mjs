#!/usr/bin/env node
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/client";

import { parseConfig } from "#dist/config/parseConfig.js";
import { MCP_STARTUP_POLICY } from "#dist/config/mcpStartupPolicy.js";
import {
  evidenceSemanticContent,
  parseEvidence,
} from "#dist/domain/evidence.js";
import { functionDossierSchema } from "#dist/domain/native/functionDossier.js";
import { completeEvidenceClient } from "./lib/complete-evidence.mjs";
import { linkedSessionLimitationReader } from "./lib/linked-session-limitations.mjs";
import { requireMcpOutput } from "./lib/mcp-verifier-results.mjs";
import { createOwnedMcpStdioTransport } from "./lib/owned-mcp-stdio.mjs";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import { sha256File } from "./lib/verifier-file-sha256.mjs";
import {
  assertVerifierCleanupComplete,
  completeVerifierRun,
  createVerifierRun,
} from "./lib/verifier-run.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";

const { values } = parseArgs({
  options: {
    target: { type: "string" },
    procedure: { type: "string" },
    callee: { type: "string" },
    "expected-string": { type: "string" },
    "expected-xref": { type: "string" },
  },
});
for (const flag of [
  "target",
  "procedure",
  "callee",
  "expected-string",
  "expected-xref",
])
  assert.ok(values[flag]?.trim(), `Provide --${flag} for a local fixture.`);
assert.match(values["expected-xref"], /^0x[0-9a-f]+$/iu);
const site = `0x${BigInt(values["expected-xref"]).toString(16)}`;
const target = resolve(values.target);
const provider = "binary-ninja-headless";
const procedure = values.procedure;
const callee = values.callee;
const entry = join(import.meta.dirname, "rea.mjs");
const run = createVerifierRun();
const env = {
  ...process.env,
  REA_ANALYSIS_PROVIDER: provider,
  REA_LOG_LEVEL: "silent",
};
const config = parseConfig(env);
if (!config.ok) throw config.error;
const timeout = Math.min(
  2_147_483_647,
  config.value.binaryNinjaStartupTimeoutMs +
    MCP_STARTUP_POLICY.toolOperationHeadroomMs,
);
const sha256 = await sha256File(target);
const size = (await stat(target)).size;
let engine;
let format;
const observe = (value, operation) => {
  const evidence = parseEvidence(value);
  assert.equal(evidence.operation, operation);
  assert.equal(evidence.subject.identity.sha256, sha256);
  assert.equal(evidence.provider.id, provider);
  assert.equal(evidence.analysis_profile.provider.id, provider);
  assert.equal(evidence.authority, "shipped-artifact");
  assert.equal(evidence.confidence, "observed");
  if (operation === "list_documents") {
    assert.equal(evidence.raw_result, null);
    return evidence;
  }
  const observed = evidence.raw_result.engine;
  assert.equal(observed.raw_sha256, sha256);
  assert.equal(observed.raw_length, size);
  assert.equal(
    observed.view_type.toLowerCase(),
    evidence.subject.identity.format,
  );
  for (const flag of [
    "user_plugins_disabled",
    "repository_plugins_disabled",
    "user_settings_disabled",
  ])
    assert.equal(observed[flag], true, flag);
  assert.ok(observed.core_version && observed.python_version);
  engine ??= observed;
  format ??= evidence.subject.identity.format;
  assert.ok(
    isDeepStrictEqual(engine, observed),
    "Engine observations changed between calls",
  );
  return evidence;
};

const verifyQueries = async (read, dossier, raw) => {
  const selected = { procedure };
  assert.deepEqual(await read("list_documents"), [target]);
  const address = dossier.procedure.address;
  const functions = await read("list_procedures");
  assert.ok(
    functions.some(
      (row) => row.address === address && row.value === dossier.procedure.name,
    ),
  );
  const symbols = await read("search_procedures", {
    pattern: dossier.procedure.name,
    case_sensitive: true,
  });
  assert.ok(symbols.some((row) => row.address === address));
  const marker = values["expected-string"];
  const strings = await read("list_strings");
  const found = strings.filter((row) => row.value === marker);
  assert.ok(found.length > 0, "Missing fixture string");
  const matches = await read("search_strings", {
    pattern: marker,
    case_sensitive: true,
  });
  assert.ok(
    found.every((row) =>
      matches.some((m) => m.address === row.address && m.value === row.value),
    ),
  );
  assert.equal(await read("procedure_address", selected), address);
  const targetAddress = await read("procedure_address", {
    procedure: callee,
  });
  assert.notEqual(targetAddress, address);
  assert.ok(dossier.callees.some((row) => row.address === targetAddress));
  assert.ok(
    (await read("procedure_callees", selected)).includes(targetAddress),
  );
  assert.ok(
    (await read("procedure_callers", { procedure: targetAddress })).includes(
      address,
    ),
  );
  assert.ok(
    (await read("xrefs", { address: targetAddress })).includes(site),
    "Missing known call site",
  );
  assert.ok(
    dossier.outgoing_references.some(
      (edge) =>
        edge.source_address === site && edge.target_address === targetAddress,
    ),
  );
  const container = await read("resolve_containing_procedure", {
    address: site,
  });
  assert.equal(container.procedure?.address, address);
  assert.ok(
    raw.outgoing_references.some(
      (edge) =>
        edge.source === site &&
        edge.target === targetAddress &&
        edge.category === "call",
    ),
    "Missing raw call reference",
  );
  assert.equal(
    await read("procedure_pseudo_code", selected),
    dossier.pseudocode,
  );
  assert.equal(
    await read("procedure_assembly", selected),
    dossier.assembly.join("\n"),
  );
  const listing = await read("read_function_instructions", selected);
  assert.ok(
    isDeepStrictEqual(listing.instructions, dossier.assembly),
    "Instruction listing and dossier disagree",
  );
};

const verify = async (commands) => {
  const { stdout } = await commands.exec(
    process.execPath,
    [
      entry,
      "function",
      target,
      procedure,
      "--provider",
      provider,
      "--detail",
      "complete",
      "--json",
    ],
    { env, timeout, maxBuffer: 16 * 1024 * 1024 },
  );
  const direct = observe(JSON.parse(stdout), "analyze_function");
  const dossier = functionDossierSchema.parse(direct.normalized_result);
  const address = dossier.procedure.address;
  assert.ok(dossier.pseudocode.trim().length > 0, "Empty pseudocode");
  assert.ok(dossier.assembly.length > 0, "No instructions");
  const client = completeEvidenceClient(
    new Client({ name: "rea-binary-ninja-verifier", version: "1" }),
  );
  const transport = await createOwnedMcpStdioTransport({
    command: process.execPath,
    arguments: [entry, "mcp"],
    hostEnvironment: env,
    cwd: process.cwd(),
    expectedCommand: null,
    sweepTokenOwnedProcesses: true,
  });
  const reply = (name, args = {}) =>
    client.callTool({ name, arguments: args }, { timeout });
  const call = async (name, args) =>
    requireMcpOutput(await reply(name, args), name);
  const sessionLimitations = linkedSessionLimitationReader(reply);
  const read = async (name, args) =>
    observe(await call(name, args), name).normalized_result;
  let opened = false;
  const close = async () => {
    if (opened) await call("close_binary");
  };
  const mcpIds = await withVerifierCleanup(async () => {
    await client.connect(transport, { timeout });
    const session = await call("open_binary", {
      path: target,
      provider_id: provider,
    });
    opened = true;
    assert.equal(session.result.sha256, sha256);
    assert.equal(session.result.format, format);
    const selected = { procedure, detail: "complete" };
    const mcp = observe(
      await call("analyze_function", selected),
      "analyze_function",
    );
    const warm = observe(
      await call("analyze_function", selected),
      "analyze_function",
    );
    assert.equal(warm.evidence_id, mcp.evidence_id);
    assert.equal(mcp.evidence_links.length, 1);
    const shared = await sessionLimitations(mcp);
    assert.ok(shared.length > 0, "Missing linked headless limitations");
    assert.ok(
      isDeepStrictEqual(evidenceSemanticContent(direct), {
        ...evidenceSemanticContent(mcp),
        limitations: [...shared, ...mcp.limitations.slice(0, -1)],
        evidence_links: [],
      }),
      "CLI and MCP function Evidence disagree after restoring session limitations",
    );
    await verifyQueries(read, dossier, direct.raw_result.bridge);
    return {
      mcp_evidence_id: mcp.evidence_id,
      session_limitations_id: mcp.evidence_links[0],
    };
  }, [close, () => client.close(), () => transport.close()]);
  return {
    sha256,
    format,
    engine,
    procedure: address,
    call_site: site,
    evidence_id: direct.evidence_id,
    ...mcpIds,
  };
};

const commands = await createVerifierCommands();
const report = await withVerifierCleanup(
  () => verify(commands),
  [
    () => commands.close(),
    async () =>
      assert.equal(await sha256File(target), sha256, "Fixture bytes changed"),
    async () =>
      assertVerifierCleanupComplete(
        (await completeVerifierRun(run)).process_lineage,
      ),
  ],
);
console.log(
  JSON.stringify({
    provider,
    host: { platform: process.platform, arch: process.arch },
    ...report,
    cleanup: "verified",
  }),
);
