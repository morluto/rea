import { requireCliEvidence } from "../../scripts/lib/complete-evidence.mjs";
import {
  connectLocalToolsMcp,
  lazyLocalToolsMcp,
} from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { expect } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { webSourceLocationFixture } from "../fixtures/webSourceLocation.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { testWaitDeadline } from "../support/testWait.js";

// distinct-adapter: CLI checks byte flags and retries the owned codec. MCP checks retained summaries and process capability diagnostics.

const silentCliEnv = { REA_LOG_LEVEL: "silent" } as const;
const defaultMcp = lazyLocalToolsMcp();

const traceCliArgs = (
  manifest: string,
  path: string,
  url: string,
  column = 0,
) => [
  "trace-web-source-location",
  manifest,
  "0",
  path,
  url,
  "1",
  String(column),
  "--json",
];

const expectRetainedSourceMap = async (
  path: string,
  evidenceId: string,
  sha256: string,
) => {
  const bytes = await readFile(path);
  const bundle = JSON.parse(bytes.toString("utf8")) as {
    records: {
      evidence_id: string;
      raw_result: { source_map_text?: string } | null;
    }[];
  };
  const parent = bundle.records.find(
    (record) => record.evidence_id === evidenceId,
  );
  expect(parent?.evidence_id).toBe(evidenceId);
  expect(
    createHash("sha256")
      .update(parent?.raw_result?.source_map_text ?? "")
      .digest("hex"),
  ).toBe(sha256);
  return bytes.length;
};

const expectEqualPositionSummary = async (
  client: Client,
  input: Record<string, unknown>,
  evidenceId: string,
) => {
  const compact = await client.callTool({
    name: "trace_web_source_location",
    arguments: {
      ...input,
      detail: "summary",
    },
  });
  expect(compact.isError).not.toBe(true);
  expect(compact.structuredContent).toMatchObject({
    normalized_result: {
      parent_evidence_id: evidenceId,
      summary: {
        match_count: 2,
        matches: [
          { match_index: 0, source_index: 0 },
          { match_index: 1, source_index: 1 },
        ],
      },
    },
  });
  expect(JSON.stringify(compact.structuredContent)).not.toContain('"text":');
};

const expectCliSourceLocationSummary = async (
  cli: TestCli,
  arguments_: readonly string[],
  expected: { bundlePath: string; evidenceId: string; sha256: string },
) => {
  const { bundlePath, evidenceId, sha256 } = expected;
  const missingSink = await cli.run({
    arguments: [...arguments_, "--detail", "summary"],
    environment: silentCliEnv,
  });
  expect(missingSink.exitCode).toBe(1);
  expect(missingSink.json).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["evidence_output"] }] },
  });
  const summary = await cli.run({
    arguments: [
      ...arguments_,
      "--detail",
      "summary",
      "--evidence_output",
      bundlePath,
    ],
    environment: silentCliEnv,
  });
  expect(summary.exitCode, summary.stderr).toBe(0);
  expect(summary.stdout.length).toBeLessThan(30000);
  const retainedBytes = await expectRetainedSourceMap(
    bundlePath,
    evidenceId,
    sha256,
  );
  expect(summary.json).toMatchObject({
    evidence_bundle: { path: bundlePath, bytes: retainedBytes },
    summary: {
      normalized_result: {
        parent_evidence_id: evidenceId,
        summary: {
          match_count: 1,
          matches: [
            {
              match_index: 0,
              source_index: 0,
              content: { state: "embedded", code_units: 8 },
            },
          ],
        },
      },
    },
  });
};

const expectInvalidSourceLocation = (
  json: unknown,
  manifest: string,
  root: string,
  map: string,
  sourceMapText: string,
) => {
  expect(json).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [
        {
          path: ["generated_position", "line"],
          reason: "out_of_range",
          maximum: 1,
        },
      ],
      partial_observation: {
        kind: "web-trace-observation",
        analysis: "incomplete",
        manifest: { path: manifest },
        source: { path: join(root, "files", "modules", "main.js") },
        source_map: {
          path: map,
          sha256: createHash("sha256").update(sourceMapText).digest("hex"),
        },
      },
    },
  });
};

const expectSourceLocationLimitations = (json: unknown) => {
  const limitation =
    "Source names and sourceRoot are reported declarations. REA derives resolved URLs using WHATWG URL resolution; the pinned upstream codec decodes mappings. No original source is fetched or executed.";
  expect(json).toMatchObject({
    limitations: expect.arrayContaining([limitation]),
    normalized_result: { limitations: expect.arrayContaining([limitation]) },
  });
};

const expectColumnOutOfRange = (
  response: Parameters<typeof parseMcpToolError>[0],
  sourceLength: number,
) => {
  expect(parseMcpToolError(response).error).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [
        {
          path: ["generated_position", "column"],
          reason: "out_of_range",
          maximum: sourceLength,
        },
      ],
    },
  });
};

const expectForwardSlashManifestTrace = async (
  client: Client,
  input: { readonly manifest_path: string } & Record<string, unknown>,
  cliJson: unknown,
) => {
  const forwardSlash = input.manifest_path.replaceAll("\\", "/");
  if (forwardSlash === input.manifest_path) return;
  const forward = await client.callTool({
    name: "trace_web_source_location",
    arguments: { ...input, manifest_path: forwardSlash },
  });
  expect(forward.isError, JSON.stringify(forward)).not.toBe(true);
  const { manifest: _manifest, ...cliRest } = (
    cliJson as { normalized_result: Record<string, unknown> }
  ).normalized_result;
  expect(forward.structuredContent).toMatchObject({
    normalized_result: { ...cliRest, manifest: { path: forwardSlash } },
  });
};

cliTest(
  "accepts numeric UTF-16 coordinates and runs the actual owned source-map codec without a browser",
  { tags: ["long-running"] },
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-source-map-cli-");
    const fixture = webSourceLocationFixture(
      JSON.stringify({
        version: 3,
        sources: ["dir/original.ts", "dir//original.ts"],
        sourcesContent: ["original", "second"],
        names: [],
        mappings: "AAAA,ACAA",
      }),
    );
    await mkdir(join(root, "files", "modules"), { recursive: true });
    await writeFile(join(root, "files", "modules", "main.js"), fixture.source);
    let manifest = join(root, "manifest.json");
    const map = join(root, "app.js.map");
    await writeFile(manifest, JSON.stringify(fixture.manifest));
    if (process.platform !== "win32") {
      await mkdir(join(root, "lexical"));
      await mkdir(join(root, "nested"));
      await symlink(join(root, "nested"), join(root, "lexical", "link"));
      manifest = `${root}/lexical/link/../manifest.json`;
    }
    await writeFile(map, fixture.sourceMap.text);
    // Use one deadline for the cold codec launch and its Evidence parity checks.
    const decodeTimeoutMs = testWaitDeadline();
    const response = await cli.run({
      arguments: [
        "trace-web-source-location",
        process.platform === "win32"
          ? "manifest.json"
          : "lexical/link/../manifest.json",
        "0",
        "app.js.map",
        fixture.sourceMap.url,
        "1",
        "0",
        "--decode-timeout-ms",
        String(decodeTimeoutMs),
        "--json",
      ],
      cwd: root,
      environment: {
        REA_LOG_LEVEL: "silent",
        REA_BROWSER_EXECUTABLE: "relative-unconfigured-browser",
        CLANG_MODULE_CACHE_PATH: map,
      },
    });
    expect(response.exitCode, response.stdout + response.stderr).toBe(0);
    expect(response.json).toMatchObject({
      parameters: { decode_timeout_ms: decodeTimeoutMs },
      normalized_result: {
        manifest: {
          path: manifest,
          reported_output_directory: fixture.manifest.output_directory,
        },
        source: {
          script_index: 0,
          path: join(root, "files", "modules", "main.js"),
        },
        source_map: { association: "caller-selected" },
        generated_offset: 0,
        execution: "unknown",
        matches: [
          {
            source_index: 0,
            resolved_url: "https://app.test/dir/original.ts",
            content: { text: "original" },
          },
          {
            source_index: 1,
            resolved_url: "https://app.test/dir//original.ts",
            content: { text: "second" },
          },
        ],
        runtime: {
          id: process.versions.bun === undefined ? "node-v8" : "bun",
        },
      },
    });
    expectSourceLocationLimitations(response.json);
    const { client, call } = await connectLocalToolsMcp({
      CLANG_MODULE_CACHE_PATH: map,
      REA_BROWSER_EXECUTABLE: "relative-unconfigured-browser",
    });
    const input = {
      manifest_path: manifest,
      script_index: 0,
      source_map: { path: map, url: fixture.sourceMap.url },
      generated_position: { line: 1, column: 0 },
      decode_timeout_ms: decodeTimeoutMs,
    };
    const evidenceId = parseEvidence(response.json).evidence_id;
    await expectEqualPositionSummary(client, input, evidenceId);
    await unlink(map);
    const exportPath = join(root, "summary-parent.json");
    expect(
      (await call("export_evidence_bundle", { path: exportPath })).isError,
    ).not.toBe(true);
    await expectRetainedSourceMap(
      exportPath,
      evidenceId,
      fixture.sourceMap.file.sha256,
    );
    await writeFile(map, fixture.sourceMap.text);
    const mcpResponse = await call("trace_web_source_location", input);
    expect(mcpResponse.isError, JSON.stringify(mcpResponse)).not.toBe(true);
    expect(mcpResponse.structuredContent).toEqual(response.json);
    await expectForwardSlashManifestTrace(client, input, response.json);
    const pastColumn = await client.callTool({
      name: "trace_web_source_location",
      arguments: {
        manifest_path: manifest,
        script_index: 0,
        source_map: { path: map, url: fixture.sourceMap.url },
        generated_position: { line: 1, column: 10 },
      },
    });
    expectColumnOutOfRange(pastColumn, fixture.source.length);
    const invalid = await cli.run({
      arguments: [
        "trace-web-source-location",
        manifest,
        "0",
        map,
        fixture.sourceMap.url,
        "2",
        "0",
        "--json",
      ],
      environment: { REA_LOG_LEVEL: "silent" },
    });
    expect(invalid.exitCode).toBe(1);
    expectInvalidSourceLocation(
      invalid.json,
      manifest,
      root,
      map,
      fixture.sourceMap.text,
    );
  },
);

cliTest(
  "refuses an unsupported nested map version with the read files' identities through CLI and stdio MCP",
  { tags: ["long-running"] },
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-indexed-map-version-");
    const fixture = webSourceLocationFixture();
    await mkdir(join(root, "files", "modules"), { recursive: true });
    await writeFile(join(root, "files", "modules", "main.js"), fixture.source);
    const manifest = join(root, "manifest.json");
    await writeFile(manifest, JSON.stringify(fixture.manifest));
    const text = JSON.stringify({
      version: 3,
      sections: [
        { offset: { line: 0, column: 0 }, map: { version: 2, sections: [] } },
      ],
    });
    const path = join(root, "nested.map");
    await writeFile(path, text);
    const digest = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    const failure = {
      code: "invalid_request",
      details: {
        partial_observation: {
          kind: "web-trace-observation",
          analysis: "incomplete",
          manifest: {
            path: manifest,
            sha256: digest(JSON.stringify(fixture.manifest)),
          },
          source: {
            path: join(root, "files", "modules", "main.js"),
            sha256: digest(fixture.source),
          },
          source_map: {
            path,
            sha256: digest(text),
            bytes: Buffer.byteLength(text),
          },
        },
        issues: [
          {
            path: ["source_map", "path"],
            reason: "invalid_format",
            message: expect.stringContaining(
              "not a version 3 map. Section path: [0].",
            ),
          },
        ],
      },
    };
    const result = await cli.run({
      arguments: traceCliArgs(manifest, path, fixture.sourceMap.url),
      environment: silentCliEnv,
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject(failure);
    expect(result.json).not.toHaveProperty("normalized_result");
    const { call } = await defaultMcp();
    const response = await call("trace_web_source_location", {
      manifest_path: manifest,
      script_index: 0,
      source_map: { path, url: fixture.sourceMap.url },
      generated_position: { line: 1, column: 0 },
    });
    expect(parseMcpToolError(response).error).toMatchObject(failure);
    expect(response.structuredContent).toBeUndefined();
  },
);

cliTest(
  "reports a missing capture only in CLI delivery and returns the same Evidence over MCP",
  { tags: ["long-running"] },
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-source-location-capture-");
    const fixture = webSourceLocationFixture();
    await mkdir(join(root, "files", "modules"), { recursive: true });
    await writeFile(join(root, "files", "modules", "main.js"), fixture.source);
    const manifest = join(root, "manifest.json");
    const captureId = `ev_${"a".repeat(64)}`;
    await writeFile(
      manifest,
      JSON.stringify({ ...fixture.manifest, source_evidence_id: captureId }),
    );
    const map = join(root, "app.js.map");
    await writeFile(map, fixture.sourceMap.text);
    const url = fixture.sourceMap.url;
    const result = await cli.run({
      arguments: traceCliArgs(manifest, map, url),
      environment: silentCliEnv,
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    expect(result.json).toMatchObject({
      source_closure: {
        complete: false,
        omitted: [{ evidence_id: captureId, reason: "not_captured" }],
      },
    });
    const evidence = await requireCliEvidence(result.stdout);
    expect(evidence.evidence_links).toEqual([captureId]);
    const { call } = await defaultMcp();
    const response = await call("trace_web_source_location", {
      manifest_path: manifest,
      script_index: 0,
      source_map: { path: map, url },
      generated_position: { line: 1, column: 0 },
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expect(response.structuredContent).toEqual(evidence);
  },
);

cliTest(
  "compares source-map output limits over CLI and stdio MCP and recovers map admission",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-source-map-budget-cli-");
    const fixture = webSourceLocationFixture(
      JSON.stringify({
        version: 3,
        sources: ["original.ts"],
        sourcesContent: ["original"],
        names: [],
        mappings: "AAAA",
        x_padding: "x".repeat(1024),
      }),
    );
    await mkdir(join(root, "files", "modules"), { recursive: true });
    await writeFile(join(root, "files", "modules", "main.js"), fixture.source);
    const manifest = join(root, "manifest.json");
    const map = join(root, "app.js.map");
    await writeFile(manifest, JSON.stringify(fixture.manifest));
    await writeFile(map, fixture.sourceMap.text);
    const args = [
      "trace-web-source-location",
      manifest,
      "0",
      map,
      fixture.sourceMap.url,
      "1",
      "0",
      "--format",
      "json",
    ];
    const clipped = await cli.run({
      arguments: [...args, "--source-map-output-bytes", "16"],
      environment: silentCliEnv,
    });
    expect(clipped.exitCode).toBe(1);
    const { call } = await defaultMcp();
    const response = await call("trace_web_source_location", {
      manifest_path: manifest,
      script_index: 0,
      source_map: { path: map, url: fixture.sourceMap.url },
      generated_position: { line: 1, column: 0 },
      source_map_limits: { output_bytes: 16 },
    });
    const { error } = parseMcpToolError(response);
    expect(error).toMatchObject({
      code: "partial",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "source_map_limits.output_bytes",
          effective_value: 16,
          unit: "bytes",
          minimum: 1,
          maximum: 536_870_887,
          default_value: 33_554_432,
          applies_at: "next_call",
        },
      },
    });
    expect(
      (error.details as { limit?: Record<string, unknown> } | undefined)?.limit,
    ).not.toHaveProperty("cli_flag");
    expect(clipped.json).toMatchObject({
      code: error.code,
      retryable: error.retryable,
      details: {
        limit: {
          ...(error.details as { limit: Record<string, unknown> }).limit,
          cli_flag: "--source-map-output-bytes",
        },
      },
    });
    const refused = await cli.run({
      arguments: [...args, "--source-map-bytes", "128"],
      environment: silentCliEnv,
    });
    expect(refused.exitCode).toBe(1);
    expect((refused.json as { code?: unknown }).code).toBe("partial");
    expect(refused.json).toMatchObject({
      code: "partial",
      details: {
        detail: expect.stringContaining("source_map_limits.map_bytes"),
        limit: {
          control_kind: "parameter",
          parameter: "source_map_limits.map_bytes",
          cli_flag: "--source-map-bytes",
          effective_value: 128,
          unit: "bytes",
          minimum: 1,
          maximum: 536_870_887,
          default_value: 8_388_608,
          applies_at: "next_call",
          required_value: Buffer.byteLength(fixture.sourceMap.text),
        },
      },
    });
    const recovered = await cli.run({
      arguments: [
        ...args,
        "--source-map-bytes",
        String(Buffer.byteLength(fixture.sourceMap.text)),
      ],
      environment: silentCliEnv,
    });
    expect(recovered.exitCode, recovered.stderr).toBe(0);
    expect(recovered.json).toMatchObject({
      parameters: {
        source_map_limits: {
          map_bytes: Buffer.byteLength(fixture.sourceMap.text),
        },
      },
      normalized_result: {
        source_map: {
          sha256: createHash("sha256")
            .update(fixture.sourceMap.text)
            .digest("hex"),
        },
        matches: [
          { reported_source: "original.ts", content: { text: "original" } },
        ],
      },
    });
  },
);

cliTest(
  "retries a refused source-location page from the saved bundle or inline parent",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-source-map-refused-view-");
    const fixture = webSourceLocationFixture(
      JSON.stringify({
        version: 3,
        sources: ["original.ts"],
        sourcesContent: ["a".repeat(65_536)],
        names: [],
        mappings: "AAAA",
      }),
    );
    await mkdir(join(root, "files", "modules"), { recursive: true });
    await writeFile(join(root, "files", "modules", "main.js"), fixture.source);
    const manifest = join(root, "manifest.json");
    const map = join(root, "app.js.map");
    await writeFile(manifest, JSON.stringify(fixture.manifest));
    await writeFile(map, fixture.sourceMap.text);
    const view = {
      kind: "source-location",
      collection: "matches",
      max_bytes: 1024,
    };
    const trace = (bundlePath: string) =>
      cli.run({
        arguments: [
          ...traceCliArgs(manifest, map, fixture.sourceMap.url),
          "--detail",
          "summary",
          "--view",
          JSON.stringify(view),
          "--evidence_output",
          bundlePath,
        ],
        environment: silentCliEnv,
      });

    const bundlePath = join(root, "parent.json");
    const refused = await trace(bundlePath);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      details: {
        diagnostics: { evidence_bundle: { path: bundlePath } },
        reported_limits: {
          max_bytes: 1024,
          evidence_reference: { kind: "evidence-file", path: bundlePath },
        },
      },
      remediation: { action: expect.stringContaining("evidence_reference") },
    });
    expect(refused.json).not.toHaveProperty("details.partial_observation");
    const saved = refused.json as {
      details: {
        reported_limits: {
          evidence_reference: {
            kind: "evidence-file";
            path: string;
            evidence_id: string;
          };
        };
      };
    };
    const reference = saved.details.reported_limits.evidence_reference;
    await expectRetainedSourceMap(
      bundlePath,
      reference.evidence_id,
      fixture.sourceMap.file.sha256,
    );

    const occupied = join(root, "occupied.json");
    await writeFile(occupied, "existing contents");
    const blocked = await trace(occupied);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.json).toMatchObject({
      code: "resource_constraint",
      details: {
        diagnostics: { evidence_bundle_error: { code: expect.any(String) } },
        partial_observation: { evidence_id: reference.evidence_id },
      },
      remediation: {
        action: expect.stringContaining("details.partial_observation"),
      },
    });
    expect(blocked.json).not.toHaveProperty(
      "details.reported_limits.evidence_reference",
    );
    expect(await readFile(occupied, "utf8")).toBe("existing contents");

    await unlink(map);
    const inline = blocked.json as {
      details: { partial_observation: unknown };
    };
    const requestPath = join(root, "retry.json");
    for (const source of [
      reference,
      { kind: "inline", evidence: inline.details.partial_observation },
    ]) {
      await writeFile(
        requestPath,
        JSON.stringify({ source, view: { ...view, max_bytes: 65_536 } }),
      );
      const replay = await cli.run({
        arguments: ["inspect-analysis-view", requestPath, "--json"],
        environment: silentCliEnv,
      });
      expect(replay.exitCode, replay.stderr).toBe(0);
      expect(replay.json).toMatchObject({
        normalized_result: { parent_evidence_id: reference.evidence_id },
      });
    }
  },
);

cliTest(
  "admits a complete map above 4 MiB by default while honoring a smaller caller budget",
  { tags: ["long-running"] },
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-map-default-admission-");
    const fixture = webSourceLocationFixture(
      JSON.stringify({
        version: 3,
        sources: ["original.ts"],
        sourcesContent: ["original"],
        names: [],
        mappings: "AAAA",
        x_retained_extension: "x".repeat(6 * 1024 * 1024),
      }),
    );
    await mkdir(join(root, "files", "modules"), { recursive: true });
    await writeFile(join(root, "files", "modules", "main.js"), fixture.source);
    const manifest = join(root, "manifest.json");
    const map = join(root, "app.js.map");
    await writeFile(manifest, JSON.stringify(fixture.manifest));
    await writeFile(map, fixture.sourceMap.text);
    const arguments_ = traceCliArgs(manifest, map, fixture.sourceMap.url);
    const refused = await cli.run({
      arguments: [...arguments_, "--source-map-bytes", "4194304"],
      environment: silentCliEnv,
    });
    expect(refused.exitCode).toBe(1);
    expect(JSON.stringify(refused.json)).toContain(
      "source_map_limits.map_bytes",
    );
    const completed = await cli.run({
      arguments: arguments_,
      environment: silentCliEnv,
    });
    expect(completed.exitCode, completed.stderr).toBe(0);
    const evidence = completed.json as {
      evidence_id: string;
      normalized_result: unknown;
      raw_result: { source_map_text: string };
    };
    expect(evidence.normalized_result).toMatchObject({
      source_map: { sha256: fixture.sourceMap.file.sha256 },
      matches: [{ source_index: 0, content: { text: "original" } }],
    });
    expect(
      createHash("sha256")
        .update(evidence.raw_result.source_map_text)
        .digest("hex"),
    ).toBe(fixture.sourceMap.file.sha256);
    await expectCliSourceLocationSummary(cli, arguments_, {
      bundlePath: join(root, "cli-complete.json"),
      evidenceId: evidence.evidence_id,
      sha256: fixture.sourceMap.file.sha256,
    });
    const { call } = await defaultMcp();
    const input = {
      manifest_path: manifest,
      script_index: 0,
      source_map: { path: map, url: fixture.sourceMap.url },
      generated_position: { line: 1, column: 0 },
    };
    const overflow = await call("trace_web_source_location", input);
    expect(parseMcpToolError(overflow).error).toMatchObject({
      code: "resource_constraint",
      details: {
        reported_limits: {
          boundary: "mcp-response",
          evidence_reference: {
            kind: "retained-evidence",
            evidence_id: evidence.evidence_id,
          },
          continuation: {
            name: "inspect_analysis_view",
            arguments: {
              view: { kind: "source-location", collection: "matches" },
            },
          },
        },
      },
    });
    await unlink(map);
    const source = {
      kind: "retained-evidence",
      evidence_id: evidence.evidence_id,
    };
    const page = await call("inspect_analysis_view", {
      source,
      view: {
        kind: "source-location",
        collection: "matches",
        offset: 0,
        limit: 1,
      },
    });
    expect(page.isError).not.toBe(true);
    expect(page.structuredContent).toMatchObject({
      normalized_result: {
        items: [
          {
            match_index: 0,
            source_index: 0,
            original_position: { line: 1, column: 0 },
          },
        ],
        coverage: { total: 1, exhausted: true },
      },
    });
    const text = await call("inspect_analysis_view", {
      source,
      view: {
        kind: "source-location",
        collection: "source-text",
        match_index: 0,
        offset: 0,
        limit: 8,
      },
    });
    expect(text.isError).not.toBe(true);
    expect(text.structuredContent).toMatchObject({
      normalized_result: { item: { text: "original" } },
    });
    const exportPath = join(root, "session-complete.json");
    expect(
      (await call("export_evidence_bundle", { path: exportPath })).isError,
    ).not.toBe(true);
    await expectRetainedSourceMap(
      exportPath,
      evidence.evidence_id,
      fixture.sourceMap.file.sha256,
    );
    const emptyMap = '{"version":3,"sources":[],"names":[],"mappings":""}';
    await writeFile(map, emptyMap);
    const empty = await call("trace_web_source_location", {
      ...input,
      detail: "summary",
    });
    expect(empty.isError).not.toBe(true);
    expect(empty.structuredContent).toMatchObject({
      normalized_result: {
        summary: { match_count: 0, matches: [] },
        coverage: { status: "empty", total: 0, exhausted: true },
      },
    });
  },
);
