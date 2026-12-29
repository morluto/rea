import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { goBinarySchema } from "../../src/domain/go/goBinary.js";
import {
  evidenceResultOf,
  lifecycleResultOf,
} from "../../src/contracts/toolOutputSchemaPrimitives.js";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import {
  createGoBinaryByteStringFixture,
  createGoBinaryFixture,
  createGoBinaryPathFailureFixture,
  GO_MODULE_TEXT,
} from "../fixtures/go/image.js";
import { createGoRodataStringFixture } from "../fixtures/go/rodataStringImage.js";
import { createGoFunctionFixture } from "../fixtures/go/functions.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { lazyLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { evidenceRecordSelectionSchema } from "../../src/domain/evidenceRecordSummary.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";

const connectLocalToolsMcp = lazyLocalToolsMcp();

const inspectGoBinaryJson = (cli: TestCli, path: string) =>
  cli.run({ arguments: ["inspect-go-binary", path, "--json"] });

cliTest(
  "preserves opt-in Go function entries and table provenance across CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-functions-");
    const path = join(root, "functions.elf");
    const { bytes, table, text } = createGoFunctionFixture();
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-go-binary",
        path,
        "--functions",
        "--detail",
        "complete",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = evidenceResultOf(goBinarySchema).parse(result.json);
    expect(evidence.normalized_result.functions).toMatchObject({
      state: "complete",
      entries: [
        { name: "main.加法", file_offset: text },
        { name: "main.choose", file_offset: text + 32 },
      ],
    });
    expect(evidence.locations).toContainEqual({
      kind: "file-offset-range",
      start: table,
      end: table + 512,
    });
    const { call } = await connectLocalToolsMcp();
    const response = await call("inspect_go_binary", {
      path,
      functions: true,
      detail: "complete",
    });
    expect(response.isError).not.toBe(true);
    expectCliMcpEvidenceParity(result.json, response.structuredContent, path);

    const metadataOnly = await inspectGoBinaryJson(cli, path);
    expect(metadataOnly.exitCode, metadataOnly.stderr).toBe(0);
    const metadata = evidenceResultOf(goBinarySchema).parse(metadataOnly.json);
    expect(metadata.normalized_result.functions).toBeUndefined();
    const defaultMcp = await call("inspect_go_binary", { path });
    expect(defaultMcp.isError).not.toBe(true);
    expectCliMcpEvidenceParity(
      metadataOnly.json,
      defaultMcp.structuredContent,
      path,
    );
  },
);

cliTest(
  "delivers a Go CLI summary with its unchanged complete source bundle",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-cli-summary-");
    const path = join(root, "application.elf");
    const output = join(root, "source.json");
    await writeFile(path, createGoBinaryFixture().bytes);
    const complete = await inspectGoBinaryJson(cli, path);
    expect(complete.exitCode, complete.stderr).toBe(0);
    const full = evidenceResultOf(goBinarySchema).parse(complete.json);
    const summary = await cli.run({
      arguments: [
        "inspect-go-binary",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        output,
        "--json",
      ],
    });
    expect(summary.exitCode, summary.stderr).toBe(0);
    expect(summary.json).toMatchObject({
      summary: {
        normalized_result: {
          kind: "summary",
          parent_evidence_id: full.evidence_id,
          source_coverage: { runtime_dependencies: "unknown" },
        },
      },
    });
    const bundle = JSON.parse(await readFile(output, "utf8")) as {
      records: unknown[];
    };
    expect(
      bundle.records
        .map((record) => parseEvidence(record))
        .find((record) => record.evidence_id === full.evidence_id),
    ).toEqual(full);
    const refused = await cli.run({
      arguments: [
        "inspect-go-binary",
        join(root, "missing"),
        "--detail",
        "summary",
        "--json",
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: ["evidence_output"] }] },
    });
  },
);

for (const expectedErrno of ["ELOOP", "ENAMETOOLONG"] as const) {
  cliTest.skipIf(expectedErrno === "ELOOP" && process.platform === "win32")(
    `reports native ${expectedErrno} path failure as invalid selected-path input through Go CLI and MCP`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-go-path-failure-");
      const { path, errno } = await createGoBinaryPathFailureFixture(
        root,
        expectedErrno,
      );
      const result = await inspectGoBinaryJson(cli, path);
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "inspect_go_binary",
          issues: [
            {
              path: ["path"],
              reason: "invalid_value",
              message: expect.stringContaining(errno),
            },
          ],
        },
      });
      expect(result.json).toMatchObject({
        details: { issues: [{ message: expect.stringContaining(path) }] },
      });
      const { call } = await connectLocalToolsMcp();
      const response = await call("inspect_go_binary", { path });
      expectAdapterErrorParity(
        parseMcpToolError(response).error,
        result.json,
        "inspect_go_binary",
      );
    },
  );
}

cliTest(
  "preserves invalid embedded Go text bytes across both adapters and retained Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-cli-byte-strings-");
    const path = join(root, "byte-strings.elf");
    const fixture = createGoBinaryByteStringFixture();
    await writeFile(path, fixture.bytes);
    const result = await inspectGoBinaryJson(cli, path);
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = evidenceResultOf(goBinarySchema).parse(result.json);
    expect(evidence.normalized_result.build_info).toEqual(
      fixture.expectedBuildInfo,
    );
    const { call } = await connectLocalToolsMcp();
    const response = await call("inspect_go_binary", { path });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expectCliMcpEvidenceParity(evidence, response.structuredContent, path);
    const mcpEvidence = parseEvidence(response.structuredContent);
    const retained = await call("get_evidence_bundle", {
      detail: "records",
      filters: { evidence_id: mcpEvidence.evidence_id },
    });
    expect(retained.isError, JSON.stringify(retained.content)).not.toBe(true);
    const { records } = lifecycleResultOf(evidenceRecordSelectionSchema).parse(
      retained.structuredContent,
    ).result;
    expect(records).toEqual([mcpEvidence]);
  },
);

cliTest(
  "reports the measured Go input size for an exact budget retry through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-input-budget-");
    const fixture = createGoBinaryFixture({
      format: "elf",
      encoding: "inline",
    });
    const path = join(root, "application.elf");
    await writeFile(path, fixture.bytes);
    const required = fixture.bytes.length;
    const requested = required - 1;
    const inspect = (bytes: number) =>
      cli.run({
        arguments: [
          "inspect-go-binary",
          path,
          "--max-input-bytes",
          String(bytes),
          "--json",
        ],
      });

    const refused = await inspect(requested);
    expect(refused.exitCode).toBe(1);
    const refusal = {
      code: "resource_constraint",
      details: {
        resource: "file-size",
        reported_limits: {
          maximum_input_bytes: requested,
          observed_file_bytes: required,
        },
        limit: { parameter: "max_input_bytes", required_value: required },
      },
    };
    expect(refused.json).toMatchObject(refusal);
    const { call } = await connectLocalToolsMcp();
    const mcpRefusal = await call("inspect_go_binary", {
      path,
      max_input_bytes: requested,
    });
    expect(parseMcpToolError(mcpRefusal).error).toMatchObject(refusal);

    const retry = await inspect(required);
    expect(retry.exitCode, retry.stderr).toBe(0);
    const evidence = evidenceResultOf(goBinarySchema).parse(retry.json);
    expect(evidence.normalized_result.build_info).toMatchObject({
      header_offset: fixture.headerOffset,
      encoding: "inline",
      go_version: "go1.26.0",
      module_text: GO_MODULE_TEXT,
    });
    const mcpRetry = await call("inspect_go_binary", {
      path,
      max_input_bytes: required,
    });
    expect(mcpRetry.isError).not.toBe(true);
    expectCliMcpEvidenceParity(evidence, mcpRetry.structuredContent, path);
  },
);

cliTest(
  "reports a readable unsupported carrier through the public Go CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-cli-");
    const path = join(root, "text.bin");
    await writeFile(path, "This is not an executable container.");
    const result = await inspectGoBinaryJson(cli, path);
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: { operation: "inspect_go_binary", path },
    });
  },
);

for (const [format, encoding] of [
  ["elf", "inline"],
  ["pe", "pointer"],
] as const) {
  cliTest(
    `inspects authored ${format} ${encoding} build metadata through the compiled CLI`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-go-cli-");
      const fixture = createGoBinaryFixture({ format, encoding });
      const path = join(root, "application.bin");
      await writeFile(path, fixture.bytes);
      const result = await cli.run({
        arguments: ["inspect-go-binary", "application.bin", "--json"],
        cwd: root,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const evidence = evidenceResultOf(goBinarySchema).parse(result.json);
      expect(evidence.raw_result).toBeNull();
      expect(evidence.subject?.local_path).toBe(path);
      expect(fileIdentity(evidence.subject).sha256).toBe(
        createHash("sha256").update(fixture.bytes).digest("hex"),
      );
      const report = evidence.normalized_result;
      expect(report).toMatchObject({
        format,
        bits: 64,
        byte_order: "little",
        artifact: { path, bytes: fixture.bytes.length },
      });
      expect(report.build_info).toMatchObject({
        header_offset: fixture.headerOffset,
        encoding,
        go_version: "go1.26.0",
        module_text: GO_MODULE_TEXT,
        module_bytes_base64: fixture.moduleBytes.toString("base64"),
        module: {
          path: "example.com/tool/cmd/tool",
          main: {
            path: "example.com/tool",
            version: "(devel)",
            sum: "",
            replacement: null,
          },
          dependencies: [
            {
              path: "example.com/dependency",
              version: "v1.2.3",
              sum: "h1:sample",
              replacement: { path: "../dependency", version: "", sum: "" },
            },
          ],
          complete: true,
          unparsed_lines: [],
        },
      });
      expect(report.build_info?.module.settings).toContainEqual({
        key: "-ldflags",
        value: "-s -w",
      });
      if (report.build_info === null)
        throw new Error("Fixture build metadata must be present");
      const version = report.build_info.version_location;
      const module = report.build_info.module_location;
      expect(
        fixture.bytes
          .subarray(version.offset, version.offset + version.bytes)
          .toString("utf8"),
      ).toBe(report.build_info.go_version);
      expect(
        Buffer.compare(
          fixture.bytes.subarray(module.offset, module.offset + module.bytes),
          Buffer.from(report.build_info.module_bytes_base64, "base64"),
        ),
      ).toBe(0);
    },
  );
}

cliTest(
  "reports missing build information as unknown and preserves unsupported carriers distinctly",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-cli-");
    const path = join(root, "metadata-free.elf");
    await writeFile(path, createGoBinaryFixture({ omitBuildInfo: true }).bytes);
    const result = await inspectGoBinaryJson(cli, path);
    expect(result.exitCode).toBe(0);
    const report = evidenceResultOf(goBinarySchema).parse(
      result.json,
    ).normalized_result;
    expect(report.build_info).toBeNull();
  },
);

cliTest(
  "projects the same Go BOM from retained MCP and detached CLI Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-cyclonedx-");
    const path = join(root, "application.elf");
    const evidencePath = join(root, "go-evidence.json");
    const requestPath = join(root, "cyclonedx-view.json");
    await writeFile(path, createGoBinaryFixture().bytes);
    const { call } = await connectLocalToolsMcp();
    const inspected = await call("inspect_go_binary", { path });
    expect(inspected.isError, JSON.stringify(inspected)).not.toBe(true);
    const parent = parseEvidence(inspected.structuredContent);
    await writeFile(evidencePath, JSON.stringify(parent));
    await unlink(path);
    const view = { kind: "cyclonedx" } as const;
    const retained = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view,
    });
    expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
    const mcpEvidence = parseEvidence(retained.structuredContent);

    await writeFile(
      requestPath,
      JSON.stringify({
        source: { kind: "evidence-file", path: evidencePath },
        view,
      }),
    );
    const viewed = await cli.run({
      arguments: ["inspect-analysis-view", requestPath, "--json"],
    });
    expect(viewed.exitCode, viewed.stderr).toBe(0);
    const cliEvidence = parseEvidence(viewed.json);
    expect(cliEvidence.confidence).toBe("derived");
    expect(mcpEvidence.confidence).toBe("derived");
    expect(cliEvidence.normalized_result).toEqual(
      mcpEvidence.normalized_result,
    );
    const result = analysisViewResultSchema.parse(
      cliEvidence.normalized_result,
    );
    if (result.kind !== "cyclonedx")
      throw new Error("Expected a CycloneDX view");
    const mainRef = "pkg:golang/example.com/tool@%28devel%29";
    expect(result).toMatchObject({
      parent_evidence_id: parent.evidence_id,
      parent_operation: "inspect_go_binary",
      source_coverage: { aggregate: "unknown", records: "present" },
      document: {
        bomFormat: "CycloneDX",
        specVersion: "1.6",
        compositions: [{ aggregate: "unknown" }],
        components: [
          { name: "example.com/tool", "bom-ref": mainRef, purl: mainRef },
          { name: "../dependency", "bom-ref": "go-module:1" },
        ],
        dependencies: expect.arrayContaining([
          { ref: mainRef, dependsOn: ["go-module:1"] },
        ]),
      },
    });
    expect(result.document.components[1]).not.toHaveProperty("purl");
  },
);

cliTest(
  "recovers Go (ptr, len) string literals with CLI and MCP parity and rejects standalone --max-string-literals",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-go-cli-strings-");
    const path = join(root, "strings.pe");
    const fixture = createGoRodataStringFixture({
      format: "pe",
      rodata: Buffer.from(
        "ListResourceProvidersgenaihttps://example.invalid/v1",
        "utf8",
      ),
      headers: [
        { section: "data", offsetInSection: 0, ptr: 0x102000n, len: 21n },
        { section: "data", offsetInSection: 16, ptr: 0x102015n, len: 5n },
        { section: "data", offsetInSection: 32, ptr: 0x10201an, len: 26n },
      ],
    });
    await writeFile(path, fixture.bytes);

    const standaloneCap = await cli.run({
      arguments: [
        "inspect-go-binary",
        path,
        "--max-string-literals",
        "2",
        "--json",
      ],
    });
    expect(standaloneCap.exitCode).toBe(1);
    expect(standaloneCap.json).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "inspect_go_binary",
        issues: [{ path: ["maxStringLiterals"] }],
      },
    });

    const cliResult = await cli.run({
      arguments: [
        "inspect-go-binary",
        path,
        "--include-string-literals",
        "--max-string-literals",
        "2",
        "--json",
      ],
    });
    expect(cliResult.exitCode, cliResult.stderr).toBe(0);
    const evidence = evidenceResultOf(goBinarySchema).parse(cliResult.json);
    expect(evidence.normalized_result.string_literals).toMatchObject({
      evidence_kind: "inferred",
      discovered_count: 3,
      max_items: 2,
      truncated: true,
      items: [{ value: "ListResourceProviders" }, { value: "genai" }],
    });

    const { client, call } = await connectLocalToolsMcp();
    const mcpReply = await call("inspect_go_binary", {
      path,
      include_string_literals: true,
      max_string_literals: 2,
    });
    expect(mcpReply.isError, JSON.stringify(mcpReply)).not.toBe(true);
    expectCliMcpEvidenceParity(evidence, mcpReply.structuredContent, path);
    await client.ping();
  },
);
