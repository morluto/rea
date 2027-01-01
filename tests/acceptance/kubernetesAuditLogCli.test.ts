import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { ArtifactProvider } from "../../src/artifacts/ArtifactProvider.js";
import { createApplicationMcpHarness } from "../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { callOk } from "../support/mcp/toolResult.js";
import { parseBinaryTarget } from "../../src/application/BinaryTargetResolver.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { workspaceCliTest as test } from "../support/cli/workspaceCliFixture.js";

const readInventory = (reply: unknown) => {
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply).normalized_result,
  );
  return artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
};

test("counts a Kubernetes audit event even when its ID exceeds the text budget", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("audit.jsonl");
  const line = JSON.stringify({
    auditID: "x".repeat(128 * 1024 + 1),
    stage: "ResponseComplete",
    verb: "get",
  });
  await writeFile(path, line + "\n");
  const result = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(
    readInventory(result.json).occurrences[0]?.format_metadata,
  ).toMatchObject({
    kind: "kubernetes-audit-log",
    event_count: 1,
    unsampled_event_line_count: 1,
    malformed_line_count: 0,
    stage_counts: [{ label: "ResponseComplete", count: 1 }],
    verb_counts: [{ label: "get", count: 1 }],
    events: [],
  });
});

test("reports skipped Kubernetes audit lines and reads them with a raised allowance", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("kubernetes-audit.jsonl");
  const event = {
    apiVersion: "audit.k8s.io/v1",
    auditID: "example",
    stage: "RequestReceived",
  };
  const first = JSON.stringify(event);
  const second = JSON.stringify({
    ...event,
    stage: "ResponseComplete",
    responseObject: { text: "x".repeat(300) },
  });
  await writeFile(path, `${first}\n${second}\n`);

  const inspect = async (lineBytes: number) => {
    const result = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--json",
        "--artifact-limits",
        JSON.stringify({ kubernetes_audit_log: { line_bytes: lineBytes } }),
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const inventory = readInventory(result.json);
    expect(inventory.effective_limits).toMatchObject({
      kubernetes_audit_log: { line_bytes: lineBytes },
    });
    return inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata;
  };

  const smallAllowance = Buffer.byteLength(first);
  expect(await inspect(smallAllowance)).toMatchObject({
    kind: "kubernetes-audit-log",
    event_count: 1,
    line_bytes_limit: smallAllowance,
    malformed_line_count: 0,
    oversized_line_count: 1,
  });
  const measured = Buffer.byteLength(second);
  expect(await inspect(measured)).toMatchObject({
    kind: "kubernetes-audit-log",
    event_count: 2,
    line_bytes_limit: measured,
    malformed_line_count: 0,
    oversized_line_count: 0,
  });
});

test.for([
  [
    "kubernetes_audit_log",
    "audit.jsonl",
    '{"apiVersion":"audit.k8s.io/v1","auditID":"example","stage":"ResponseComplete"}\n',
  ],
  [
    "auditd_log",
    "audit.log",
    'type=CWD msg=audit(1700000000.123:1000): cwd="/root"\n',
  ],
] as const)(
  "identifies the %s file budget through CLI and MCP and accepts the exact size",
  async ([group, name, text], { cli, workspace }) => {
    const path = workspace.path(name);
    await writeFile(path, text);
    const size = Buffer.byteLength(text);
    const limits = (file_bytes: number) => ({ [group]: { file_bytes } });
    const inspect = (file_bytes: number) =>
      cli.run({
        arguments: [
          "inspect-artifact",
          path,
          "--json",
          "--artifact-limits",
          JSON.stringify(limits(file_bytes)),
        ],
      });

    const parameter = `artifact_limits.${group}.file_bytes`;
    const amounts = {
      effective_value: size - 1,
      required_value: size,
      unit: "bytes",
    };
    const expected = {
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: { parameter, ...amounts, can_increase: true },
        limit: {
          control_kind: "parameter",
          parameter,
          ...amounts,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          control: parameter,
          ...amounts,
          default_value: 4 * 1024 ** 3,
        },
      },
    };
    const refused = await inspect(size - 1);
    expect(refused.exitCode, refused.stderr).toBe(1);
    expect(refused.json).toMatchObject(expected);
    const { client } = await createApplicationMcpHarness({
      session: createTestBinarySession(new ArtifactProvider({})),
      clientIdentity: { name: "audit-log-limits", version: "1" },
    });
    await callOk(client, "open_binary", { path });
    const reply = await client.callTool({
      name: "inspect_artifact",
      arguments: { artifact_limits: limits(size - 1) },
    });
    expect(reply.isError).toBe(true);
    expect
      .soft(parseMcpToolError(reply).error)
      .toMatchObject({ ...expected, retry_class: "change_first" });
    const admitted = await inspect(size);
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    expect(
      readInventory(admitted.json).occurrences[0]?.format_metadata,
    ).toMatchObject({ line_count: 1 });
    await callOk(client, "inspect_artifact", { artifact_limits: limits(size) });
  },
);

test("recognizes audit fields after a long first property in file and directory routes", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("capture.data");
  const unrelated = workspace.path("ordinary.data");
  const shadowed = workspace.path("shadowed.data");
  const requestObject = { body: "x".repeat(10 * 1024) };
  const identity = { auditID: "recorded", stage: "ResponseComplete" };
  const event = JSON.stringify({
    userAgent: "xxNRO0" + requestObject.body,
    ...identity,
  });
  expect(event.slice(16, 20)).toBe("NRO0");
  await writeFile(path, `${event}\n`);
  await writeFile(
    unrelated,
    `${JSON.stringify({ requestObject, payload: identity })}\n`,
  );
  const earlyIdentity = JSON.stringify({ ...identity, requestObject });
  await writeFile(
    shadowed,
    `${earlyIdentity.slice(0, -1)},"stage":"Unknown"}\n`,
  );

  const target = await parseBinaryTarget(path);
  expect(target).toMatchObject({
    ok: true,
    value: { kind: "archive", format: "kubernetes-audit-log" },
  });
  expect(await parseBinaryTarget(shadowed)).not.toMatchObject({
    ok: true,
    value: { format: "kubernetes-audit-log" },
  });

  const inspect = async (selected: string) => {
    const result = await cli.run({
      arguments: ["inspect-artifact", selected, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    return readInventory(result.json);
  };
  expect((await inspect(path)).occurrences[0]?.format_metadata).toMatchObject({
    kind: "kubernetes-audit-log",
    event_count: 1,
  });
  expect((await inspect(workspace.root)).occurrences).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        logical_path: "capture.data",
        artifact_format: "kubernetes-audit-log",
      }),
      expect.objectContaining({
        logical_path: "ordinary.data",
        artifact_format: "file",
      }),
      expect.objectContaining({
        logical_path: "shadowed.data",
        artifact_format: "file",
      }),
    ]),
  );
});

test("recognizes an oversized first event and inventories only admitted lines", async ({
  cli,
  workspace,
}) => {
  const path = workspace.path("capture.data");
  const defaultLineBytes = 4 * 1024 * 1024;
  const oversized = JSON.stringify({
    requestObject: { body: "x".repeat(defaultLineBytes) },
    auditID: "oversized",
    stage: "RequestReceived",
  });
  const admitted = JSON.stringify({
    apiVersion: "audit.k8s.io/v1",
    auditID: "admitted",
    stage: "ResponseComplete",
    stageTimestamp: "2026-11-20T10:00:01.000007Z",
    impersonatedUser: { username: "alice", groups: ["ops"] },
    objectRef: {
      apiGroup: "apps",
      apiVersion: "v1",
      resource: "deployments",
      subresource: "scale",
    },
    responseStatus: { code: 403, status: "Failure", reason: "Forbidden" },
  });
  await writeFile(path, `${oversized}\n${admitted}\n`);

  const result = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(
    readInventory(result.json).occurrences[0]?.format_metadata,
  ).toMatchObject({
    kind: "kubernetes-audit-log",
    line_bytes_limit: defaultLineBytes,
    event_count: 1,
    oversized_line_count: 1,
    malformed_line_count: 0,
    events: [
      {
        audit_id: "admitted",
        impersonated_username: "alice",
        impersonated_groups: ["ops"],
        api_group: "apps",
        api_version: "v1",
        resource: "deployments",
        subresource: "scale",
        response_code: 403,
        response_status: "Failure",
        response_reason: "Forbidden",
        stages: [
          {
            source_range: {
              offset: Buffer.byteLength(oversized) + 1,
              length: Buffer.byteLength(admitted),
            },
            stage_timestamp_raw: "2026-11-20T10:00:01.000007Z",
          },
        ],
      },
    ],
  });
});
