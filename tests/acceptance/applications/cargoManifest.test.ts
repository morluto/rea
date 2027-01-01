import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { cliTest } from "../../support/cli/cliFixture.js";
import {
  connectLocalToolsMcp,
  lazyLocalToolsMcp,
} from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { settledCause } from "../../support/lifecycleHarness.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import * as recordedUrl from "../../../src/domain/recordedTransportUrl.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { cargoManifestSchema } from "../../../src/domain/cargoManifest/cargoManifest.js";

const sharedMcp = lazyLocalToolsMcp({
  REA_MCP_TOOL_FAMILIES: "application,session",
});

const fixture = new URL(
  "../../fixtures/cargo/workspace-member.toml",
  import.meta.url,
);

cliTest(
  "retains misplaced package declarations in a virtual workspace with partial coverage",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-virtual-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[workspace.dependencies]
serde = "1"
[dependencies]
log = "0.4"
[target.'cfg(unix)'.dependencies]
libc = "0.2"
[target.'cfg(windows)'.build-dependencies]
cc = "1"
[features]
default = []
[lints.rust]
unsafe_code = "forbid"
[[bin]]
name = "demo"
`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.packages).toEqual([]);
    expect(
      report.dependencies.map((item) => item.source_pointer).toSorted(),
    ).toEqual([
      "/dependencies/log",
      "/target/cfg(unix)/dependencies/libc",
      "/target/cfg(windows)/build-dependencies/cc",
      "/workspace/dependencies/serde",
    ]);
    expect(report.summary).toMatchObject({
      packages: 0,
      dependencies: 4,
      target_dependencies: 2,
      workspace_dependencies: 1,
      diagnostics: 5,
    });
    expect(report.features).toMatchObject([{ name: "default", enables: [] }]);
    expect(report.diagnostics).toMatchObject([
      { code: "invalid-manifest-form", source_pointer: "/dependencies" },
      { code: "invalid-manifest-form", source_pointer: "/target" },
      { code: "invalid-manifest-form", source_pointer: "/features" },
      { code: "invalid-manifest-form", source_pointer: "/lints" },
      { code: "invalid-manifest-form", source_pointer: "/bin" },
    ]);
    expect(report.source_coverage.status).toBe("partial");
  },
);

cliTest(
  "inventories Cargo manifest declarations through MCP without resolving or building",
  async () => {
    const root = await createTestTempDirectory("rea-public-cargo-manifest-");
    const path = join(root, "Cargo.toml");
    const text = await readFile(fixture, "utf8");
    await writeFile(path, text);
    const { call } = await sharedMcp();

    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    const report = cargoManifestSchema.parse(evidence.normalized_result);

    expect(report.artifact).toMatchObject({ path, bytes: text.length });
    expect(report.packages).toMatchObject([
      { name: "rea-fixture-app", version: "0.3.1", edition: "2021" },
    ]);
    expect(report.workspace).toMatchObject({
      members: ["crates/*"],
      resolver: "2",
    });

    const byPointer = new Map(
      report.dependencies.map((dependency, index) => [
        dependency.source_pointer,
        index,
      ]),
    );
    const dependency = (pointer: string) =>
      report.dependencies[byPointer.get(pointer) ?? -1];

    expect(dependency("/dependencies/serde")).toMatchObject({
      source: "workspace",
      requirement: null,
    });
    expect(dependency("/dependencies/anyhow")).toMatchObject({
      source: "registry",
      requirement: "1",
    });
    expect(dependency("/dependencies/local-helper")).toMatchObject({
      source: "path",
      source_detail: "../local-helper",
    });
    expect(dependency("/dependencies/pinned-tool")).toMatchObject({
      source: "git",
      source_detail: "https://example.invalid/pinned-tool rev=abc123",
    });
    expect(dependency("/dependencies/json")).toMatchObject({
      name: "serde_json",
      alias: "json",
      optional: true,
    });
    expect(
      dependency("/target/cfg(windows)/dependencies/windows-sys"),
    ).toMatchObject({ target: "cfg(windows)", default_features: false });

    expect(report.summary).toMatchObject({
      packages: 1,
      dependencies: 7,
      workspace_dependencies: 1,
      inherited_dependencies: 1,
      git_dependencies: 1,
      path_dependencies: 1,
      target_dependencies: 1,
      diagnostics: 0,
    });
    expect(report.source_coverage).toMatchObject({
      status: "complete-within-scope",
      lockfile: "not-read",
      resolution: "not-attempted",
      workspace_member_manifests: "not-read",
      build_scripts: "not-executed",
    });
  },
);

fileInspectionTest(
  "reports conflicting Cargo resolver declarations without hiding the workspace value",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-cargo-invalid-resolver-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      '[package]\nname = "demo"\nresolver = "2"\n[workspace]\nresolver = "3"\n',
    );
    const response = await client.callTool({
      name: "inspect_cargo_manifest",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    const report = cargoManifestSchema.parse(evidence.normalized_result);

    expect(report.workspace.resolver).toBe("3");
    expect(report.diagnostics).toMatchObject([
      {
        code: "invalid-manifest-form",
        source_pointer: "/workspace/resolver",
      },
    ]);
    expect(report.source_coverage.status).toBe("partial");
  },
);

fileInspectionTest(
  "stops dependency inventory when the MCP caller cancels",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-cargo-inventory-cancel-");
    const path = join(root, "Cargo.toml");
    const registry = "https://example.invalid/cargo-cancel/";
    const rows = Array.from(
      { length: 768 },
      (_, index) =>
        `fixture${index} = { version = "1", registry-index = "${registry}${index}" }`,
    );
    const manifest = [
      "[package]",
      'name = "demo"',
      "[dependencies]",
      ...rows,
    ].join("\n");
    await writeFile(path, manifest);
    const request = { name: "inspect_cargo_manifest", arguments: { path } };
    const controller = new AbortController();
    const reason = new Error("stop Cargo dependency inventory");
    const serverSide = new Promise<never>(() => undefined);
    const { parseRecordedTransportUrl } = recordedUrl;
    let visited = 0;
    const classify = vi
      .spyOn(recordedUrl, "parseRecordedTransportUrl")
      .mockImplementation((value) => {
        if (value.startsWith(registry) && ++visited === 1)
          queueMicrotask(() => controller.abort(reason));
        return parseRecordedTransportUrl(value);
      });
    const delivery = vi.spyOn(
      ToolResultDelivery.prototype,
      "toPartialErrorToolResult",
    );
    const observed = observeToolCall(request.name, { kind: "none" });
    try {
      const cancelled = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      await observed.cancelled(serverSide, request.name);
      expect(await cancelled).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(serverSide, request.name);
      expect(observed.replies).toEqual([]);
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(rows.length);
      expect(delivery.mock.calls[0]?.[0]).toBeInstanceOf(
        AnalysisCancelledError,
      );
      expect(delivery.mock.calls[0]?.[0].partialObservation).toMatchObject({
        kind: "file-snapshot-hash",
        path,
        bytes: Buffer.byteLength(manifest),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      const retained = parseMcpEvidenceBundle(
        await client.callTool({ name: "get_evidence_bundle", arguments: {} }),
      );
      expect(retained.records.map(({ operation }) => operation)).not.toContain(
        request.name,
      );

      const retried = await client.callTool(request);
      expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
      expect(
        parseEvidence(retried.structuredContent).normalized_result,
      ).toMatchObject({
        summary: { dependencies: rows.length, diagnostics: 0 },
      });
    } finally {
      controller.abort();
      observed.restore();
      delivery.mockRestore();
      classify.mockRestore();
    }
  },
);

cliTest(
  "reports a malformed Cargo manifest as a typed target failure",
  async () => {
    const root = await createTestTempDirectory("rea-malformed-cargo-manifest-");
    const path = join(root, "Cargo.toml");
    await writeFile(path, '[package\nname = "broken"\n');
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application",
    });
    const response = await call("inspect_cargo_manifest", { path });
    const failure = parseMcpToolError(response);
    expect(failure.error).toMatchObject({
      code: "unsupported_target",
      category: "unsupported_target",
      retryable: false,
      details: {
        failure_kind: "malformed",
        format: "cargo-manifest",
      },
    });
    expect(failure.error.details?.partial_observation).toMatchObject({
      kind: "file-snapshot-hash",
      path,
    });
  },
);
