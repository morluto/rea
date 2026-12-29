import { createHash } from "node:crypto";
import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { nugetNupkgSchema } from "../../../src/domain/nuget/nupkg.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { NUGET_NUPKG_TOOL_CONTRACTS } from "../../../src/contracts/nuget/nupkgToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createServer } from "../../../src/server/createServer.js";
import * as xmlDocument from "../../../src/domain/xmlDocument.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import {
  parseCancelledMcpDelivery,
  parseMcpToolError,
} from "../../fixtures/mcpToolError.js";
import { nugetNupkgFixture } from "../../../src/nuget/NugetNupkg.fixture.js";
import { ZIP_ZSTANDARD_WINDOW_CEILING } from "../../../src/resources/ZipArtifactReader.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { zstandardZipRefusalFixture } from "../../fixtures/zipZstandard.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

// distinct-adapter: Packaged acceptance checks identity parity. This suite covers advertised hints, refusals, and retained delivery.
const nupkgContract = contractNamed(
  NUGET_NUPKG_TOOL_CONTRACTS,
  "inspect_nuget_nupkg",
);
const completeNupkgEvidenceSchema = nupkgContract.outputSchema.safeExtend({
  normalized_result: nugetNupkgSchema,
});

const connect = async (mcp: TestMcp) => {
  const session = createTestBinarySession(() => {
    throw new Error("NuGet inspection must not start a deep provider");
  });
  const client = await mcp.connect(createServer({ kind: "session", session }));
  return { client, session };
};

mcpTest(
  "advises a fixed allowance, not more memory, for a Zstandard window refusal",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      await expectInspectionHints(client, "inspect_nuget_nupkg");
      const root = await createTestTempDirectory("rea-nupkg-mcp-");
      const path = join(root, "Demo.Package.nupkg");
      await writeFile(
        path,
        zstandardZipRefusalFixture("Demo.Package.nuspec", "window"),
      );
      const response = await client.callTool({
        name: "inspect_nuget_nupkg",
        arguments: { path },
      });
      const { error } = parseMcpToolError(response);
      expect(error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        details: {
          refusal: {
            kind: "fixed_ceiling",
            limit: ZIP_ZSTANDARD_WINDOW_CEILING.limit,
            unit: ZIP_ZSTANDARD_WINDOW_CEILING.unit,
            narrowing: ZIP_ZSTANDARD_WINDOW_CEILING.narrowing,
          },
        },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "reports a Zstandard dictionary member as an unsupported target, not a malformed package",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-nupkg-mcp-");
      const path = join(root, "Demo.Package.nupkg");
      await writeFile(
        path,
        zstandardZipRefusalFixture("Demo.Package.nuspec", "dictionary"),
      );
      const response = await client.callTool({
        name: "inspect_nuget_nupkg",
        arguments: { path },
      });
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("unsupported_target");
      expect(error.message).toMatch(/Zstandard dictionary/u);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "does not advise a larger budget than the maximum a measured .nuspec needs",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-nupkg-mcp-nuspec-");
      const path = join(root, "Large.Nuspec.nupkg");
      const maximum = 16 * 1024 * 1024;
      const nuspec = `<!--${"x".repeat(maximum - 6)}-->`;
      await writeFile(path, await nugetNupkgFixture({ nuspec }));
      const response = await client.callTool({
        name: "inspect_nuget_nupkg",
        arguments: { path, max_nuspec_bytes: 1024 },
      });
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("resource_constraint");
      expect(error.remediation.action).toContain(
        `The request requires ${String(maximum + 1)} bytes, above the max_nuspec_bytes maximum`,
      );
      expect(error.remediation.action).not.toMatch(/Raise max_nuspec_bytes/u);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes a package over the agent result budget and keeps complete Evidence retained",
  async ({ mcp }) => {
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error("NuGet inspection must not start a deep provider");
      }),
    );
    const environment = testDeliveryEnvironment(process.env, "budgeted");
    const client = await mcp.connect(
      createServer({ kind: "session", session }, { environment }),
      undefined,
      undefined,
      "budgeted",
    );
    const root = await createTestTempDirectory("rea-nupkg-mcp-");
    const small = join(root, "Small.nupkg");
    await writeFile(small, await nugetNupkgFixture());
    const inline = await client.callTool({
      name: "inspect_nuget_nupkg",
      arguments: { path: small },
    });
    expect(inline.isError, JSON.stringify(inline.content)).not.toBe(true);
    expect(
      completeNupkgEvidenceSchema.parse(inline.structuredContent),
    ).toMatchObject({
      operation: "inspect_nuget_nupkg",
      normalized_result: {
        identity: { id: "Demo.Package", version: "1.2.3" },
      },
    });

    const large = join(root, "Large.nupkg");
    const members = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [
        `lib/net8.0/Generated.Member.${String(index).padStart(4, "0")}.dll`,
        "x",
      ]),
    );
    await writeFile(large, await nugetNupkgFixture({ extraMembers: members }));
    const summarized = await client.callTool({
      name: "inspect_nuget_nupkg",
      arguments: { path: large },
    });
    expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
      true,
    );
    const summary = nupkgContract.outputSchema.parse(
      budgetedSummaryOf(summarized),
    );
    expect(summary).toMatchObject({
      operation: "inspect_analysis_view",
      normalized_result: {
        kind: "summary",
        parent_operation: "inspect_nuget_nupkg",
        summary: { identity: { id: "Demo.Package" } },
      },
    });
    const { parent_evidence_id: parentId, summary: facts } =
      summary.normalized_result as {
        readonly parent_evidence_id: string;
        readonly summary: { readonly content_count: number };
      };
    const complete = await client.callTool({
      name: "inspect_nuget_nupkg",
      arguments: { path: large, detail: "complete" },
    });
    const evidence = completeNupkgEvidenceSchema.parse(
      complete.structuredContent,
    );
    expect(evidence.evidence_id).toBe(parentId);
    expect(facts.content_count).toBe(
      evidence.normalized_result.contents.length,
    );
  },
);

mcpTest(
  "stops reading fresh NuGet dependencies when the caller cancels",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    closedAfterTest(session);
    const path = join(
      await createTestTempDirectory("rea-nupkg-dependency-cancel-"),
      "Demo.Package.nupkg",
    );
    const names = Array.from(
      { length: 768 },
      (_, i) => `Fixture.Dependency.${i}`,
    );
    const xml = names
      .map((id) => `<dependency id="${id}" version="1.0.0" />`)
      .join("");
    const archive = await nugetNupkgFixture({
      nuspec: `<package><metadata><id>Demo.Package</id><version>1.2.3</version><dependencies><group targetFramework="net8.0">${xml}</group></dependencies></metadata></package>`,
    });
    await writeFile(path, archive);

    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    const request = {
      name: "inspect_nuget_nupkg",
      arguments: { path, detail: "complete" },
    };
    const controller = new AbortController();
    const reason = new Error("cancel fresh NuGet dependency reading");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const targets = new Set(names);
    const visited = new Set<string>();
    const read = xmlDocument.xmlTrimmedAttribute;
    const scan = vi
      .spyOn(xmlDocument, "xmlTrimmedAttribute")
      .mockImplementation((...args) => {
        const value = read(...args);
        if (
          args[0].localName === "dependency" &&
          args[1] === "id" &&
          value !== null &&
          targets.has(value)
        ) {
          visited.add(value);
          if (visited.size === 1) {
            setImmediate(() => controller.abort(reason));
            queued.arrive();
          }
        }
        return value;
      });
    const restore = () => {
      scan.mockRestore();
      delivery.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, reason.message);
    expect.soft(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(new Promise<never>(() => undefined), request.name);
    const [prepared] = delivery.mock.results;
    restore();
    expect.soft(visited.size).toBeLessThan(names.length);
    expect(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(before);
    if (prepared?.type !== "return")
      throw new Error("Expected cancellation delivery");
    const error = parseCancelledMcpDelivery(await prepared.value);
    expect(error.details?.partial_observation).toEqual({
      kind: "file-snapshot-hash",
      path,
      sha256: createHash("sha256").update(archive).digest("hex"),
      bytes: archive.length,
    });

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    const { dependency_groups: groups } = completeNupkgEvidenceSchema.parse(
      retry.structuredContent,
    ).normalized_result;
    expect(groups).toHaveLength(1);
    expect(groups[0]?.target_framework).toBe("net8.0");
    expect(groups[0]?.dependencies.map(({ id }) => id)).toEqual(names);
  },
);

mcpTest(
  "stops counting retained NuGet dependencies when a summary is cancelled",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    closedAfterTest(session);
    const path = join(
      await createTestTempDirectory("rea-nupkg-summary-cancel-"),
      "Demo.Package.nupkg",
    );
    const dependencies = ["One", "Two", "Three"]
      .map((id) => `<dependency id="${id}" version="1.0.0" />`)
      .join("");
    const groups = Array.from(
      { length: 520 },
      (_, index) =>
        `<group targetFramework="framework-${index}">${index % 2 === 0 ? "" : dependencies}</group>`,
    ).join("");
    await writeFile(
      path,
      await nugetNupkgFixture({
        nuspec: `<package><metadata><id>Demo.Package</id><version>1.2.3</version><dependencies>${groups}</dependencies></metadata></package>`,
      }),
    );
    const inspected = await client.callTool({
      name: "inspect_nuget_nupkg",
      arguments: { path, detail: "complete" },
    });
    expect(inspected.isError).not.toBe(true);
    const parent = completeNupkgEvidenceSchema.parse(
      inspected.structuredContent,
    );
    const retainedGroups = parent.normalized_result.dependency_groups;
    expect(retainedGroups).toHaveLength(520);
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
    const reason = new Error("cancel retained NuGet summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    const matchesGroups = (rows: readonly unknown[]) =>
      rows.length === retainedGroups.length &&
      [0, 259, 519].every((index) => {
        const row = rows[index];
        return (
          isRecord(row) &&
          row.target_framework === retainedGroups[index]?.target_framework
        );
      });
    let visited = 0;
    const visit = () => {
      if (++visited !== 1) return;
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const reduceRows = Array.prototype.reduce;
    const reduce = vi
      .spyOn(Array.prototype, "reduce")
      .mockImplementation(function (this: unknown[], reducer, ...initial) {
        if (!matchesGroups(this))
          return reduceRows.apply(this, [reducer, ...initial]);
        return reduceRows.apply(this, [
          (total, row, index, rows) => {
            visit();
            return reducer(total, row, index, rows);
          },
          ...initial,
        ]);
      });
    const iterateRows = Array.prototype.values;
    const values = vi
      .spyOn(Array.prototype, "values")
      .mockImplementation(function (this: unknown[]) {
        const iterator = iterateRows.call(this);
        if (!matchesGroups(this)) return iterator;
        const next = iterator.next.bind(iterator);
        iterator.next = () => {
          const step = next();
          if (!step.done) visit();
          return step;
        };
        return iterator;
      });
    onTestFinished(() => {
      controller.abort();
      reduce.mockRestore();
      values.mockRestore();
      observed.restore();
    });
    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "cancel during NuGet dependency counting");
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "NuGet summary cancellation",
    );
    observed.restore();
    reduce.mockRestore();
    values.mockRestore();
    expect.soft(visited).toBeLessThan(retainedGroups.length);
    expect.soft(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(before);

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(
      parseEvidence(retry.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      summary: { dependency_group_count: 520, dependency_count: 780 },
    });
  },
);
