import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

import {
  createCacheProvider,
  createTestBinarySession,
} from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { readAnalysisSnapshot } from "../../../src/application/binary/AnalysisSnapshotFiles.js";
import { buildGamecubeDol } from "../../../src/domain/gamecubeDol.fixture.js";
import { residualUnknownSchema } from "../../../src/domain/residualUnknown.js";
import { ok } from "../../../src/domain/result.js";
import { createFixtureProviderIdentity } from "../../fixtures/analysisExecution.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
  safeParseEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { ANALYSIS_SNAPSHOT_TARGET } from "../../../src/domain/analysisSnapshot.fixture.js";

import { EMPTY_PROCESS_CAPTURE_EXAMPLE } from "../../../src/domain/process/processCaptureExample.js";
import { PROCESS_PROVIDER } from "../../../src/domain/process/processEvidenceProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

it("retains and validates prototype-named caller paths during bundle import", async () => {
  const root = await createTestTempDirectory("rea-bundle-caller-paths-");
  const path = join(root, "bundle.json");
  const invalidPath = join(root, "invalid.json");
  const record = createEvidence(
    {
      path: join(root, "game.dol"),
      sha256: "d".repeat(64),
      format: "gamecube-dol",
      architecture: "powerpc",
    },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "inspect_artifact",
      parameters: {},
      result: { observed: true },
    },
  );
  const paths = JSON.parse(
    '{"__proto__":["./a","./a","./b"],"binary_path":"./known"}',
  );
  await writeFile(
    path,
    JSON.stringify(
      createEvidenceBundle([{ ...record, caller_input_paths: paths }]),
    ),
  );
  await writeFile(
    invalidPath,
    JSON.stringify(
      createEvidenceBundle([
        { ...record, caller_input_paths: JSON.parse('{"__proto__":42}') },
      ]),
    ),
  );
  const session = createTestBinarySession(() => {
    throw new Error("bundle import must not run a provider");
  });
  const { client, server } = await connectEvidenceMcp(
    "bundle-caller-paths",
    session,
  );
  try {
    const imported = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path },
    });
    expect(imported.isError).not.toBe(true);
    const before = structured(
      await client.callTool({ name: "get_evidence_bundle", arguments: {} }),
    ).result;
    const records = object(before).records as Array<Record<string, unknown>>;
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records[0]?.caller_input_paths)).toBe(
      JSON.stringify(paths),
    );
    expect(records[0]?.evidence_id).toBe(record.evidence_id);
    const invalid = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path: invalidPath },
    });
    expect(invalid.isError).toBe(true);
    const after = structured(
      await client.callTool({ name: "get_evidence_bundle", arguments: {} }),
    ).result;
    expect(after).toEqual(before);
  } finally {
    await Promise.allSettled([client.close(), server.close(), session.close()]);
  }
});

it("preserves BOM recovery through public bundle import", async () => {
  const root = await createTestTempDirectory("rea-bundle-bom-mcp-");
  const path = join(root, "bundle.json");
  await writeFile(path, `\uFEFF${JSON.stringify(createEvidenceBundle([]))}`);
  const session = createTestBinarySession(() => {
    throw new Error("bundle import must not start a provider");
  });
  const { client, server } = await connectEvidenceMcp("bundle-bom", session);
  try {
    const response = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path },
    });
    expect(parseMcpToolError(response)).toMatchObject({
      error: {
        code: "evidence_integrity_mismatch",
        details: {
          path,
          reason: "invalid-json",
          content_issues: [{ reason: "invalid_format" }],
        },
        remediation: {
          action: expect.stringMatching(
            /byte-order mark.*UTF-8 without a byte-order mark/iu,
          ),
        },
      },
    });
  } finally {
    await Promise.allSettled([client.close(), server.close(), session.close()]);
  }
});

it.each(["compact", "off"])(
  "recovers exact history from an incompatible snapshot in a fresh %s MCP session",
  async (profile) => {
    const root = await createTestTempDirectory("rea-snapshot-history-mcp-");
    const targetPath = join(root, "game.dol");
    const path = join(root, "snapshot.json");
    await writeFile(targetPath, buildGamecubeDol());
    const source = await createApplicationMcpHarness({
      session: createTestBinarySession(createCacheProvider([])),
    });
    structured(
      await source.client.callTool({
        name: "open_binary",
        arguments: { path: targetPath, format: "gamecube-dol" },
      }),
    );
    const observation = await source.client.callTool({
      name: "address_name",
      arguments: { address: "0x80003100", document: "game.dol" },
    });
    expect(observation.isError, JSON.stringify(observation)).not.toBe(true);
    const fields = {
      severity: "medium",
      supporting_evidence_ids: [structured(observation).evidence_id],
      contradicting_evidence_ids: [],
      required_authority: null,
      required_confidence: "observed",
      required_environment: null,
      recommended_probes: [],
      relationships: [],
    };
    const initial = residualUnknownSchema.parse(
      structured(
        await source.client.callTool({
          name: "record_unknown",
          arguments: {
            question: "What called this entry point?",
            domain: "snapshot",
            ...fields,
          },
        }),
      ).result,
    );
    const changed = residualUnknownSchema.parse(
      structured(
        await source.client.callTool({
          name: "update_unknown",
          arguments: {
            unknown_id: initial.unknown_id,
            expected_revision: initial.revision,
            status: "investigating",
            resolution: null,
            ...fields,
          },
        }),
      ).result,
    );
    structured(
      await source.client.callTool({
        name: "close_binary",
        arguments: { snapshot_path: path },
      }),
    );
    const original = await readFile(path);
    const read = await readAnalysisSnapshot(path);
    if (!read.ok) throw read.error;
    const history = read.value.evidence_bundle;
    expect(history.unknowns).toEqual([initial, changed]);
    const [entry] = read.value.entries;
    if (entry === undefined) throw new Error("Expected cached provider work");

    const updatedProvider = createCacheProvider([]);
    const providerIdentity = createFixtureProviderIdentity();
    const updatedProfile = createAnalysisProfile(providerIdentity, {
      fixture: "updated",
    });
    const updated = await createApplicationMcpHarness({
      session: createTestBinarySession(updatedProvider, {
        resolveAnalysisProfile: () =>
          Promise.resolve(ok({ profile: updatedProfile })),
      }),
    });
    const mismatch = await updated.client.callTool({
      name: "open_binary",
      arguments: {
        path: targetPath,
        format: "gamecube-dol",
        snapshot_path: path,
      },
    });
    expect(parseMcpToolError(mismatch)).toMatchObject({
      error: {
        code: "evidence_integrity_mismatch",
        details: {
          binding_mismatch: {
            profile_digest: { selected: updatedProfile.digest },
          },
        },
        remediation: { action: expect.stringContaining("snapshot: true") },
      },
    });
    await unlink(targetPath);

    const receiver = await createApplicationMcpHarness({
      session: createTestBinarySession(() => {
        throw new Error("Historical import must not start a provider");
      }),
      serverOptions: {
        environment: { REA_MCP_OUTPUT_SCHEMA_PROFILE: profile },
      },
    });
    const { client, session } = receiver;
    const corrupt = join(root, "corrupt.json");
    const wrongQueryId = `${entry.query_id.slice(0, -1)}${entry.query_id.endsWith("0") ? "1" : "0"}`;
    const corruptBytes = JSON.stringify({
      ...read.value,
      entries: [{ ...entry, query_id: wrongQueryId }],
    });
    await writeFile(corrupt, corruptBytes);
    const rejected = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path: corrupt, snapshot: true },
    });
    expect(parseMcpToolError(rejected)).toMatchObject({
      error: {
        code: "evidence_integrity_mismatch",
        details: {
          reason: expect.stringContaining("query identifier does not match"),
        },
      },
    });
    expect(session.exportEvidenceBundle()).toEqual(createEvidenceBundle([]));
    expect(await readFile(corrupt, "utf8")).toBe(corruptBytes);

    const imported = await client.callTool({
      name: "import_evidence_bundle",
      arguments: { path, snapshot: true },
    });
    expect(
      toolContract("import_evidence_bundle").outputSchema.parse(
        imported.structuredContent,
      ),
    ).toMatchObject({
      result: {
        imported: history.records.length,
        unknowns_added: 2,
        total: history.records.length,
      },
    });
    expect(
      structured(
        await client.callTool({ name: "binary_session", arguments: {} }),
      ).result,
    ).toMatchObject({ open: false });
    expect(
      structured(
        await client.callTool({ name: "list_unknowns", arguments: {} }),
      ).result,
    ).toMatchObject({ items: [changed] });
    expect(session.exportEvidenceBundle()).toEqual(history);
    const exportedPath = join(root, "history.json");
    structured(
      await client.callTool({
        name: "export_evidence_bundle",
        arguments: { path: exportedPath },
      }),
    );
    expect(
      parseEvidenceBundle(JSON.parse(await readFile(exportedPath, "utf8"))),
    ).toEqual(history);
    expect((await readFile(path)).equals(original)).toBe(true);
  },
);

it("retains complete Evidence across rejected and successful MCP bundle imports", async () => {
  const root = await createTestTempDirectory("rea-evidence-bundle-mcp-");
  const {
    session: sourceSession,
    evidence,
    subject,
  } = createBundleSourceSession(root);
  const targetSession = createTestBinarySession(() => {
    throw new Error("bundle import must not start a provider");
  });
  expect(targetSession.recordEvidence(evidence).ok).toBe(true);
  const source = await connectEvidenceMcp("bundle-source", sourceSession);
  const target = await connectEvidenceMcp("bundle-target", targetSession);
  const bundlePath = join(root, "exported.json");

  try {
    const contents = await exportFixtureBundle(source.client, bundlePath);
    const bundle = parseEvidenceBundle(JSON.parse(contents));
    const evidenceIndex = bundle.records.findIndex(
      ({ evidence_id }) => evidence_id === evidence.evidence_id,
    );
    expect(bundle.records[evidenceIndex]).toEqual(evidence);
    expect(bundle.artifacts).toContainEqual({
      digest: { sha256: subject.sha256 },
      format: "gamecube-dol",
      architecture: "powerpc",
    });
    expect(bundle.unknowns).toHaveLength(1);
    expect(await getBundle(source.client)).toEqual(bundle);
    const initial = createEvidenceBundle([evidence]);
    expect(await getBundle(target.client)).toEqual(initial);

    for (const [label, path] of unsupportedBundleFields(evidenceIndex)) {
      const candidate = structuredClone(bundle);
      setPath(candidate, path, "unsupported-metadata");
      expect(safeParseEvidenceBundle(candidate), label).toMatchObject({
        ok: false,
        error: {
          kind: "invalid-bundle",
          cause: {
            issues: expect.arrayContaining([
              {
                code: "unrecognized_keys",
                path: path.slice(0, -1),
                keys: [path.at(-1)],
                message: expect.any(String),
              },
            ]),
          },
        },
      });
    }

    const malformed = structuredClone(bundle);
    setPath(
      malformed,
      ["records", evidenceIndex, "subject", "identity", "future_field"],
      "unsupported-metadata",
    );
    const malformedPath = join(root, "malformed.json");
    await writeFile(malformedPath, JSON.stringify(malformed));
    const rejected = await target.client.callTool({
      name: "import_evidence_bundle",
      arguments: { path: malformedPath },
    });
    expect(parseMcpToolError(rejected)).toMatchObject({
      error: { code: "evidence_integrity_mismatch" },
    });
    expect(await getBundle(target.client)).toEqual(initial);

    const imported = await target.client.callTool({
      name: "import_evidence_bundle",
      arguments: { path: bundlePath },
    });
    expect(structured(imported).result).toEqual({
      imported: bundle.records.length - 1,
      unknowns_added: 1,
      total: bundle.records.length,
    });
    expect(await getBundle(target.client)).toEqual(bundle);
    const targetExportPath = join(root, "round-trip.json");
    structured(
      await target.client.callTool({
        name: "export_evidence_bundle",
        arguments: { path: targetExportPath },
      }),
    );
    expect(await readFile(targetExportPath, "utf8")).toBe(contents);
  } finally {
    await Promise.allSettled([
      source.client.close(),
      source.server.close(),
      sourceSession.close(),
      target.client.close(),
      target.server.close(),
      targetSession.close(),
    ]);
  }
});

const createBundleSourceSession = (root: string) => {
  const provider = { id: "fixture", name: "Fixture", version: "1" };
  const subject = {
    path: join(root, "game.dol"),
    sha256: "d".repeat(64),
    format: "gamecube-dol",
    architecture: "powerpc",
  } as const;
  const evidence = createEvidence(subject, provider, {
    operation: "observe",
    parameters: { caller: { note: "preserve" } },
    result: { producer: { extension: "preserve" } },
    analysisProfile: createAnalysisProfile(provider, {
      loader: { mode: "full" },
    }),
    environment: {
      id: "fixture-linux",
      platform: "linux",
      architecture: "x86_64",
      isolation: "process",
    },
    locations: [{ kind: "address", address: "0x1000" }],
  });
  const session = createTestBinarySession(() => {
    throw new Error("bundle export must not start a provider");
  });
  expect(session.recordEvidence(evidence).ok).toBe(true);
  for (const extra of [
    createEvidence(ANALYSIS_SNAPSHOT_TARGET, provider, {
      operation: "controlled_replay",
      parameters: {},
      result: { completed: true },
      authority: "controlled-replay",
    }),
    createEvidence(unknownTarget("not-observed"), PROCESS_PROVIDER, {
      predicateType: "rea.process-capture",
      operation: "capture_process_scenario",
      parameters: {},
      result: EMPTY_PROCESS_CAPTURE_EXAMPLE,
      confidence: "observed",
      authority: "controlled-replay",
    }),
  ])
    expect(session.recordEvidence(extra).ok).toBe(true);
  return { session, evidence, subject };
};

const exportFixtureBundle = async (
  client: Client,
  path: string,
): Promise<string> => {
  const unknown = await client.callTool({
    name: "record_unknown",
    arguments: {
      question: "Does this remain unknown?",
      severity: "medium",
      domain: "bundle-format",
      required_authority: null,
      required_confidence: "derived",
      required_environment: null,
      recommended_probes: [{ operation: "observe", rationale: "Inspect it." }],
      relationships: [],
    },
  });
  expect(unknown.isError).not.toBe(true);
  const exported = await client.callTool({
    name: "export_evidence_bundle",
    arguments: { path },
  });
  expect(exported.isError).not.toBe(true);
  return readFile(path, "utf8");
};

const unsupportedBundleFields = (
  evidenceIndex: number,
): readonly [string, readonly (string | number)[]][] => [
  ["bundle envelope", ["schema_version"]],
  ["record provider", ["records", evidenceIndex, "provider", "future_field"]],
  ["provider manifest", ["providers", 0, "future_field"]],
  ["record subject", ["records", evidenceIndex, "subject", "future_field"]],
  [
    "subject identity",
    ["records", evidenceIndex, "subject", "identity", "future_field"],
  ],
  ["artifact manifest", ["artifacts", 0, "future_field"]],
  [
    "record environment",
    ["records", evidenceIndex, "environment", "future_field"],
  ],
  ["environment manifest", ["environments", 0, "future_field"]],
  [
    "source location",
    ["records", evidenceIndex, "locations", 0, "future_field"],
  ],
  ["scenario manifest", ["scenarios", 0, "future_field"]],
  ["capture manifest", ["captures", 0, "future_field"]],
  [
    "analysis profile",
    ["records", evidenceIndex, "analysis_profile", "future_field"],
  ],
  [
    "profile provider",
    ["records", evidenceIndex, "analysis_profile", "provider", "future_field"],
  ],
  ["unknown revision", ["unknowns", 0, "future_field"]],
  ["unknown probe", ["unknowns", 0, "recommended_probes", 0, "future_field"]],
];

const connectEvidenceMcp = async (
  name: string,
  session: ReturnType<typeof createTestBinarySession>,
) => {
  const server = createServer({ kind: "session", session });
  const client = await linkFixtureClient(server, { name, version: "1" });
  return { client, server };
};

const object = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected object in exported Evidence bundle");
  return value as Record<string, unknown>;
};

const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value))
    throw new Error("Expected array in Evidence bundle");
  return value;
};

const setPath = (
  root: unknown,
  path: readonly (string | number)[],
  value: unknown,
): void => {
  const [last, ...parents] = [...path].reverse();
  if (last === undefined) throw new Error("Expected a nonempty bundle path");
  const target = parents
    .reverse()
    .reduce<unknown>(
      (current, segment) =>
        typeof segment === "number"
          ? array(current)[segment]
          : object(current)[segment],
      root,
    );
  object(target)[String(last)] = value;
};

const structured = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  if (result.isError === true) throw parseMcpToolError(result);
  if (
    typeof result.structuredContent !== "object" ||
    result.structuredContent === null
  )
    throw new Error("Missing structured MCP result");
  return result.structuredContent as Record<string, unknown>;
};

const getBundle = async (client: Client) =>
  structured(
    await client.callTool({ name: "get_evidence_bundle", arguments: {} }),
  ).result;
