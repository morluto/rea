import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AnalysisProviderRegistry } from "../../src/application/binary/AnalysisProviderRegistry.js";
import { BinarySession } from "../../src/application/binary/BinarySession.js";
import { SessionProviderRouter } from "../../src/application/binary/SessionProviderRouter.js";
import type {
  ArtifactNode,
  ArtifactOccurrence,
} from "../../src/domain/artifactGraph.js";
import {
  artifactGraphDigest,
  artifactIdForContent,
  artifactManifestId,
  occurrenceIdForLocation,
} from "../../src/domain/artifactIdentity.js";
import { parseArtifactInventoryEvidence } from "../../src/domain/artifactInventoryEvidence.js";
import { compareUnicodeCodePoints } from "../../src/domain/unicodeCodePointOrder.js";
import { createEvidence } from "../../src/domain/evidence.js";
import { createServer } from "../../src/server/createServer.js";
import { createMcpSchemaValidation } from "./mcpSchemaValidation.js";

function inventory(count: number) {
  const sha256 = "0".repeat(64);
  const root = artifactIdForContent(sha256);
  const rootOccurrence = occurrenceIdForLocation({
    rootArtifactId: root,
    logicalPath: ".",
    entryKind: "file",
  });
  const nodes: ArtifactNode[] = [
    {
      artifact_id: root,
      format: "zip",
      sha256,
      size: 16_000_000,
      media_type: null,
      architecture: null,
      content_state: "materialized",
      limitations: [],
    },
  ];
  const base: Omit<ArtifactOccurrence, "occurrence_id" | "logical_path"> = {
    artifact_id: null,
    parent_occurrence_id: rootOccurrence,
    relationship_coverage: "unknown",
    entry_kind: "file",
    artifact_kind: "resource",
    artifact_format: "file",
    declared_size: 0,
    compressed_size: 0,
    executable: false,
    encrypted: false,
    hash_status: "not-hashed",
    source_location: null,
    limitations: [],
  };
  const occurrences: ArtifactOccurrence[] = [
    {
      ...base,
      occurrence_id: rootOccurrence,
      artifact_id: root,
      parent_occurrence_id: null,
      logical_path: ".",
      artifact_kind: "container",
      artifact_format: "zip",
      declared_size: 16_000_000,
      compressed_size: null,
      hash_status: "verified",
    },
    ...Array.from({ length: count }, (_, index): ArtifactOccurrence => {
      const logicalPath = `entry${String(index).padStart(6, "0")}`;
      return {
        ...base,
        logical_path: logicalPath,
        occurrence_id: occurrenceIdForLocation({
          rootArtifactId: root,
          logicalPath,
          entryKind: "file",
        }),
      };
    }),
  ];
  const graphSha256 = artifactGraphDigest({
    nodes,
    occurrences,
    edges: [],
    contradictions: [],
  });
  const evidence = createEvidence(
    { path: "synthetic-inventory.zip", sha256, format: "zip" },
    { id: "rea-artifact", name: "REA artifact graph", version: "1" },
    {
      operation: "inventory_artifact",
      parameters: {},
      confidence: "observed",
      authority: "shipped-artifact",
      result: {
        manifest: {
          manifest_id: artifactManifestId(root, graphSha256),
          root_artifact_id: root,
          root_sha256: sha256,
          root_format: "zip",
          graph_sha256: graphSha256,
          node_count: nodes.length,
          occurrence_count: occurrences.length,
          edge_count: 0,
        },
        nodes,
        occurrences,
        edges: [],
        provenance: [],
        integrity_contradictions: [],
        coverage: { scope: "container-entries", status: "unknown" },
        limitations: [
          "Synthetic inventory; no actual ZIP contents are claimed.",
        ],
      },
    },
  );
  assert.equal(
    parseArtifactInventoryEvidence(evidence).inventory.occurrences.length,
    count + 1,
  );
  return { evidence, occurrences };
}

async function checkCompletion(
  count: number,
  cancellationMode?: "cold" | "cached",
) {
  const started = performance.now();
  const cpu = process.cpuUsage();
  const { evidence, occurrences } = inventory(count);
  const session = new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
  );
  const retained = session.recordEvidence(evidence);
  if (!retained.ok) throw retained.error;
  const server = createServer(
    { kind: "session", session },
    { environment: {} },
  );
  if (cancellationMode !== undefined) server.enableRequestTracking();
  const client = new Client(
    {
      name: "occurrence-completion-control",
      version: "1",
    },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const complete = async (value: string, signal?: AbortSignal) =>
      (
        await client.complete(
          {
            ref: { type: "ref/prompt", name: "compare_application_versions" },
            argument: { name: "focus_occurrence_id", value },
          },
          signal === undefined ? {} : { signal },
        )
      ).completion;
    const expected = occurrences
      .map(({ occurrence_id }) => occurrence_id)
      .sort(compareUnicodeCodePoints);
    let cancelledAfter = 0;
    if (cancellationMode === "cold") {
      const controller = new AbortController();
      const observedIds = new Set(expected);
      const set = Map.prototype.set;
      Map.prototype.set = function (this: Map<unknown, unknown>, key, value) {
        if (
          typeof key === "string" &&
          observedIds.has(key) &&
          typeof value === "object" &&
          value !== null &&
          "occurrence_id" in value &&
          value.occurrence_id === key
        ) {
          cancelledAfter += 1;
          if (cancelledAfter === 1)
            setImmediate(() =>
              controller.abort(new Error("cancelled inventory assembly")),
            );
        }
        return set.call(this, key, value);
      };
      try {
        const outcome = await complete("OCC_", controller.signal).then(
          () => "completed",
          (cause: unknown) => cause,
        );
        await client.ping();
        assert.equal(await server.drainRequests(), true);
        assert.ok(
          cancelledAfter > 0 && cancelledAfter < expected.length,
          `cancelled assembly visited ${cancelledAfter} of ${expected.length} occurrences`,
        );
        assert.ok(outcome instanceof Error);
        assert.match(outcome.message, /cancelled inventory assembly/u);
      } finally {
        Map.prototype.set = set;
      }
    }
    const result = await complete("OCC_");
    assert.deepEqual(result, {
      values: expected.slice(0, 100),
      total: expected.length,
      hasMore: expected.length > 100,
    });
    if (cancellationMode === "cached") {
      const controller = new AbortController();
      const observedIds = new Set(expected);
      const startsWith = String.prototype.startsWith;
      String.prototype.startsWith = function (this: string, search, position) {
        if (
          typeof this === "string" &&
          search === "occ_" &&
          observedIds.has(this)
        ) {
          cancelledAfter += 1;
          if (cancelledAfter === 1)
            setImmediate(() =>
              controller.abort(new Error("cancelled inventory completion")),
            );
        }
        return startsWith.call(this, search, position);
      };
      try {
        const outcome = await complete("OCC_", controller.signal).then(
          () => "completed",
          (cause: unknown) => cause,
        );
        await client.ping();
        assert.equal(await server.drainRequests(), true);
        assert.ok(
          cancelledAfter > 0 && cancelledAfter < expected.length,
          `cancelled scan visited ${cancelledAfter} of ${expected.length} candidates`,
        );
        assert.ok(outcome instanceof Error);
        assert.match(outcome.message, /cancelled inventory completion/u);
      } finally {
        String.prototype.startsWith = startsWith;
      }
      assert.deepEqual(await complete("OCC_"), result);
    }
    const last = expected.at(-1)!;
    assert.deepEqual(await complete(last), {
      values: [last],
      total: 1,
      hasMore: false,
    });
    assert.deepEqual(await complete("missing"), {
      values: [],
      total: 0,
      hasMore: false,
    });
    return {
      values: result.values.length,
      total: result.total,
      hasMore: result.hasMore,
      phase: cancellationMode,
      cancelled_after: cancelledAfter,
      elapsed_ms: performance.now() - started,
      cpu: process.cpuUsage(cpu),
      process_peak_kib: process.resourceUsage().maxRSS,
    };
  } finally {
    await client.close();
    await server.close();
    await session.close();
  }
}

const control = await checkCompletion(Number(process.argv[2]));
const cancelCount = process.argv[3];
const cancellation =
  cancelCount === undefined
    ? undefined
    : {
        cold: await checkCompletion(Number(cancelCount), "cold"),
        cached: await checkCompletion(Number(cancelCount), "cached"),
      };
console.log(JSON.stringify({ control, cancellation }));
