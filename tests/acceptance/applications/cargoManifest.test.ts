import { readFile, truncate, writeFile } from "node:fs/promises";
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
import {
  CARGO_MANIFEST_BUDGETS,
  CARGO_MANIFEST_FACT_BYTES,
  CARGO_MANIFEST_MAX_FILE_BYTES,
  cargoManifestSchema,
} from "../../../src/domain/cargoManifest/cargoManifest.js";

const sharedMcp = lazyLocalToolsMcp({
  REA_MCP_TOOL_FAMILIES: "application,session",
});

const fixture = new URL(
  "../../fixtures/cargo/workspace-member.toml",
  import.meta.url,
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

cliTest(
  "reports the alternate registry of a dependency in a packaged manifest",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-packaged-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]
edition = "2021"
name = "demo"
version = "0.1.0"

[dependencies.helper]
version = "1"
registry-index = "https://example.test/index"
`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toMatchObject([
      {
        name: "helper",
        source: "registry",
        registry: "https://example.test/index",
      },
    ]);
    expect(report.diagnostics).toEqual([]);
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
  "marks Cargo coverage partial when a path dependency has a malformed version",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-source-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]
name = "demo"

[target.'cfg(windows)'.dependencies]
adapter = { path = "../adapter", version = 2 }
other = { path = "../other", version = "2" }
`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toMatchObject([
      {
        name: "adapter",
        source: "path",
        source_detail: "../adapter",
        requirement: null,
      },
      {
        name: "other",
        source: "path",
        source_detail: "../other",
        requirement: "2",
      },
    ]);
    expect(report.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/target/cfg(windows)/dependencies/adapter",
        message: expect.stringContaining("version is not a string"),
      },
    ]);
    expect(report.source_coverage.status).toBe("partial");
  },
);

cliTest(
  "distinguishes conflicting Git pins and a revision without a Git source",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-pins-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]
name = "demo"

[workspace.dependencies]
runner = { git = "https://example.test/runner", tag = "v2", rev = "abc" }

[target.'cfg(windows)'.build-dependencies]
tool = { version = "1", rev = "abc" }
other = { git = "https://example.test/other", branch = "next" }
`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.source_coverage.status).toBe("partial");
    expect(report.dependencies).toMatchObject([
      { name: "tool", source: "registry", requirement: "1" },
      {
        name: "other",
        source_detail: "https://example.test/other branch=next",
      },
      {
        name: "runner",
        source_detail: "https://example.test/runner rev=abc tag=v2",
      },
    ]);
    expect(report.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/target/cfg(windows)/build-dependencies/tool",
        message: expect.stringContaining("rev without git"),
      },
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/workspace/dependencies/runner",
        message: expect.stringContaining("rev, tag"),
      },
    ]);
  },
);

cliTest(
  "reports optional development dependencies inherited for a target",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-dev-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]
name = "demo"
version = "1.0.0"
edition = "2024"

[workspace.dependencies]
helper = "1"

[target.'cfg(windows)'.dev-dependencies]
helper = { workspace = true, optional = true }
`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    const pointer = "/target/cfg(windows)/dev-dependencies/helper";
    expect(report.dependencies).toContainEqual(
      expect.objectContaining({
        source_pointer: pointer,
        source: "workspace",
        optional: true,
        target: "cfg(windows)",
      }),
    );
    expect(report.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: pointer,
        message: expect.stringContaining("optional = true"),
      },
    ]);
    expect(report.source_coverage.status).toBe("partial");
  },
);

cliTest(
  "reports optional workspace dependencies without rejecting member opt-ins",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-optional-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[workspace.dependencies]
serde = { version = "1", optional = true }
regex = { version = "1", optional = false }

[package]
name = "demo"
version = "1.0.0"
edition = "2021"

[dependencies]
serde = { workspace = true, optional = true }
`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_pointer: "/workspace/dependencies/serde",
          optional: true,
        }),
        expect.objectContaining({
          source_pointer: "/dependencies/serde",
          source: "workspace",
          optional: true,
        }),
      ]),
    );
    expect(report.diagnostics).toMatchObject([
      {
        code: "invalid-dependency-declaration",
        source_pointer: "/workspace/dependencies/serde",
        message: expect.stringContaining("optional"),
      },
    ]);
    expect(report.source_coverage.status).toBe("partial");
  },
);

cliTest(
  "preserves legacy Cargo default-feature declarations in MCP Evidence",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-legacy-features-");
    const path = join(root, "Cargo.toml");
    await writeFile(
      path,
      `[package]\nname = "demo"\nedition = "2021"\n[dependencies]\nserde = { version = "1", default_features = false }\n`,
    );
    const { call } = await sharedMcp();
    const response = await call("inspect_cargo_manifest", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const report = cargoManifestSchema.parse(
      parseEvidence(response.structuredContent).normalized_result,
    );
    expect(report.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "serde",
          default_features: false,
          source_pointer: "/dependencies/serde",
        }),
      ]),
    );
    expect(report.diagnostics).toEqual([]);
    await writeFile(
      path,
      `[package]\nname = "demo"\nedition.workspace = true\n[dependencies]\nserde = { version = "1", default-features = false, default_features = true }\n`,
    );
    const inherited = await call("inspect_cargo_manifest", { path });
    expect(inherited.isError, JSON.stringify(inherited.content)).not.toBe(true);
    const inheritedReport = cargoManifestSchema.parse(
      parseEvidence(inherited.structuredContent).normalized_result,
    );
    expect(inheritedReport.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "serde", default_features: false }),
      ]),
    );
  },
);

cliTest(
  "reports legacy dependency table names only where the Cargo edition disallows them",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-legacy-table-");
    const path = join(root, "Cargo.toml");
    const { call } = await sharedMcp();
    for (const edition of ["2024", "2021"]) {
      await writeFile(
        path,
        `[package]
name = "demo"
version = "1.0.0"
edition = "${edition}"

[dev_dependencies]
scope = "1"

[target.'cfg(unix)'.build_dependencies]
tool = "1"

[build-dependencies]
helper = "1"
`,
      );
      const response = await call("inspect_cargo_manifest", { path });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const report = cargoManifestSchema.parse(
        parseEvidence(response.structuredContent).normalized_result,
      );
      expect(
        report.dependencies.map(({ source_pointer }) => source_pointer),
      ).toEqual([
        "/dev_dependencies/scope",
        "/build-dependencies/helper",
        "/target/cfg(unix)/build_dependencies/tool",
      ]);
      expect(
        report.diagnostics.map(({ code, source_pointer }) => [
          code,
          source_pointer,
        ]),
      ).toEqual(
        edition === "2024"
          ? [
              ["invalid-dependency-table", "/dev_dependencies"],
              [
                "invalid-dependency-table",
                "/target/cfg(unix)/build_dependencies",
              ],
            ]
          : [],
      );
      expect(report.source_coverage.status).toBe(
        edition === "2024" ? "partial" : "complete-within-scope",
      );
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

cliTest(
  "refuses small max_file_bytes and max_fact_bytes over MCP with details.limit and recovers when raised",
  async () => {
    const root = await createTestTempDirectory("rea-cargo-budgets-");
    const path = join(root, "Cargo.toml");
    const text = `[workspace]\nresolver = "3"\n`;
    await writeFile(path, text);
    const fileBytes = Buffer.byteLength(text);
    const { call } = await connectLocalToolsMcp({
      REA_MCP_TOOL_FAMILIES: "application",
    });

    const fileFailure = parseMcpToolError(
      await call("inspect_cargo_manifest", { path, max_file_bytes: 16 }),
    );
    expect(fileFailure.error.details?.reported_limits).toMatchObject({
      max_file_bytes: 16,
      observed_file_bytes: fileBytes,
    });
    expect(fileFailure.error.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_file_bytes",
      effective_value: 16,
      unit: "bytes",
      minimum: 1,
      maximum: CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum,
      default_value: CARGO_MANIFEST_MAX_FILE_BYTES,
      applies_at: "next_call",
      required_value: fileBytes,
    });
    expect(fileFailure.error.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_file_bytes",
      required_value: fileBytes,
    });

    const factFailure = parseMcpToolError(
      await call("inspect_cargo_manifest", { path, max_fact_bytes: 1 }),
    );
    expect(factFailure.error.details?.limit).toEqual({
      control_kind: "parameter",
      parameter: "max_fact_bytes",
      effective_value: 1,
      unit: "bytes",
      minimum: 1,
      maximum: CARGO_MANIFEST_BUDGETS.max_fact_bytes.maximum,
      default_value: CARGO_MANIFEST_FACT_BYTES,
      applies_at: "next_call",
    });
    expect(factFailure.error.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_fact_bytes",
    });
    expect(factFailure.error.details?.partial_observation).toMatchObject({
      kind: "file-snapshot-hash",
      path,
      bytes: fileBytes,
    });

    const recovered = await call("inspect_cargo_manifest", {
      path,
      max_file_bytes: fileBytes,
      max_fact_bytes: 2,
    });
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    const evidence = parseEvidence(recovered.structuredContent);
    expect(evidence.normalized_result).toMatchObject({
      workspace: { resolver: "3" },
    });
    expect(evidence.parameters).toEqual({
      path,
      max_file_bytes: fileBytes,
      max_fact_bytes: 2,
    });

    const defaulted = await call("inspect_cargo_manifest", { path });
    expect(defaulted.isError, JSON.stringify(defaulted.content)).not.toBe(true);
    expect(parseEvidence(defaulted.structuredContent).parameters).toEqual({
      path,
    });

    const maximum = CARGO_MANIFEST_BUDGETS.max_file_bytes.maximum;
    await truncate(path, maximum + 1);
    const oversized = parseMcpToolError(
      await call("inspect_cargo_manifest", { path, max_file_bytes: 16 }),
    );
    expect(oversized.error.details).not.toHaveProperty("limit");
    expect(oversized.error.details).toMatchObject({
      resource: "file-size",
      reported_limits: {
        max_file_bytes: 16,
        maximum_file_bytes: maximum,
        observed_file_bytes: maximum + 1,
      },
      refusal: { kind: "fixed_ceiling", limit: maximum, unit: "bytes" },
    });
  },
);
