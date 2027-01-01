import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { webNetworkCaptureSchema } from "../../../src/domain/webNetworkCapture.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
const inspectCapture = async (
  cli: TestCli,
  path: string,
  format: string,
  extra: readonly string[] = [],
) => {
  const result = await cli.run({
    arguments: [
      "inspect-web-network-capture",
      path,
      format,
      "--json",
      ...extra,
    ],
    environment: { REA_MITMDUMP_COMMAND: "" },
  });
  return { ok: result.exitCode === 0, stdout: result.stdout };
};

const sharedMcp = async (cli: TestCli) => {
  const call = await cli.sharedMcpCall?.();
  if (call === undefined) throw new Error("Expected a stdio MCP session");
  return { call };
};
import { historicalHar } from "../../fixtures/historicalHar.js";

cliTest(
  "excludes declared binary lengths through CLI, MCP and retained capture pages",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-har-byte-length-");
    const path = join(root, "capture.har");
    const fixture = historicalHar();
    const entry = fixture.log.entries[0];
    if (entry === undefined) throw new Error("fixture missing");
    const body = Buffer.alloc(12_345, "A");
    const content = body.toString("base64");
    const digest = createHash("sha256").update(body).digest("hex");
    await writeFile(
      path,
      JSON.stringify({
        log: {
          ...fixture.log,
          entries: [
            {
              ...entry,
              response: {
                ...entry.response,
                content: {
                  size: 99,
                  mimeType: "text/plain",
                  encoding: "base64",
                  text: content,
                },
              },
            },
          ],
        },
      }),
    );
    const { call } = await sharedMcp(cli);
    const args = { capture_path: path, format: "har" };
    const control = await call("inspect_web_network_capture", args);
    expect(control.isError).not.toBe(true);
    const retained = parseEvidence(control.structuredContent);
    const controlCapture = webNetworkCaptureSchema.parse(
      retained.normalized_result,
    );
    expect(controlCapture.records[0]?.binary_fields[0]).toMatchObject({
      state: "retained",
      bytes: body.length,
      content_base64: content,
      sha256: digest,
    });
    for (const literal of ["12345", "2345"]) {
      expect(content).not.toContain(literal);
      expect(digest).not.toContain(literal);
      const fromCli = await inspectCapture(cli, path, "har", [
        "--sensitive-value",
        literal,
      ]);
      expect(fromCli.ok, fromCli.stdout).toBe(true);
      const evidence = parseEvidence(JSON.parse(fromCli.stdout));
      const response = await call("inspect_web_network_capture", {
        ...args,
        sensitive_values: [literal],
      });
      expect(response.isError).not.toBe(true);
      const fromMcp = parseEvidence(response.structuredContent);
      expect(fromMcp.normalized_result).toEqual(evidence.normalized_result);
      const capture = webNetworkCaptureSchema.parse(evidence.normalized_result);
      expect(capture.records[0]?.reported).toMatchObject({
        response: { content: { size: 99, text: null } },
      });
      expect(capture.records[0]?.binary_fields[0]).toEqual({
        pointer: "/response/content/text",
        representation: "har-base64-content",
        state: "redacted",
        bytes: null,
        content_base64: null,
        sha256: null,
      });
      for (const detail of ["preview", "complete"]) {
        const page = await call("inspect_analysis_view", {
          source: {
            kind: "retained-evidence",
            evidence_id: fromMcp.evidence_id,
          },
          view: { kind: "capture", detail },
        });
        expect(page.isError).not.toBe(true);
        const result = parseEvidence(page.structuredContent);
        expect(result.normalized_result).toMatchObject({
          items: [{ binary_fields: [{ state: "redacted", bytes: null }] }],
        });
      }
    }
  },
);

cliTest(
  "reads actual upstream HAR packages in an owned process and retains selected producer order",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-history-har-");
    const fixture = historicalHar();
    const first = fixture.log.entries[0];
    if (first === undefined) throw new Error("fixture missing");
    const second = structuredClone(first);
    second.request.url = "https://example.test/b";
    fixture.log.entries.push(second);
    const text = JSON.stringify(fixture);
    const path = join(root, "capture.har");
    await writeFile(path, text);
    const called = await inspectCapture(cli, path, "har", [
      "--record",
      "1",
      "--record",
      "0",
    ]);
    expect(called.ok, called.stdout).toBe(true);
    const result = { value: parseEvidence(JSON.parse(called.stdout)) };
    expect(result.value.subject?.identity).toMatchObject({
      sha256: createHash("sha256").update(text).digest("hex"),
    });
    expect(result.value.normalized_result).toMatchObject({
      total_records: 2,
      records: [
        { ordinal: 1, reported: { request: { url: second.request.url } } },
        { ordinal: 0, reported: { request: { url: first.request.url } } },
      ],
      runtime_attribution: "unknown",
    });
  },
);

cliTest(
  "keeps malformed JSON, unsupported HAR versions and missing external capability distinct",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-history-errors-");
    const path = join(root, "capture.har");
    await writeFile(path, "{malformed-private-json");
    const malformed = await inspectCapture(cli, path, "har");
    expect(malformed.ok).toBe(false);
    expect(JSON.parse(malformed.stdout)).toMatchObject({
      category: "invalid_input",
    });
    expect(malformed.stdout).not.toContain("malformed-private-json");
    const fixture = historicalHar();
    fixture.log.version = "1.1";
    await writeFile(path, JSON.stringify(fixture));
    const unsupported = await inspectCapture(cli, path, "har");
    expect(unsupported.ok, unsupported.stdout).toBe(false);
    const refusal = {
      code: "capability_unavailable",
      category: "unsupported_provider",
      message: expect.stringContaining("HAR 1.2"),
      remediation: { action: expect.stringContaining("capture format") },
      details: { diagnostics: { pointer: "/log/version" } },
    };
    expect(JSON.parse(unsupported.stdout)).toMatchObject(refusal);
    const { call } = await sharedMcp(cli);
    const request = { capture_path: path, format: "har" };
    const unsupportedMcp = await call("inspect_web_network_capture", request);
    expect(parseMcpToolError(unsupportedMcp).error).toMatchObject(refusal);
    const marked = await call("inspect_web_network_capture", {
      ...request,
      sensitive_values: ["HAR 1.2", "/log/version"],
    });
    expect(parseMcpToolError(marked).error.code).toBe(refusal.code);
    expect(JSON.stringify(marked)).not.toMatch(/HAR 1\.2|\/log\/version/u);

    const supportedPath = join(root, "supported.har");
    await writeFile(supportedPath, JSON.stringify(historicalHar()));
    const recovered = await call("inspect_web_network_capture", {
      ...request,
      capture_path: supportedPath,
    });
    expect(recovered.isError).not.toBe(true);
    expect(
      parseEvidence(recovered.structuredContent).normalized_result,
    ).toMatchObject({
      artifact: { path: supportedPath },
      total_records: 1,
    });
    const forcedNative = await inspectCapture(cli, supportedPath, "mitmproxy");
    expect(forcedNative.ok).toBe(false);
    expect(JSON.parse(forcedNative.stdout)).toMatchObject({
      category: "unsupported_provider",
      message: expect.stringContaining(
        process.platform === "linux" ? "REA_MITMDUMP_COMMAND" : "only on Linux",
      ),
      remediation: { action: expect.stringContaining("REA_MITMDUMP_COMMAND") },
    });

    const missing = await inspectCapture(cli, path, "mitmproxy");
    expect(missing.ok).toBe(false);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      code: "capability_unavailable",
      category: "unsupported_provider",
      details: {
        provider_id: "mitmproxy",
        operation: "inspect_web_network_capture",
        reason: expect.stringContaining(
          process.platform === "linux"
            ? "REA_MITMDUMP_COMMAND"
            : process.platform,
        ),
      },
    });
  },
);

cliTest(
  "reports the actual HAR decoder nesting constraint as a typed selected-input issue",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-history-depth-");
    let extension: unknown = "leaf";
    for (let depth = 0; depth < 66; depth++) extension = { child: extension };
    const path = join(root, "deep.har");
    await writeFile(
      path,
      JSON.stringify({ ...historicalHar(), _extension: extension }),
    );
    const result = await inspectCapture(cli, path, "har");
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.stdout)).toMatchObject({
      category: "invalid_input",
      details: {
        issues: [
          {
            path: [
              "capturePath",
              expect.stringMatching(/^\/_extension\/child/),
            ],
            reason: "out_of_range",
            expected: { maximum_capture_nesting: 64 },
          },
        ],
      },
    });
  },
);
