import { fileIdentity } from "../../fixtures/evidenceSubject.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { createHash } from "node:crypto";
import { readFile, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it as test, onTestFinished } from "vitest";
import { z } from "zod";
import { ANDROID_TOOL_CONTRACTS } from "../../../src/contracts/android/androidToolContracts.js";
import { androidResultSchemas } from "../../../src/domain/android/androidAnalysis.js";
import {
  androidClassSummaryViewResultSchema,
  androidMethodSummaryViewResultSchema,
} from "../../../src/domain/analysisView/summarySchemas/androidSummarySchemas.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createJadxProtocolFixture } from "../../fixtures/android/jadx.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createTestMcp } from "../../support/mcp/mcpFixture.js";

const it = test.skipIf(process.platform === "win32");

const connect = async () => {
  const fixture = await createJadxProtocolFixture();
  const session = createTestBinarySession(() => {
    throw new Error("APK analysis must not acquire a deep binary provider");
  });
  const server = createServer(
    { kind: "session", session },
    {
      androidAnalysis: fixture.provider,
      environment: {
        REA_MCP_TOOL_FAMILIES: "android,application,session",
      },
    },
  );
  const mcp = createTestMcp();
  onTestFinished(async () => {
    await mcp.close();
    await session.close();
  });
  const client = await mcp.connect(server, {
    name: "android-mapping-regression",
    version: "1",
  });
  const inspect = (mapping_path?: string, mapping_limits?: object) =>
    client.callTool({
      name: "inspect_android_class",
      arguments: {
        path: fixture.apk,
        class_name: "fixture.Target",
        ...(mapping_path === undefined ? {} : { mapping_path }),
        ...(mapping_limits === undefined ? {} : { mapping_limits }),
      },
    });
  return { ...fixture, client, inspect, session };
};

const mappingText = (original: string) =>
  [
    "# compiler: R8",
    "# pg_map_id: 7f00",
    `${original} -> fixture.Target:`,
    "    void onCreate(android.os.Bundle) -> onCreate",
    "    void pick(java.lang.String) -> choose",
    "    void pick(int) -> choose",
  ].join("\n");

it("keeps exact class and selected-method facts in summaries with readable complete parents after source removal", async () => {
  const { apk, client, session, launches } = await connect();
  const root = await createTestTempDirectory("rea-android-mapping-summary-");
  const mapping_path = join(root, "mapping.txt");
  await writeFile(mapping_path, mappingText("com.example.Original"));
  const catalog = (await client.listTools()).tools;
  const parents = [];
  for (const name of [
    "inspect_android_class",
    "inspect_android_method",
  ] as const) {
    const definition = catalog.find((tool) => tool.name === name);
    if (definition === undefined) throw new Error(`Missing ${name} schema`);
    const validate = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(canonicalOutputSchema(definition.name));
    const args = {
      path: apk,
      class_name: "fixture.Target",
      mapping_path,
      detail: "summary",
      ...(name === "inspect_android_method"
        ? { method_name: "choose", overload_index: 1 }
        : {}),
    };
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expect(
      validate(response.structuredContent),
      JSON.stringify(validate.errors),
    ).toBe(true);
    const evidence = parseEvidence(response.structuredContent);
    expect(evidence.operation).toBe("inspect_analysis_view");
    expect(evidence.raw_result).toBeNull();
    const result = (
      name === "inspect_android_class"
        ? androidClassSummaryViewResultSchema
        : androidMethodSummaryViewResultSchema
    ).parse(evidence.normalized_result);
    const parent = session.evidenceById(result.parent_evidence_id);
    if (parent === undefined)
      throw new Error("Complete source was not retained");
    expect(parent.operation).toBe(name);
    expect(parent.raw_result).not.toBeNull();
    if (name === "inspect_android_method")
      expect(result.summary).toEqual(parent.normalized_result);
    else {
      const complete = androidResultSchemas.inspect_android_class.parse(
        parent.normalized_result,
      );
      expect(result.summary).toMatchObject({
        class_name: complete.class_name,
        counts: { methods: complete.methods.length },
        mapping: {
          file: complete.mapping?.file,
          records: complete.mapping?.records,
          symbols: complete.mapping?.symbols.length,
        },
      });
      const symbols = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: { kind: "android-class", facet: "mapping-symbols", limit: 512 },
        },
      });
      expect(symbols.isError, JSON.stringify(symbols)).not.toBe(true);
      expect(
        parseEvidence(symbols.structuredContent).normalized_result,
      ).toMatchObject({ items: complete.mapping?.symbols });
    }
    parents.push(parent.evidence_id);
  }
  await unlink(apk);
  await unlink(mapping_path);
  for (const evidence_id of parents) {
    const retained = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id },
        view: { kind: "summary" },
      },
    });
    expect(retained.isError, JSON.stringify(retained)).not.toBe(true);
    expect(parseEvidence(retained.structuredContent).raw_result).toBeNull();
  }
  expect(launches).toHaveLength(1);
});

it("annotates class inspection with a caller-selected mapping and reuses one engine", async () => {
  const { apk, client, inspect, launches } = await connect();
  const root = await createTestTempDirectory("rea-android-mapping-");
  const first = join(root, "first.txt");
  const second = join(root, "second.txt");
  await writeFile(first, mappingText("com.example.Original"));
  await writeFile(
    second,
    [
      '# {"id":"com.android.tools.r8.mapping","version":"2.2"}',
      "com.example.Renamed -> fixture.Target:",
      '    # {"id":"com.android.tools.r8.residualsignature","signature":"()V"}',
      '    # {"id":"sourceFile","fileName":"Renamed.java"}',
      "    # An ordinary comment",
      "    void onCreate(android.os.Bundle) -> onCreate",
      "    void pick(java.lang.String) -> choose",
      "    void pick ( boolean ) -> choose",
      '    # {"id":"com.android.tools.r8.residualsignature","signature":"(I)V"}',
    ].join("\n"),
  );
  const wire = (await client.listTools()).tools.find(
    (tool) => tool.name === "inspect_android_class",
  );
  const contract = ANDROID_TOOL_CONTRACTS.find(
    (candidate) => candidate.name === "inspect_android_class",
  );
  if (wire === undefined || contract === undefined)
    throw new Error("Missing inspect_android_class contract");
  const validateOutput = new Ajv2020({
    strict: false,
    validateFormats: false,
  }).compile(canonicalOutputSchema(wire.name));
  const apkSha256 = createHash("sha256")
    .update(await readFile(apk))
    .digest("hex");
  for (const [path, original, parameterType, reported, malformed] of [
    [
      first,
      "com.example.Original",
      "int",
      { compiler: "R8", pg_map_id: "7f00" },
      [],
    ],
    [
      second,
      "com.example.Renamed",
      "boolean",
      { map_version: "2.2" },
      [{ line: 3, reason: "metadata" }],
    ],
  ] as const) {
    const response = await inspect(path);
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expect(validateOutput(response.structuredContent)).toBe(true);
    const evidence = parseEvidence(
      contract.outputSchema.parse(response.structuredContent),
    );
    expect(evidence.parameters.mapping_path).toBe(path);
    expect(fileIdentity(evidence.subject).sha256).toBe(apkSha256);
    expect(evidence.limitations.join(" ")).toContain("pg_map_id");
    const result = androidResultSchemas.inspect_android_class.parse(
      evidence.normalized_result,
    );
    expect(result.methods.map(({ name }) => name)).toEqual([
      "onCreate",
      "choose",
      "choose",
    ]);
    expect(result.mapping).toMatchObject({
      file: {
        path,
        sha256: createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      },
      reported,
      records: { malformed: malformed.length },
      malformed,
      coverage: { symbols: 4, mapped: 4, ambiguous: 0, unmapped: 0 },
    });
    expect(result.mapping?.symbols[0]?.resolution).toEqual({
      status: "mapped",
      mapped: { name: original },
      verified_by: "class",
    });
    expect(result.mapping?.symbols[3]?.resolution).toMatchObject({
      mapped: { name: "pick", parameter_types: [parameterType] },
    });
    expect(
      evidence.limitations.some((text) => text.includes("malformed records")),
    ).toBe(malformed.length > 0);
  }
  expect(launches).toHaveLength(1);
  await writeFile(second, mappingText("com.example.Updated"));
  const refreshed = await inspect(second);
  expect(refreshed.isError).not.toBe(true);
  const updated = androidResultSchemas.inspect_android_class.parse(
    parseEvidence(contract.outputSchema.parse(refreshed.structuredContent))
      .normalized_result,
  );
  expect(updated.mapping?.symbols[0]?.resolution).toMatchObject({
    status: "mapped",
    mapped: { name: "com.example.Updated" },
  });
  const unannotated = await client.callTool({
    name: "inspect_android_class",
    arguments: { path: apk, class_name: "fixture.Target" },
  });
  expect(unannotated.isError).not.toBe(true);
  expect(
    androidResultSchemas.inspect_android_class.parse(
      parseEvidence(contract.outputSchema.parse(unannotated.structuredContent))
        .normalized_result,
    ).mapping,
  ).toBeUndefined();
  expect(launches).toHaveLength(1);
});

it.each([
  ["missing", "invalid_request", "invalid_value"],
  ["relative", "invalid_request", "invalid_format"],
  ["not UTF-8", "invalid_request", "invalid_format"],
  ["no class records", "invalid_request", "invalid_format"],
  ["over budget", "resource_constraint", undefined],
  ["past the file ceiling", "resource_constraint", undefined],
] as const)(
  "refuses a %s mapping before launching JADX",
  async (scenario, code, reason) => {
    const { inspect, launches } = await connect();
    const root = await createTestTempDirectory("rea-android-mapping-");
    const path = join(root, "mapping.txt");
    if (scenario === "not UTF-8")
      await writeFile(
        path,
        Buffer.concat([Buffer.from("a.B -> a.b:\n# "), Buffer.from([0xff])]),
      );
    if (scenario === "no class records")
      await writeFile(path, "com.example.Unused\n    void unused()\n");
    if (scenario === "over budget" || scenario === "past the file ceiling") {
      await writeFile(path, "");
      const mib = scenario === "over budget" ? 64 : 256;
      await truncate(path, mib * 1024 * 1024 + 1);
    }
    const error = parseMcpToolError(
      await inspect(scenario === "relative" ? "mapping.txt" : path),
    ).error;
    expect(error.code).toBe(code);
    if (scenario === "over budget")
      expect(error.details).toMatchObject({
        limit: {
          control_kind: "parameter",
          parameter: "mapping_limits.file_bytes",
          effective_value: 67_108_864,
          required_value: 67_108_865,
        },
      });
    if (scenario === "past the file ceiling") {
      expect(error.details).not.toHaveProperty("limit");
      expect(error.details).toMatchObject({
        resource: "file-size",
        reported_limits: {
          maximum_bytes: 67_108_864,
          observed_file_bytes: 268_435_457,
        },
        refusal: { kind: "fixed_ceiling", limit: 268_435_456, unit: "bytes" },
      });
    }
    if (reason !== undefined)
      expect(error.details).toMatchObject({
        issues: [{ path: ["mapping_path"], reason }],
      });
    if (scenario === "relative")
      expect(error.details).toMatchObject({
        issues: [
          {
            path: ["mapping_path"],
            reason: "invalid_format",
            expected: "regex",
          },
        ],
      });
    if (scenario === "not UTF-8" || scenario === "no class records")
      expect(JSON.stringify(error)).toContain(
        createHash("sha256")
          .update(await readFile(path))
          .digest("hex"),
      );
    expect(launches).toHaveLength(0);
  },
);

it("applies selected mapping limits to the next call and rejects them without a mapping", async () => {
  const { inspect, launches } = await connect();
  const root = await createTestTempDirectory("rea-android-mapping-limits-");
  const path = join(root, "mapping.txt");
  const text = mappingText("com.example.Original");
  await writeFile(path, text);
  const size = Buffer.byteLength(text);
  expect(
    parseMcpToolError(await inspect(path, { file_bytes: size - 1 })).error,
  ).toMatchObject({
    code: "resource_constraint",
    details: {
      limit: {
        parameter: "mapping_limits.file_bytes",
        effective_value: size - 1,
        required_value: size,
      },
    },
  });
  expect(
    parseMcpToolError(await inspect(undefined, { file_bytes: size })).error,
  ).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["mapping_limits"] }] },
  });
  expect(launches).toHaveLength(0);
  const admitted = await inspect(path, { file_bytes: size });
  expect(admitted.isError, JSON.stringify(admitted)).not.toBe(true);
});
