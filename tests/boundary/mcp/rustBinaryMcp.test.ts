import { expect, onTestFinished } from "vitest";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { rustBinarySchema } from "../../../src/domain/rust/rustBinary.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  createRustImage,
  createRustHashOverflowImage,
  createRustWasmModule,
  createWasmSectionFlood,
} from "../../fixtures/rust/image.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

const parseRustReport = (content: unknown) => {
  const evidence = toolContract("inspect_rust_binary").outputSchema.parse(
    content,
  );
  return rustBinarySchema.parse(evidence.normalized_result);
};

fileInspectionTest(
  "advertises inspect_rust_binary and reads an embedded dependency list",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_rust_binary",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-rust-mcp-");
    const path = join(root, "sample.elf");
    await writeFile(path, createRustImage({ format: "elf" }));
    const response = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      parseRustReport(response.structuredContent).auditable_metadata?.packages,
    ).toEqual([
      expect.objectContaining({ name: "itoa", version: "1.0.18" }),
      expect.objectContaining({
        name: "sample",
        version: "0.1.0",
        root: true,
      }),
    ]);
    const missing = join(root, "plain.elf");
    await writeFile(
      missing,
      createRustImage({ format: "pe", omitSection: true }),
    );
    const absent = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path: missing },
    });
    expect(absent.isError).not.toBe(true);
    expect(
      parseRustReport(absent.structuredContent).auditable_metadata,
    ).toBeNull();
    // The listed tools let the client check WebAssembly's null word size
    // against the advertised output schema, not only the source contract.
    const module = join(root, "sample.wasm");
    await writeFile(module, createRustWasmModule());
    const wasm = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path: module },
    });
    expect(wasm.isError, JSON.stringify(wasm.content)).not.toBe(true);
    expect(parseRustReport(wasm.structuredContent)).toMatchObject({
      format: "wasm",
      bits: null,
      auditable_metadata: { section_name: ".dep-v0", root_package_index: 1 },
    });
  },
);

fileInspectionTest(
  "preserves dependency Evidence and compiler-prefix coverage through MCP",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-rust-mcp-");
    const path = join(root, "many-hashes.elf");
    await writeFile(path, createRustHashOverflowImage());
    const response = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path },
    });
    expect(response.isError).not.toBe(true);
    const report = parseRustReport(response.structuredContent);
    expect(report.auditable_metadata?.packages).toHaveLength(2);
    expect(report.rustc_commit?.coverage).toEqual({
      status: "partial",
      reason: "max_rustc_hashes",
      effective_limit: 64,
      limit: expect.objectContaining({
        control_kind: "parameter",
        parameter: "max_rustc_hashes",
      }),
    });
  },
);

fileInspectionTest(
  "refuses a WebAssembly section walk past max_wasm_sections",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-rust-mcp-");
    const path = join(root, "many-sections.wasm");
    const complete = createWasmSectionFlood(65_537);
    await writeFile(path, complete);
    const response = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path },
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation: "inspect_rust_binary",
        resource: "cpu",
        reported_limits: { boundary: "max_wasm_sections", maximum: 65_536 },
        limit: {
          control_kind: "parameter",
          parameter: "max_wasm_sections",
          effective_value: 65_536,
          unit: "count",
          minimum: 1,
          maximum: 16_777_216,
          default_value: 65_536,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_rust_binary",
          control: "max_wasm_sections",
          effective_value: 65_536,
          unit: "count",
          default_value: 65_536,
        },
      },
    });

    await writeFile(path, complete.subarray(0, complete.length - 1));
    const truncated = await client.callTool({
      name: "inspect_rust_binary",
      arguments: { path },
    });
    expect(parseMcpToolError(truncated).error).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_rust_binary",
        failure_kind: expect.stringMatching(/^(?:malformed|truncated)$/u),
      },
    });
  },
);

const rustPage = (content: unknown) => {
  const view = analysisViewResultSchema.parse(
    parseEvidence(content).normalized_result,
  );
  if (view.kind !== "rust") throw new Error("Expected a Rust row page");
  return view;
};

fileInspectionTest(
  "continues Rust package pages at the byte budget and delivers oversized rows alone through MCP",
  async () => {
    const schemaValidation = createMcpSchemaValidation();
    onTestFinished(() => schemaValidation.clear());
    const harness = await createApplicationMcpHarness({
      schemaValidator: schemaValidation,
      serverOptions: { environment: {} },
    });
    onTestFinished(harness.close);

    const digest = "d".repeat(64);
    const large = "é".repeat(40_000);
    const packages = Array.from({ length: 16 }, (_, index) => ({
      name: `crate-${String(index)}-${large}`,
      version: "1.0.0",
      source: "crates.io",
      kind: null,
      root: index === 0,
      dependencies: [],
      features: [],
    }));
    const evidence = createEvidence(
      {
        path: "/fixtures/rust-large",
        sha256: digest,
        format: "elf",
        architecture: "x86_64",
      },
      { id: "rust-auditable", name: "Rust reader", version: "1" },
      {
        operation: "inspect_rust_binary",
        parameters: { path: "/fixtures/rust-large" },
        result: {
          artifact: {
            path: "/fixtures/rust-large",
            sha256: digest,
            bytes: 10_000_000,
          },
          format: "elf",
          architecture: "amd64",
          bits: 64,
          byte_order: "little",
          auditable_metadata: {
            section_name: ".dep-v0",
            file_offset: 32,
            section_bytes: 64,
            compressed_bytes: 64,
            uncompressed_bytes: 128,
            format_version: null,
            packages,
            root_package_index: 0,
            dependency_edges: [],
            cyclic_dependency_indices: [],
          },
          rustc_commit: null,
          limitations: [],
        },
      },
    );
    const read = async (offset: number) => {
      const reply = await harness.client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: { kind: "inline", evidence },
          view: {
            kind: "rust",
            collection: "packages",
            offset,
            limit: packages.length,
          },
        },
      });
      expect(
        reply.isError,
        JSON.stringify(reply.content).slice(0, 500),
      ).not.toBe(true);
      const view = rustPage(reply.structuredContent);
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(
        1024 * 1024,
      );
      return view;
    };
    const first = await read(0);
    expect(first.coverage.total).toBe(packages.length);
    const next = first.coverage.next_offset;
    if (next === null) throw new Error("Expected a second Rust package page");
    expect(next).toBe(first.page.rows.length);
    const second = await read(next);
    expect(second.coverage).toMatchObject({
      total: packages.length,
      next_offset: null,
    });
    expect([...first.page.rows, ...second.page.rows]).toEqual(
      packages.map((pkg, index) => ({
        index,
        name: pkg.name,
        version: pkg.version,
        source: pkg.source,
        kind: pkg.kind,
        root: pkg.root,
      })),
    );

    const huge = "é".repeat(600_000);
    const mixedPackages = ["first", huge, "last"].map((name, index) => ({
      name,
      version: "1.0.0",
      source: "crates.io",
      kind: null,
      root: index === 0,
      dependencies: [],
      features: [],
    }));
    const mixedEvidence = createEvidence(
      {
        path: "/fixtures/rust-huge-row",
        sha256: digest,
        format: "elf",
        architecture: "x86_64",
      },
      { id: "rust-auditable", name: "Rust reader", version: "1" },
      {
        operation: "inspect_rust_binary",
        parameters: { path: "/fixtures/rust-huge-row" },
        result: {
          artifact: {
            path: "/fixtures/rust-huge-row",
            sha256: digest,
            bytes: 10_000_000,
          },
          format: "elf",
          architecture: "amd64",
          bits: 64,
          byte_order: "little",
          auditable_metadata: {
            section_name: ".dep-v0",
            file_offset: 32,
            section_bytes: 64,
            compressed_bytes: 64,
            uncompressed_bytes: 128,
            format_version: null,
            packages: mixedPackages,
            root_package_index: 0,
            dependency_edges: [],
            cyclic_dependency_indices: [],
          },
          rustc_commit: null,
          limitations: [],
        },
      },
    );
    const readMixed = async (offset: number, limit = mixedPackages.length) => {
      const reply = await harness.client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: { kind: "inline", evidence: mixedEvidence },
          view: { kind: "rust", collection: "packages", offset, limit },
        },
      });
      expect(
        reply.isError,
        JSON.stringify(reply.content).slice(0, 500),
      ).not.toBe(true);
      const view = rustPage(reply.structuredContent);
      if (view.page.collection !== "packages")
        throw new Error("Expected Rust packages page");
      return { ...view, page: view.page };
    };
    const mixedFirst = await readMixed(0);
    expect(mixedFirst.page.rows.map((row) => row.name)).toEqual(["first"]);
    expect(mixedFirst.coverage).toMatchObject({ total: 3, next_offset: 1 });
    const mixedLarge = await readMixed(1);
    expect(mixedLarge.page.rows.map((row) => row.name)).toEqual([huge]);
    expect(mixedLarge.coverage).toMatchObject({ total: 3, next_offset: 2 });
    expect(Buffer.byteLength(JSON.stringify(mixedLarge))).toBeGreaterThan(
      1024 * 1024,
    );
    expect((await readMixed(1, 1)).page.rows).toEqual(mixedLarge.page.rows);
    const mixedLast = await readMixed(2);
    expect(mixedLast.page.rows.map((row) => row.name)).toEqual(["last"]);
    expect(mixedLast.coverage).toMatchObject({ total: 3, next_offset: null });
  },
);
