import { expectInspectionHints } from "../../support/mcp/fileInspection.js";
import { vsixPackageSchema } from "../../../src/domain/vsix/vsixPackage.js";
import { budgetedSummaryOf } from "../../fixtures/mcpClientProjection.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { VSIX_PACKAGE_TOOL_CONTRACTS } from "../../../src/contracts/vsix/vsixPackageToolContracts.js";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  defaultPackageJson,
  vsixPackageFixture,
} from "../../../src/vsix/VsixPackage.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { zstandardZipRefusalFixture } from "../../fixtures/zipZstandard.js";
import { mcpTest, type TestMcp } from "../../support/mcp/mcpFixture.js";
import {
  testDeliveryEnvironment,
  type TestDelivery,
} from "../../support/completeEvidenceByDefault.js";

import { parseEvidence } from "../../../src/domain/evidence.js";
import * as analysisViewBase from "../../../src/domain/analysisView/analysisViewBase.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const vsixContract = contractNamed(
  VSIX_PACKAGE_TOOL_CONTRACTS,
  "inspect_vsix_package",
);
const completeVsixEvidenceSchema = vsixContract.outputSchema.safeExtend({
  normalized_result: vsixPackageSchema,
});

const connect = async (
  mcp: TestMcp,
  delivery: TestDelivery = "completeEvidenceByDefault",
) => {
  const session = createTestBinarySession(() => {
    throw new Error("VS Code vsix inspection must not start a deep provider");
  });
  const environment = testDeliveryEnvironment(process.env, delivery);
  const client = await mcp.connect(
    createServer({ kind: "session", session }, { environment }),
    undefined,
    undefined,
    delivery,
  );
  return { client, session };
};

mcpTest(
  "advertises inspect_vsix_package and reads package identity",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      await expectInspectionHints(client, "inspect_vsix_package");
      const root = await createTestTempDirectory("rea-vsix-mcp-");
      const path = join(root, "demo.hello.vsix");
      await writeFile(
        path,
        await vsixPackageFixture({
          packageJson: JSON.stringify({
            ...JSON.parse(defaultPackageJson),
            contributes: {
              commands: [{ command: "demo.local", title: "%demo.title%" }],
            },
          }),
          extraMembers: {
            "extension/package.nls.json": JSON.stringify({
              "demo.title": { message: "Run Demo", comment: ["Label"] },
            }),
          },
        }),
      );
      const response = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeVsixEvidenceSchema.parse(
        response.structuredContent,
      );
      expect(evidence.normalized_result.vsix_identity?.id).toBe("demo.hello");
      expect(evidence.normalized_result.vsix_identity?.version).toBe("1.2.3");
      expect(evidence.normalized_result.package_identity?.name).toBe("hello");
      expect(evidence.normalized_result.contributes.commands).toEqual([
        {
          command: "demo.local",
          title: "%demo.title%",
          default_title: "Run Demo",
        },
      ]);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "summarizes an oversized VSIX by default and retains complete Evidence",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      const root = await createTestTempDirectory("rea-vsix-mcp-");
      const path = join(root, "large.vsix");
      const extraMembers = Object.fromEntries(
        Array.from({ length: 400 }, (_, index) => [
          `extension/out/generated/member-${index}.js`,
          "x",
        ]),
      );
      await writeFile(path, await vsixPackageFixture({ extraMembers }));

      const summarized = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path },
      });
      const summary = vsixContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary.operation).toBe("inspect_analysis_view");
      const view = summary.normalized_result;
      if (!("kind" in view) || view.kind !== "summary")
        throw new Error("Expected the retained VSIX summary");
      expect(view).toMatchObject({
        parent_operation: "inspect_vsix_package",
        summary: { vsix_identity: { id: "demo.hello" } },
      });

      const page = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: view.parent_evidence_id,
          },
          view: { kind: "evidence-json", offset: 0 },
        },
      });
      expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
      expect(page.structuredContent).toMatchObject({
        normalized_result: {
          kind: "evidence-json",
          parent_evidence_id: view.parent_evidence_id,
        },
      });

      const explicit = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path, detail: "summary" },
      });
      expect(
        vsixContract.outputSchema.parse(explicit.structuredContent),
      ).toMatchObject({ evidence_id: summary.evidence_id });

      const complete = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path, detail: "complete" },
      });
      const evidence = completeVsixEvidenceSchema.parse(
        complete.structuredContent,
      );
      expect(evidence.evidence_id).toBe(view.parent_evidence_id);
      expect(evidence.normalized_result.contents).toHaveLength(
        view.summary.content_count,
      );
      expect(view.summary.content_count).toBeGreaterThanOrEqual(400);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "bounds a 100 KiB manifest description in the default summary while retaining complete Evidence",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp, "budgeted");
    try {
      const root = await createTestTempDirectory("rea-vsix-mcp-long-desc-");
      const path = join(root, "long-description.vsix");
      const longDescription = "D".repeat(100 * 1024);
      const vsixmanifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Id="demo.hello" Version="1.2.3" Publisher="demo" />
    <DisplayName>Hello Demo</DisplayName>
    <Description xml:space="preserve">${longDescription}</Description>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" />
  </Assets>
</PackageManifest>
`;
      await writeFile(path, await vsixPackageFixture({ vsixmanifest }));

      const summarized = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path },
      });
      expect(summarized.isError, JSON.stringify(summarized.content)).not.toBe(
        true,
      );
      expect(
        Buffer.byteLength(JSON.stringify(summarized.structuredContent), "utf8"),
      ).toBeLessThan(32 * 1024);
      const summary = vsixContract.outputSchema.parse(
        budgetedSummaryOf(summarized),
      );
      expect(summary.operation).toBe("inspect_analysis_view");
      const view = summary.normalized_result;
      if (!("kind" in view) || view.kind !== "summary")
        throw new Error("Expected the retained VSIX summary");
      expect(view.summary.text_truncated).toBe(true);
      expect(view.summary.vsix_identity?.description?.length).toBeLessThan(
        1024,
      );
      expect(view.limitations).toEqual(
        expect.arrayContaining([
          expect.stringContaining("truncated"),
          expect.stringContaining(view.parent_evidence_id),
        ]),
      );

      const complete = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path, detail: "complete" },
      });
      const evidence = completeVsixEvidenceSchema.parse(
        complete.structuredContent,
      );
      expect(evidence.evidence_id).toBe(view.parent_evidence_id);
      expect(evidence.normalized_result.vsix_identity?.description).toBe(
        longDescription,
      );
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "reports structured parameter limit facts when max_entries is exceeded",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-vsix-mcp-limit-");
      const path = join(root, "demo.hello.vsix");
      const bytes = Buffer.from(await vsixPackageFixture());
      await writeFile(path, bytes);
      const declared = bytes.readUInt16LE(
        bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 10,
      );
      expect(declared).toBeGreaterThan(2);
      const response = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path, max_entries: 1 },
      });
      const { error } = parseMcpToolError(response);
      expect(error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
        message: expect.stringContaining(
          `declares ${String(declared)} entries`,
        ),
        details: {
          operation: "inspect_vsix_package",
          reported_limits: {
            boundary: "max_entries",
            maximum: 1,
            required: declared,
          },
          limit: {
            control_kind: "parameter",
            parameter: "max_entries",
            effective_value: 1,
            unit: "count",
            required_value: declared,
            applies_at: "next_call",
          },
          refusal: { control: "max_entries", required_value: declared },
        },
      });
      const retried = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path, max_entries: declared },
      });
      expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "requires an absolute path for inspect_vsix_package",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const response = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path: "pkg.vsix" },
      });
      expect(response.isError).toBe(true);
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "invalid_request",
        details: { operation: "inspect_vsix_package" },
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest(
  "advises a fixed allowance, not more memory, for a Zstandard window refusal",
  async ({ mcp }) => {
    const { client, session } = await connect(mcp);
    try {
      const root = await createTestTempDirectory("rea-vsix-mcp-");
      const path = join(root, "demo.hello.vsix");
      await writeFile(
        path,
        zstandardZipRefusalFixture("extension.vsixmanifest", "window"),
      );
      const response = await client.callTool({
        name: "inspect_vsix_package",
        arguments: { path },
      });
      const { error } = parseMcpToolError(response);
      expect(error).toMatchObject({
        code: "resource_constraint",
        retryable: false,
      });
      expect(error.remediation.action).toContain(
        "Recompress the member with a window of at most 128 MiB",
      );
      expect(error.details?.refusal).toMatchObject({
        kind: "fixed_ceiling",
        limit: 128 * 1024 * 1024,
        unit: "bytes",
      });
    } finally {
      await session.close();
    }
  },
);

mcpTest.for(["activation validation", "publication"] as const)(
  "stops retained VSIX summary publication after cancelling at %s",
  async (phase, { mcp }) => {
    const { client, session } = await connect(mcp);
    closedAfterTest(session);
    const path = join(
      await createTestTempDirectory("rea-vsix-summary-cancel-"),
      "demo.hello.vsix",
    );
    const activationEvents = [
      "*",
      "onStartupFinished",
      ...Array.from(
        { length: 520 },
        (_, index) => `onCommand:demo.fixture.${index}`,
      ),
    ];
    await writeFile(
      path,
      await vsixPackageFixture({
        packageJson: JSON.stringify({
          ...JSON.parse(defaultPackageJson),
          activationEvents,
        }),
      }),
    );
    const inspected = await client.callTool({
      name: "inspect_vsix_package",
      arguments: { path, detail: "complete" },
    });
    expect(inspected.isError).not.toBe(true);
    const parent = completeVsixEvidenceSchema.parse(
      inspected.structuredContent,
    );
    const events = parent.normalized_result.activation_events;
    expect(events).toHaveLength(522);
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
    const reason = new Error("cancel retained VSIX summary");
    const queued = phaseArrival();
    const observed = observeToolCall(request.name, { kind: "none" });
    let visited = 0;
    const abort = () => {
      setImmediate(() => controller.abort(reason));
      queued.arrive();
    };
    const eventSchema = vsixPackageSchema.shape.activation_events.element;
    const parseEvent = eventSchema.safeParse.bind(eventSchema);
    const event = vi
      .spyOn(eventSchema, "safeParse")
      .mockImplementation((value) => {
        if (phase === "activation validation" && ++visited === 1) abort();
        return parseEvent(value);
      });
    const summarize = analysisViewBase.artifactSummaryView;
    const summary = vi
      .spyOn(analysisViewBase, "artifactSummaryView")
      .mockImplementation((source, view, options) => {
        const result = summarize(source, view, options);
        if (phase === "publication" && source.evidenceId === parent.evidence_id)
          abort();
        return result;
      });
    onTestFinished(() => {
      controller.abort();
      event.mockRestore();
      summary.mockRestore();
      observed.restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(
      pending,
      "cancel during retained VSIX activation events",
    );
    expect(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(
      new Promise<never>(() => undefined),
      "VSIX cancellation",
    );
    observed.restore();
    event.mockRestore();
    summary.mockRestore();
    if (phase === "activation validation")
      expect.soft(visited).toBeLessThan(events.length);
    expect.soft(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(before);

    await expect(client.ping()).resolves.toEqual({});
    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(
      parseEvidence(retry.structuredContent).normalized_result,
    ).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      summary: {
        activation_event_count: 522,
        eager_activation_event_count: 2,
        content_count: parent.normalized_result.contents.length,
      },
    });
  },
);
