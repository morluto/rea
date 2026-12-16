import { evidenceResult } from "../support/mcp/toolResult.js";
import { parseMetadata } from "../fixtures/il2cpp/report.js";
import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { desktopSummarySchema } from "../../src/domain/analysisView/desktopApplicationView.js";
import { analysisRefusalRemediation } from "../../src/domain/analysisRefusal.js";
import { nativeStructureLimit } from "../../src/domain/native/nativeStructureBudget.js";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  realpath,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readEvidenceBundle } from "../../src/application/EvidenceBundleFiles.js";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { analysisViewResultSchema } from "../../src/domain/analysisView/analysisViewResult.js";
import { il2cppMetadataSummaryViewResultSchema } from "../../src/domain/analysisView/summarySchemas/il2cppMetadataSummarySchema.js";
import { createEvidence, parseEvidence } from "../../src/domain/evidence.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
} from "../../src/domain/evidenceBundle.js";
import { jsonObjectSchema } from "../../src/domain/jsonValue.js";
import { il2cppMetadataSchema } from "../../src/domain/il2cpp/il2cppMetadata.js";
import { createEmptyIl2cppMetadataFixture } from "../../src/domain/il2cpp/il2cppMetadata.fixture.js";
import {
  createIl2cppMetadataFixture,
  createLinkedIl2cppMetadataFixture,
  FIXTURE_IMAGES,
  FIXTURE_METHODS,
  FIXTURE_TYPES,
} from "../fixtures/il2cpp/metadata.js";
import {
  createElfFixture,
  createIl2cppBinaryFixture,
  createIl2cppDyldBindFixture,
  createIl2cppRegistrationTailFixture,
  createUniversalFixture,
  createSplitPointerPeFixture,
  FIXTURE_BINARY_BASE,
  FIXTURE_METHOD_ADDRESSES,
  FIXTURE_RETURN_TYPE_NAME,
} from "../fixtures/il2cpp/binary.js";
import {
  connectLocalToolsMcp,
  lazyLocalToolsMcp,
} from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const sharedMcp = lazyLocalToolsMcp();

it("PE structure budget refuses linked metadata through MCP and recovers at the header size", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-pe-structure-");
  const path = join(root, "global-metadata.dat");
  const binaryPath = join(root, "GameAssembly.dll");
  const binary = createSplitPointerPeFixture();
  await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
  await writeFile(binaryPath, binary);
  const { client, call } = await sharedMcp();
  const parameters = { path, binary_path: binaryPath, detail: "complete" };
  const original = parseMetadata(
    (await call("inspect_il2cpp_metadata", parameters)).structuredContent,
  );
  expect(original.binary?.artifact).toMatchObject({
    path: binaryPath,
    bytes: binary.length,
    sha256: createHash("sha256").update(binary).digest("hex"),
  });
  expect(original.method_addresses[0]).toMatchObject({
    state: "code",
    address: "0x100000200",
    rva: "0x200",
  });
  const { error } = parseMcpToolError(
    await call("inspect_il2cpp_metadata", {
      ...parameters,
      max_structure_bytes: 64,
    }),
  );
  expect(error).toMatchObject({
    code: "resource_constraint",
    details: {
      limit: { parameter: "max_structure_bytes", effective_value: 64 },
      refusal: {
        kind: "adjustable_budget",
        operation: "inspect_il2cpp_metadata",
        control: "max_structure_bytes",
      },
    },
  });
  expect(error.remediation.action).toBe(
    analysisRefusalRemediation({
      kind: "adjustable_budget",
      operation: "inspect_il2cpp_metadata",
      budget: nativeStructureLimit(64),
    }),
  );
  const recovered = parseMetadata(
    (
      await call("inspect_il2cpp_metadata", {
        ...parameters,
        max_structure_bytes: 240,
      })
    ).structuredContent,
  );
  expect(recovered.binary?.artifact).toEqual(original.binary?.artifact);
  expect(recovered.method_addresses).toEqual(original.method_addresses);
  await client.ping();
});

const inspectMetadataWithBinaryArguments = (
  path: string,
  binaryPath: string,
) => ["inspect-il2cpp-metadata", path, "--binary", binaryPath, "--json"];

const parseMetadataSummary = (value: unknown) =>
  il2cppMetadataSummaryViewResultSchema.parse(
    parseEvidence(value).normalized_result,
  );

cliTest(
  "returns a v108 header inventory in CLI and MCP refusal evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-v108-cli-");
    const path = join(root, "global-metadata.dat");
    const strings = Buffer.from("Player\0");
    const bytes = Buffer.alloc(500 + strings.length);
    bytes.writeUInt32LE(0xfab11baf, 0);
    bytes.writeInt32LE(108, 4);
    for (let index = 0; index < 41; index++) {
      bytes.writeInt32LE(
        500 + (index > 2 ? strings.length : 0),
        8 + index * 12,
      );
      bytes.writeInt32LE(index === 2 ? strings.length : 0, 12 + index * 12);
      bytes.writeInt32LE(index === 2 ? strings.length : 0, 16 + index * 12);
    }
    strings.copy(bytes, 500);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-il2cpp-metadata", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        partial_observation: {
          normalized_result: {
            artifact: {
              path,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
            version_108_partial_inventory: {
              coverage: "header-and-bounded-string-sample-only",
              strings: { sample: [{ value: "Player" }] },
            },
          },
        },
      },
    });
    const { client, call } = await sharedMcp();
    const response = await call("inspect_il2cpp_metadata", { path });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "unsupported_target",
      details: {
        partial_observation: {
          kind: "retained-evidence",
          evidence_id: expect.any(String),
        },
      },
    });
    await client.ping();
  },
);

cliTest(
  "rejects out-of-range module image references through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-module-image-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "GameAssembly.dylib");
    await writeFile(
      path,
      createLinkedIl2cppMetadataFixture({ version: 39 }).bytes,
    );
    await writeFile(binaryPath, createIl2cppBinaryFixture());
    const produced = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--binary",
        binaryPath,
        "--detail",
        "complete",
        "--json",
      ],
    });
    expect(produced.exitCode, produced.stderr).toBe(0);
    const original = parseMetadata(produced.json);
    expect(original.binary!.code_gen_modules.length).toBeGreaterThan(0);
    const { call } = await sharedMcp();
    for (const image of [
      0,
      original.images.length - 1,
      -1,
      original.images.length,
    ]) {
      const report = structuredClone(original);
      report.binary!.code_gen_modules[0]!.image = image;
      const evidence = createEvidence(
        { path, format: "file", sha256: report.artifact.sha256 },
        { id: "il2cpp-metadata", name: "IL2CPP", version: "1" },
        {
          operation: "inspect_il2cpp_metadata",
          parameters: { path },
          result: report,
        },
      );
      const request = {
        source: { kind: "inline", evidence },
        view: { kind: "il2cpp-metadata", collection: "code_gen_modules" },
      };
      const query = join(root, `image-${image}.json`);
      await writeFile(query, JSON.stringify(request));
      const result = await cli.run({
        arguments: ["inspect-analysis-view", query, "--json"],
      });
      const mcp = await call("inspect_analysis_view", request);
      if (image >= 0 && image < original.images.length) {
        expect(result.exitCode, result.stderr).toBe(0);
        expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
      } else {
        const error = {
          code: "invalid_request",
          details: {
            issues: [
              {
                path: [
                  "source",
                  "normalized_result",
                  "binary",
                  "code_gen_modules",
                  0,
                  "image",
                ],
                reason: image < 0 ? "out_of_range" : "invalid_value",
              },
            ],
          },
        };
        expect(result.exitCode, `image ${image}`).toBe(1);
        expect(result.json).toMatchObject(error);
        expect(parseMcpToolError(mcp).error).toMatchObject(error);
      }
    }
  },
);

cliTest(
  "rejects impossible imported metadata owners through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-owner-view-");
    const path = join(root, "metadata.dat");
    const report = createEmptyIl2cppMetadataFixture();
    const type = {
      name: "Type",
      namespace: "",
      method_start: -1,
      method_count: 0,
      nested_type_start: -1,
      nested_type_count: 0,
      declaring_type: -1,
    };
    report.types = [type, { ...type, name: "Nested", declaring_type: 0 }];
    report.methods = [{ name: "Run", declaring_type: 0 }];
    const { call } = await sharedMcp();
    for (const scenario of [
      "valid",
      "self",
      "cycle",
      "type-range",
      "method-range",
    ] as const) {
      const value = structuredClone(report);
      if (scenario === "self") value.types[0]!.declaring_type = 0;
      if (scenario === "cycle") value.types[0]!.declaring_type = 1;
      if (scenario === "type-range") value.types[1]!.declaring_type = 999;
      if (scenario === "method-range") value.methods[0]!.declaring_type = 999;
      const evidence = createEvidence(
        { path, format: "file", sha256: value.artifact.sha256 },
        { id: "il2cpp-metadata", name: "IL2CPP", version: "1" },
        {
          operation: "inspect_il2cpp_metadata",
          parameters: { path },
          result: value,
        },
      );
      const request = {
        source: { kind: "inline", evidence },
        view: { kind: "il2cpp-metadata", collection: "methods" },
      };
      const query = join(root, `${scenario}.json`);
      await writeFile(query, JSON.stringify(request));
      const cliResult = await cli.run({
        arguments: ["inspect-analysis-view", query, "--json"],
      });
      const mcp = await call("inspect_analysis_view", request);
      if (scenario === "valid") {
        expect(cliResult.exitCode, cliResult.stderr).toBe(0);
        expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
      } else {
        const owner = {
          self: ["types", 0],
          cycle: ["types", expect.any(Number)],
          "type-range": ["types", 1],
          "method-range": ["methods", 0],
        }[scenario];
        const error = {
          code: "invalid_request",
          details: {
            issues: [
              {
                path: [
                  "source",
                  "normalized_result",
                  ...owner,
                  "declaring_type",
                ],
                reason: "invalid_value",
              },
            ],
          },
        };
        expect(cliResult.exitCode, scenario).toBe(1);
        expect(cliResult.json).toMatchObject(error);
        expect(parseMcpToolError(mcp).error).toMatchObject(error);
      }
    }
  },
);

cliTest(
  "validates generic-container extents before returning CLI or MCP metadata",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-container-extents-");
    const { call } = await sharedMcp();
    for (const count of [0, 1, 300]) {
      const { bytes } = createIl2cppMetadataFixture({
        wide: { fillerTypes: 0, genericContainers: count, parameters: 0 },
      });
      const path = join(root, `valid-${count}.dat`);
      await writeFile(path, bytes);
      const output = await cli.run({
        arguments: ["inspect-il2cpp-metadata", path, "--json"],
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const report = parseMetadata(output.json);
      expect(report.index_widths.generic_container).toBe(count > 255 ? 2 : 1);
      const response = await call("inspect_il2cpp_metadata", {
        path,
        detail: "complete",
      });
      expect(response.isError).not.toBe(true);
      expect(parseMetadata(response.structuredContent)).toEqual(report);
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
    }
    for (const [records, declaredCount, declaredBytes] of [
      [0, 1, 0],
      [0, 300, 0],
      [1, 1, 1],
      [1, 0, 16],
    ] as const) {
      const fixture = createIl2cppMetadataFixture({
        wide: { fillerTypes: 0, genericContainers: records, parameters: 0 },
      });
      fixture.bytes.writeInt32LE(
        declaredCount,
        fixture.header("genericContainers", "count"),
      );
      fixture.bytes.writeInt32LE(
        declaredBytes,
        fixture.header("genericContainers", "size"),
      );
      const path = join(root, `invalid-${declaredCount}-${declaredBytes}.dat`);
      await writeFile(path, fixture.bytes);
      const output = await cli.run({
        arguments: ["inspect-il2cpp-metadata", path, "--json"],
      });
      expect(output.exitCode).toBe(1);
      const expected = {
        code: "unsupported_target",
        details: {
          operation: "inspect_il2cpp_metadata",
          path,
          failure_kind: "malformed",
          format: "il2cpp-metadata",
          reason: expect.stringContaining("record-size-mismatch"),
        },
      };
      expect(output.json).toMatchObject(expected);
      const response = await call("inspect_il2cpp_metadata", {
        path,
        detail: "complete",
      });
      expect(response.isError).toBe(true);
      expect(parseMcpToolError(response).error).toMatchObject(expected);
      expect(Buffer.compare(await readFile(path), fixture.bytes)).toBe(0);
    }
  },
);

cliTest(
  "returns identical complete inventories through CLI and MCP and pages a retained summary after removal",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-metadata-");
    const path = join(root, "global-metadata.dat");
    const { bytes } = createIl2cppMetadataFixture({
      typeIndexWidth: 2,
      propertiesAndEvents: true,
    });
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: ["inspect-il2cpp-metadata", path, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract("inspect_il2cpp_metadata").outputSchema.parse(
      result.json,
    );
    const report = il2cppMetadataSchema.parse(evidence.normalized_result);
    expect(report.magic).toBe(bytes.readUInt32LE(0));
    expect(report.artifact).toEqual({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
    expect(report.images).toEqual(FIXTURE_IMAGES);
    expect(report.types).toEqual(FIXTURE_TYPES);
    expect(report.methods).toEqual(FIXTURE_METHODS);
    expect(evidence.parameters).toEqual({ path });

    const { client, call } = await sharedMcp();
    const complete = await call("inspect_il2cpp_metadata", {
      path,
      detail: "complete",
    });
    expect(complete.isError, JSON.stringify(complete)).not.toBe(true);
    expect(parseEvidence(complete.structuredContent).normalized_result).toEqual(
      report,
    );

    // The default keeps complete Evidence while returning a compact receipt.
    const omitted = await call("inspect_il2cpp_metadata", { path });
    expect(omitted.isError, JSON.stringify(omitted)).not.toBe(true);
    expect(
      parseMetadataSummary(omitted.structuredContent).summary.counts.methods,
    ).toBe(FIXTURE_METHODS.length);
    const summarized = await call("inspect_il2cpp_metadata", {
      path,
      detail: "summary",
    });
    expect(summarized.isError, JSON.stringify(summarized)).not.toBe(true);
    const view = parseMetadataSummary(summarized.structuredContent);
    expect(view.summary.magic).toBe(report.magic);
    expect(view.summary.counts).toEqual({
      sections: 31,
      images: 2,
      types: 4,
      methods: 5,
      nested_types: 1,
      fields: 2,
      properties: 3,
      events: 2,
      parameters: 1,
      string_literals: 2,
      code_gen_modules: null,
      method_addresses: null,
      method_address_states: null,
      return_types: null,
      field_types: null,
      parameter_types: null,
      generic_method_instances: null,
      generic_method_instance_states: null,
      generic_method_issues: null,
    });
    expect(view.summary).not.toHaveProperty("sections");
    expect(view.summary.binary).toBeNull();
    expect(view.summary.index_widths).toEqual(report.index_widths);

    // Pages come from retained Evidence, not the file.
    await unlink(path);
    for (const collection of [
      "sections",
      "images",
      "types",
      "methods",
      "fields",
      "properties",
      "events",
      "parameters",
      "string_literals",
    ] as const) {
      const rows: unknown[] = [];
      let offset = 0;
      do {
        const page = await call("inspect_analysis_view", {
          source: {
            kind: "retained-evidence",
            evidence_id: view.parent_evidence_id,
          },
          view: { kind: "il2cpp-metadata", collection, offset, limit: 2 },
        });
        const projected = evidenceResult(page, analysisViewResultSchema);
        if (projected.kind !== "il2cpp-metadata")
          throw new Error("Wrong IL2CPP page kind");
        expect(projected.counts).toEqual(view.summary.counts);
        rows.push(...projected.items);
        offset = projected.coverage.next_offset ?? report[collection].length;
      } while (offset < report[collection].length);
      expect(rows).toEqual(
        report[collection].map((row, index) => ({ index, ...row })),
      );
    }
    await client.ping();
  },
);

cliTest(
  "distinguishes unsupported versions from corrupt metadata through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-metadata-fail-");
    const { client, call } = await sharedMcp();
    const fixture = createIl2cppMetadataFixture();
    const unsupported = Buffer.from(fixture.bytes);
    unsupported.writeInt32LE(26, 4);
    const corrupt = Buffer.from(fixture.bytes);
    corrupt.writeInt32LE(
      fixture.section("typeDefinitions").offset + 4,
      fixture.header("images", "offset"),
    );
    for (const [name, bytes, expected] of [
      [
        "v26.dat",
        unsupported,
        {
          code: "unsupported_target",
          details: { operation: "inspect_il2cpp_metadata" },
          message: expect.stringContaining("unsupported-version"),
        },
      ],
      [
        "overlap.dat",
        corrupt,
        {
          code: "unsupported_target",
          details: {
            operation: "inspect_il2cpp_metadata",
            failure_kind: "malformed",
            format: "il2cpp-metadata",
            reason: expect.stringContaining("section-overlap"),
          },
        },
      ],
    ] as const) {
      const path = join(root, name);
      await writeFile(path, bytes);
      const result = await cli.run({
        arguments: ["inspect-il2cpp-metadata", path, "--json"],
      });
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject(expected);
      const response = await call("inspect_il2cpp_metadata", { path });
      expect(parseMcpToolError(response).error).toMatchObject(expected);
    }
    await client.ping();
  },
);

cliTest(
  "reports a recognized IL2CPP magic with an incomplete version as corrupt truncation through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-prefix-fail-");
    const { client, call } = await connectLocalToolsMcp();

    const path = join(root, "incomplete-version.dat");
    const bytes = Buffer.from([0xaf, 0x1b, 0xb1, 0xfa, 37, 0, 0]);
    await writeFile(path, bytes);

    const expected = {
      code: "unsupported_target",
      details: {
        operation: "inspect_il2cpp_metadata",
        path,
        failure_kind: "truncated",
        format: "il2cpp-metadata",
        reason: expect.stringContaining("truncated-header"),
        partial_observation: {
          normalized_result: {
            artifact: {
              path,
              bytes: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
            inventory_status: "not-returned-as-complete",
          },
        },
      },
    };
    const result = await cli.run({
      arguments: ["inspect-il2cpp-metadata", path, "--json"],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject(expected);

    const response = await call("inspect_il2cpp_metadata", { path });
    const projected = parseMcpToolError(response).error;
    expect(projected).toMatchObject({
      ...expected,
      details: {
        ...expected.details,
        partial_observation: {
          kind: "retained-evidence",
          evidence_id: expect.any(String),
        },
      },
    });
    const reference = projected.details?.partial_observation as {
      evidence_id: string;
    };
    const bundle = parseEvidenceBundle(
      toolContract("get_evidence_bundle").outputSchema.parse(
        (await call("get_evidence_bundle", { detail: "complete" }))
          .structuredContent,
      ).result,
    );
    expect(
      bundle.records.find(
        ({ evidence_id }) => evidence_id === reference.evidence_id,
      ),
    ).toMatchObject(expected.details.partial_observation);
    await client.ping();
  },
);

const metadataPageReader =
  (
    call: Awaited<ReturnType<typeof connectLocalToolsMcp>>["call"],
    context: { parentId: string; sha256: string },
  ) =>
  async (view: Record<string, unknown>) => {
    const result = await call("inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: context.parentId },
      view: { kind: "il2cpp-metadata", ...view },
    });
    expect(result.isError).not.toBe(true);
    const evidence = parseEvidence(result.structuredContent);
    expect(evidence.evidence_links).toContain(context.parentId);
    const payload = analysisViewResultSchema.parse(evidence.normalized_result);
    if (payload.kind !== "il2cpp-metadata")
      throw new Error("Wrong collection response");
    expect(payload.artifact.sha256).toBe(context.sha256);
    return payload;
  };

const assertRetainedNativeSelections = async (
  selected: ReturnType<typeof metadataPageReader>,
  binaryPath: string,
  binaryBytes: Buffer,
) => {
  expect(
    await selected({
      collection: "code_gen_modules",
      image_indices: [0],
      fields: ["image"],
      limit: 1,
    }),
  ).toMatchObject({
    items: [{ index: 0, image: 0 }],
    coverage: { total: 1, exhausted: true },
  });
  const native = await selected({
    collection: "method_addresses",
    addresses: ["0x0000000100000200", "0x100000220"],
    states: ["code"],
    fields: ["rva"],
    offset: 1,
    limit: 1,
  });
  expect(native).toMatchObject({
    items: [{ index: 2, rva: "0x220" }],
    binary_source: {
      artifact: {
        path: binaryPath,
        sha256: createHash("sha256").update(binaryBytes).digest("hex"),
      },
    },
    coverage: { total: 2, exhausted: true },
  });
};

it("queries compact retained metadata through the real SDK with exact row identities and fields", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-sdk-selection-");
  const path = join(root, "global-metadata.dat");
  const fixture = createLinkedIl2cppMetadataFixture({ version: 31 });
  await writeFile(path, fixture.bytes);
  const binaryPath = join(root, "GameAssembly.dylib");
  const binaryBytes = createIl2cppBinaryFixture();
  await writeFile(binaryPath, binaryBytes);
  const { client, call } = await sharedMcp();
  const directory = await call("inspect_desktop_application", { path: root });
  const directoryView = analysisViewResultSchema.parse(
    parseEvidence(directory.structuredContent).normalized_result,
  );
  if (directoryView.kind !== "summary")
    throw new Error("Expected a directory summary");
  const probe = desktopSummarySchema
    .parse(directoryView.summary)
    .next_probe_groups.find(
      (group) => group.operation === "inspect_il2cpp_metadata",
    )?.example;
  if (probe === undefined)
    throw new Error("Missing IL2CPP metadata next operation");
  expect(probe.path).toBe(await realpath(path));
  const response = await call(probe.operation, {
    path: probe.path,
    binary_path: binaryPath,
  });
  expect(response.isError).not.toBe(true);
  const overview = parseMetadataSummary(response.structuredContent);
  expect(overview.summary.counts).toMatchObject({
    sections: 31,
    images: 2,
    types: 4,
    methods: 5,
    nested_types: 1,
  });
  expect(overview.summary).not.toHaveProperty("sections");
  expect(overview.summary).not.toHaveProperty("methods");
  await Promise.all([unlink(path), unlink(binaryPath)]);
  const source = {
    kind: "retained-evidence",
    evidence_id: overview.parent_evidence_id,
  };
  const selected = metadataPageReader(call, {
    parentId: overview.parent_evidence_id,
    sha256: createHash("sha256").update(fixture.bytes).digest("hex"),
  });
  expect(
    (
      await selected({
        collection: "sections",
        names: ["methods"],
        fields: ["count"],
      })
    ).items,
  ).toEqual([{ index: 5, count: null }]);
  expect(
    (
      await selected({
        collection: "types",
        indices: [3, 0, 3, 999],
        fields: ["namespace"],
      })
    ).items,
  ).toEqual([
    { index: 0, namespace: "Game" },
    { index: 3, namespace: "System" },
  ]);
  expect(
    (
      await selected({
        collection: "types",
        image_indices: [0],
        namespaces: ["Game"],
        names: ["Player"],
        fields: ["name"],
      })
    ).items,
  ).toEqual([{ index: 0, name: "Player" }]);
  const methods = {
    collection: "methods",
    declaring_types: [0, 1],
    names: [".ctor", "Add"],
    fields: ["name", "declaring_type"],
  };
  expect((await selected(methods)).items).toEqual([
    { index: 0, name: ".ctor", declaring_type: 0 },
    { index: 2, name: "Add", declaring_type: 1 },
  ]);
  expect(await selected({ ...methods, offset: 1, limit: 1 })).toMatchObject({
    items: [{ index: 2, name: "Add", declaring_type: 1 }],
    coverage: { total: 2, exhausted: true, next_offset: null },
  });
  expect(
    await selected({
      collection: "parameters",
      method_indices: [2, 2, 99],
      fields: ["name", "method"],
    }),
  ).toMatchObject({
    items: [{ index: 0, name: "amount", method: 2 }],
    coverage: { total: 1, exhausted: true },
  });
  expect(
    await selected({
      collection: "parameters",
      method_indices: [],
      fields: [],
    }),
  ).toMatchObject({ items: [], coverage: { total: 0, exhausted: true } });
  expect(
    (await selected({ collection: "methods", indices: [2, 0], fields: [] }))
      .items,
  ).toEqual([{ index: 0 }, { index: 2 }]);
  expect(await selected({ collection: "types", indices: [] })).toMatchObject({
    items: [],
    coverage: { total: 0, exhausted: true },
  });
  await assertRetainedNativeSelections(selected, binaryPath, binaryBytes);
  const invalid = await call("inspect_analysis_view", {
    source,
    view: {
      kind: "il2cpp-metadata",
      collection: "methods",
      fields: ["namespace"],
    },
  });
  expect(parseMcpToolError(invalid).error.code).toBe("invalid_request");
  await client.ping();
});

it("imports historical metadata Evidence with unavailable member collections without inventing empty results", async () => {
  const root = await createTestTempDirectory("rea-il2cpp-history-"),
    path = join(root, "global-metadata.dat");
  await writeFile(path, createIl2cppMetadataFixture({ version: 29 }).bytes);
  const { call } = await connectLocalToolsMcp();
  const fresh = await call("inspect_il2cpp_metadata", {
    path,
    detail: "complete",
  });
  expect(fresh.isError, JSON.stringify(fresh)).not.toBe(true);
  const original = parseEvidence(fresh.structuredContent),
    legacy = jsonObjectSchema.parse(original.normalized_result);
  for (const key of [
    "fields",
    "properties",
    "events",
    "parameters",
    "string_literals",
  ])
    delete legacy[key];
  const historical = createEvidence(
    {
      path,
      sha256: fileIdentity(original.subject).sha256,
      format: "file",
    },
    original.provider,
    {
      operation: "inspect_il2cpp_metadata",
      parameters: { path },
      result: legacy,
      limitations: original.limitations,
      locations: original.locations,
    },
  );
  const bundle = join(root, "historical.json");
  await writeFile(bundle, JSON.stringify(createEvidenceBundle([historical])));
  await unlink(path);
  const imported = await call("import_evidence_bundle", { path: bundle });
  expect(imported.isError, JSON.stringify(imported)).not.toBe(true);
  const source = {
    kind: "retained-evidence",
    evidence_id: historical.evidence_id,
  };
  const summary = await call("inspect_analysis_view", {
    source,
    view: { kind: "summary" },
  });
  expect(summary.isError, JSON.stringify(summary)).not.toBe(true);
  expect(
    parseEvidence(summary.structuredContent).normalized_result,
  ).toMatchObject({
    summary: { counts: { methods: 5, fields: null, parameters: null } },
    unknowns: expect.arrayContaining([
      expect.stringContaining("did not collect parameters"),
      expect.stringContaining("did not collect fields"),
    ]),
  });
  const types = await call("inspect_analysis_view", {
    source,
    view: {
      kind: "il2cpp-metadata",
      collection: "types",
      indices: [0],
      fields: ["name"],
    },
  });
  expect(types.isError).not.toBe(true);
  expect(
    parseEvidence(types.structuredContent).normalized_result,
  ).toMatchObject({ items: [{ index: 0, name: "Player" }] });
  const unavailable = await call("inspect_analysis_view", {
    source,
    view: { kind: "il2cpp-metadata", collection: "parameters" },
  });
  expect(parseMcpToolError(unavailable).error.code).toBe("invalid_request");
});

cliTest(
  "exports complete metadata Evidence for compact CLI delivery and portable selected reads",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-cli-export-");
    const path = join(root, "global-metadata.dat");
    const bundle = join(root, "evidence.json");
    const refused = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        join(root, "must-not-be-read"),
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
    await writeFile(path, createIl2cppMetadataFixture().bytes);
    const args = [
      "inspect-il2cpp-metadata",
      path,
      "--detail",
      "summary",
      "--evidence_output",
      bundle,
      "--json",
    ];
    const result = await cli.run({ arguments: args });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.json).toMatchObject({
      evidence_bundle: { path: bundle, bytes: expect.any(Number) },
      summary: { normalized_result: { kind: "summary" } },
    });
    const before = await readFile(bundle);
    const overwrite = await cli.run({ arguments: args });
    expect(overwrite.exitCode).toBe(1);
    expect(Buffer.compare(await readFile(bundle), before)).toBe(0);
    const saved = await readEvidenceBundle(bundle);
    if (!saved.ok) throw saved.error;
    const evidence = saved.value.records[0];
    if (evidence === undefined)
      throw new Error("Missing exported source Evidence");
    expect(overwrite.json).toMatchObject({
      details: { partial_observation: { evidence_id: evidence.evidence_id } },
    });
    expect(
      il2cppMetadataSchema.parse(evidence.normalized_result).methods,
    ).toEqual(FIXTURE_METHODS);
    await unlink(path);
    const query = join(root, "query.json");
    await writeFile(
      query,
      JSON.stringify({
        source: { kind: "inline", evidence },
        view: {
          kind: "il2cpp-metadata",
          collection: "methods",
          indices: [2, 0],
          fields: ["name"],
        },
      }),
    );
    const selected = await cli.run({
      arguments: ["inspect-analysis-view", query, "--json"],
    });
    expect(selected.exitCode, selected.stderr).toBe(0);
    expect(parseEvidence(selected.json).normalized_result).toMatchObject({
      items: [
        { index: 0, name: ".ctor" },
        { index: 2, name: "Add" },
      ],
      parent_evidence_id: evidence.evidence_id,
    });
  },
);

cliTest.skipIf(process.platform === "win32")(
  "exports and reads Evidence at the filesystem-selected symlink-parent path",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-export-path-");
    const path = join(root, "global-metadata.dat");
    await writeFile(path, createIl2cppMetadataFixture().bytes);
    const actual = join(root, "actual");
    await mkdir(join(actual, "nested"), { recursive: true });
    await symlink(join(actual, "nested"), join(root, "link"));
    const decoy = join(root, "evidence.json");
    await writeFile(decoy, "unrelated caller data");
    const selected = `${root}/link/../evidence.json`;
    const result = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--detail",
        "summary",
        "--evidence_output",
        selected,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.json).toMatchObject({ evidence_bundle: { path: selected } });
    expect(await readFile(decoy, "utf8")).toBe("unrelated caller data");
    const saved = await readEvidenceBundle(selected);
    if (!saved.ok) throw saved.error;
    expect(
      JSON.parse(await readFile(join(actual, "evidence.json"), "utf8")),
    ).toEqual(saved.value);
    const read = await cli.run({
      arguments: [
        "inspect-evidence-bundle",
        JSON.stringify({ path: selected, detail: "summary" }),
        "--json",
      ],
    });
    expect(read.exitCode, read.stderr).toBe(0);
    expect(read.stdout).toContain(saved.value.records[0]?.evidence_id);
  },
);

cliTest(
  "links method addresses from a selected binary slice through CLI and MCP pages",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-binary-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "GameAssembly.dylib");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    await writeFile(
      binaryPath,
      createUniversalFixture([
        { cpu: 0x0100000c, bytes: createIl2cppBinaryFixture() },
      ]),
    );
    const expected = FIXTURE_METHOD_ADDRESSES.map((address) =>
      typeof address !== "bigint"
        ? { state: address, address: null, rva: null }
        : {
            state: "code",
            address: `0x${address.toString(16)}`,
            rva: `0x${(address - FIXTURE_BINARY_BASE).toString(16)}`,
          },
    );
    const result = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--binary",
        binaryPath,
        "--architecture",
        "arm64",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = parseMetadata(result.json);
    expect(report.method_addresses).toEqual(expected);
    expect(report.return_types.map((row) => row.name)).toEqual(
      Array.from({ length: 5 }, () => FIXTURE_RETURN_TYPE_NAME),
    );
    expect(report.binary).toMatchObject({
      format: "macho",
      architecture: "arm64",
      image_base: "0x100000000",
    });

    const { client, call } = await sharedMcp();
    const missing = await call("inspect_il2cpp_metadata", {
      path,
      binary_path: binaryPath,
    });
    expect(parseMcpToolError(missing).error).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["binary_architecture"],
            message: expect.stringContaining("select one architecture"),
          },
        ],
      },
    });
    const summarized = await call("inspect_il2cpp_metadata", {
      path,
      binary_path: binaryPath,
      binary_architecture: "arm64",
      detail: "summary",
    });
    expect(summarized.isError, JSON.stringify(summarized)).not.toBe(true);
    const view = parseMetadataSummary(summarized.structuredContent);
    expect(view.summary.counts.method_addresses).toBe(5);
    expect(view.summary.counts.method_address_states).toEqual({
      code: 4,
      no_body: 1,
      unknown: 0,
    });
    const page = await call("inspect_analysis_view", {
      source: {
        kind: "retained-evidence",
        evidence_id: view.parent_evidence_id,
      },
      view: {
        kind: "il2cpp-metadata",
        collection: "method_addresses",
        offset: 2,
      },
    });
    const projected = analysisViewResultSchema.parse(
      parseEvidence(page.structuredContent).normalized_result,
    );
    if (projected.kind !== "il2cpp-metadata")
      throw new Error("Wrong IL2CPP page kind");
    expect(projected.items).toEqual(
      expected.slice(2).map((row, offset) => ({ index: offset + 2, ...row })),
    );
    await client.ping();
  },
);

cliTest(
  "names the input at fault in a metadata and binary pair through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-pair-fault-");
    const { client, call } = await sharedMcp();
    const linked = createLinkedIl2cppMetadataFixture();
    const corruptMetadata = Buffer.from(linked.bytes);
    corruptMetadata.writeInt32LE(
      linked.section("typeDefinitions").offset + 4,
      linked.header("images", "offset"),
    );
    const truncatedSlice = createUniversalFixture([
      { cpu: 0x0100000c, bytes: createIl2cppBinaryFixture() },
    ]);
    // The lone slice keeps its Mach-O magic but declares only 8 bytes.
    truncatedSlice.writeUInt32BE(8, 8 + 12);
    // Methods 0 and 1 share an image; a version 31 token is at offset 24.
    const tokenPair = createLinkedIl2cppMetadataFixture({ version: 31 });
    const tokenAt = (method: number) =>
      tokenPair.record("methods", method) + 24;
    const duplicateToken = Buffer.from(tokenPair.bytes);
    duplicateToken.writeUInt32LE(
      duplicateToken.readUInt32LE(tokenAt(0)),
      tokenAt(1),
    );
    // A valid MethodDef row past the binary module's 3 method pointers.
    const tokenBeyondModule = Buffer.from(tokenPair.bytes);
    tokenBeyondModule.writeUInt32LE(0x06000004, tokenAt(0));
    const pairConflict =
      (reason: string) =>
      (
        path: string,
        binaryPath: string,
        binaryField: string,
        binaryRecoveryField: string,
      ) => ({
        code: "input_conflict",
        remediation: {
          action: expect.stringContaining(`(path, ${binaryRecoveryField})`),
        },
        details: {
          failure_kind: "conflict",
          path,
          reason: expect.stringContaining(`${reason}:`),
          // Both inputs, each by this adapter's spelling of its field.
          inputs: [
            { field: "path", path },
            { field: binaryField, path: binaryPath },
          ],
        },
      });
    for (const [name, metadata, binary, expected] of [
      [
        "metadata",
        corruptMetadata,
        createIl2cppBinaryFixture(),
        (path: string) => ({
          code: "unsupported_target",
          details: {
            path,
            failure_kind: "malformed",
            format: "il2cpp-metadata",
            reason: expect.stringContaining("section-overlap"),
          },
        }),
      ],
      [
        "binary",
        linked.bytes,
        truncatedSlice,
        (_: string, binaryPath: string) => ({
          code: "unsupported_target",
          details: {
            path: binaryPath,
            failure_kind: "truncated",
            format: "macho",
          },
        }),
      ],
      [
        "pair",
        linked.bytes,
        createIl2cppBinaryFixture({ codeRegistration: false }),
        // Both files parse but do not agree: neither is blamed, both
        // selecting fields are listed in each adapter's spelling.
        pairConflict("code-registration-not-found"),
      ],
      [
        // The reused row is the metadata's own fault, whatever the binary.
        "duplicate-token",
        duplicateToken,
        createIl2cppBinaryFixture(),
        (path: string) => ({
          code: "unsupported_target",
          details: {
            path,
            failure_kind: "malformed",
            format: "il2cpp-metadata",
            reason: expect.stringMatching(/^invalid-method-definition-token:/u),
          },
        }),
      ],
      [
        // A well-formed row only this binary's module cannot hold.
        "token-beyond-module",
        tokenBeyondModule,
        createIl2cppBinaryFixture(),
        pairConflict("invalid-method-token"),
      ],
    ] as const) {
      const path = join(root, `${name}-global-metadata.dat`);
      const binaryPath = join(root, `${name}-GameAssembly.dylib`);
      await writeFile(path, metadata);
      await writeFile(binaryPath, binary);
      // Only the universal binary takes an architecture selection.
      const universal = binary === truncatedSlice;
      const result = await cli.run({
        arguments: [
          "inspect-il2cpp-metadata",
          path,
          "--binary",
          binaryPath,
          ...(universal ? ["--architecture", "arm64"] : []),
          "--json",
        ],
      });
      expect(result.exitCode, name).toBe(1);
      expect(result.json, name).toMatchObject(
        expected(path, binaryPath, "binary", "--binary"),
      );
      const response = await call("inspect_il2cpp_metadata", {
        path,
        binary_path: binaryPath,
        ...(universal ? { binary_architecture: "arm64" } : {}),
      });
      expect(parseMcpToolError(response).error, name).toMatchObject(
        expected(path, binaryPath, "binary_path", "binary_path"),
      );
    }
    await client.ping();
  },
);

cliTest(
  "keeps a dyld-bound method slot unresolved through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-dyld-bind-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "GameAssembly.dylib");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    await writeFile(binaryPath, createIl2cppDyldBindFixture(0n));

    const result = await cli.run({
      arguments: inspectMetadataWithBinaryArguments(path, binaryPath),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = parseMetadata(result.json);
    expect(report.method_addresses[1]).toEqual({
      state: "unknown",
      address: null,
      rva: null,
    });
    expect(report.method_addresses[4]).toEqual({
      state: "no-body",
      address: null,
      rva: null,
    });

    const { client, call } = await sharedMcp();
    const response = await call("inspect_il2cpp_metadata", {
      path,
      binary_path: binaryPath,
      detail: "complete",
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    expect(parseMetadata(response.structuredContent).method_addresses).toEqual(
      report.method_addresses,
    );
    await client.ping();
  },
);

cliTest(
  "retains unknown dyld-bound type names and source identity through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-type-bind-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "GameAssembly.dylib");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    const inspect = async (bytes: Buffer) => {
      await writeFile(binaryPath, bytes);
      const output = await cli.run({
        arguments: inspectMetadataWithBinaryArguments(path, binaryPath),
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const report = parseMetadata(output.json);
      expect(report.binary?.artifact).toEqual({
        path: binaryPath,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      });
      expect(Buffer.compare(await readFile(binaryPath), bytes)).toBe(0);
      return report;
    };
    const control = await inspect(createIl2cppBinaryFixture());
    expect(control.return_types[0]?.name).toBe(FIXTURE_RETURN_TYPE_NAME);
    const { client, call } = await sharedMcp();
    for (const raw of [
      0n,
      FIXTURE_BINARY_BASE + 0x980n,
      FIXTURE_BINARY_BASE + 0x9b0n,
    ]) {
      const report = await inspect(createIl2cppDyldBindFixture(raw, 0x900));
      for (const collection of [
        "return_types",
        "field_types",
        "parameter_types",
      ] as const)
        expect(report[collection]).toEqual(
          control[collection].map((row) =>
            row.type === 0 ? { ...row, name: null } : row,
          ),
        );
      expect(report.methods).toEqual(control.methods);
      expect(report.method_addresses).toEqual(control.method_addresses);
      expect(report.limitations).toContainEqual(
        expect.stringContaining("unresolved type-table slot"),
      );
      // One transport round trip covers the nullable name contract; all stored
      // placeholder variants above cross the real CLI workflow.
      if (raw === 0n) {
        const response = await call("inspect_il2cpp_metadata", {
          path,
          binary_path: binaryPath,
          detail: "complete",
        });
        expect(response.isError, JSON.stringify(response)).not.toBe(true);
        expect(parseMetadata(response.structuredContent)).toEqual(report);
      }
    }
    await client.ping();
  },
);

cliTest(
  "links ABI count padding and declared zero-fill registration tails through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-il2cpp-registration-layout-",
    );
    const path = join(root, "global-metadata.dat");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    const { client, call } = await sharedMcp();
    for (const tailBytes of [0, 8, 16] as const) {
      const bytes = createIl2cppRegistrationTailFixture(tailBytes);
      bytes.fill(0xff, 0x604, 0x608);
      const binaryPath = join(root, `registration-${tailBytes}.dylib`);
      await writeFile(binaryPath, bytes);
      const output = await cli.run({
        arguments: inspectMetadataWithBinaryArguments(path, binaryPath),
      });
      expect(output.exitCode, output.stderr).toBe(0);
      const report = parseMetadata(output.json);
      expect(report.binary).toMatchObject({
        code_gen_modules_field: "0x100000600",
        types_field: "0x100000fb0",
        types_count: 4,
        artifact: {
          path: binaryPath,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
      });
      expect(report.return_types.map((row) => row.name)).toEqual(
        Array.from({ length: 5 }, () => FIXTURE_RETURN_TYPE_NAME),
      );
      expect(report.method_addresses.map((row) => row.state)).toEqual([
        "code",
        "code",
        "code",
        "code",
        "no-body",
      ]);
      if (tailBytes === 16) {
        const response = await call("inspect_il2cpp_metadata", {
          path,
          binary_path: binaryPath,
          detail: "complete",
        });
        expect(response.isError, JSON.stringify(response)).not.toBe(true);
        expect(parseMetadata(response.structuredContent)).toEqual(report);
      }
      expect(Buffer.compare(await readFile(binaryPath), bytes)).toBe(0);
    }
    await client.ping();
  },
);

cliTest(
  "keeps nested IL2CPP generic arguments on their declaring type components",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-nested-generics-");
    const cases = [
      {
        name: "top-level",
        metadata: createLinkedIl2cppMetadataFixture(),
        binary: createIl2cppBinaryFixture(),
        expected: "System.Größe<int>[]",
      },
      {
        name: "nested-own-parameter",
        metadata: createLinkedIl2cppMetadataFixture({
          typeNames: { 0: "Outer`1", 1: "Inner`2" },
          typeNamespaces: { 0: "Game", 1: "" },
          genericTypeArgumentCounts: { 0: 1, 1: 2 },
        }),
        binary: createIl2cppBinaryFixture({
          genericDefinitionTypeIndex: 1,
          genericArgumentTypeIndices: [3, 3],
        }),
        expected: "Game.Outer<int>+Inner<int>[]",
      },
      {
        name: "nested-inherited-only",
        metadata: createLinkedIl2cppMetadataFixture({
          typeNames: { 0: "Outer`1", 1: "Leaf`1" },
          typeNamespaces: { 0: "Game", 1: "" },
          genericTypeArgumentCounts: { 0: 1, 1: 1 },
        }),
        binary: createIl2cppBinaryFixture({
          genericDefinitionTypeIndex: 1,
          genericArgumentTypeIndices: [3],
        }),
        expected: "Game.Outer<int>+Leaf[]",
      },
    ] as const;
    const { client, call } = await sharedMcp();
    for (const entry of cases) {
      const path = join(root, `${entry.name}.dat`);
      const binaryPath = join(root, `${entry.name}.dylib`);
      await writeFile(path, entry.metadata.bytes);
      await writeFile(binaryPath, entry.binary);
      const cliResult = await cli.run({
        arguments: inspectMetadataWithBinaryArguments(path, binaryPath),
      });
      expect(cliResult.exitCode, cliResult.stderr).toBe(0);
      const cliReport = parseMetadata(cliResult.json);
      expect(cliReport.return_types[0]?.name).toBe(entry.expected);
      expect(
        cliReport.field_types.some((row) => row.name === entry.expected),
      ).toBe(true);
      expect(
        cliReport.parameter_types.some((row) => row.name === entry.expected),
      ).toBe(true);

      const response = await call("inspect_il2cpp_metadata", {
        path,
        binary_path: binaryPath,
        detail: "complete",
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const mcpReport = parseMetadata(response.structuredContent);
      expect(mcpReport.return_types[0]?.name).toBe(entry.expected);
      expect(
        mcpReport.field_types.some((row) => row.name === entry.expected),
      ).toBe(true);
      expect(
        mcpReport.parameter_types.some((row) => row.name === entry.expected),
      ).toBe(true);
    }
    await client.ping();
  },
);

cliTest(
  "marks a module array found through an x86-64 instruction as derived",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-inlined-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "GameAssembly.so");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    await writeFile(
      binaryPath,
      createElfFixture(
        createIl2cppBinaryFixture({
          codeRegistration: false,
          codeReference: true,
        }),
        { machine: 62 },
      ),
    );
    const result = await cli.run({
      arguments: inspectMetadataWithBinaryArguments(path, binaryPath),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = parseMetadata(result.json);
    expect(report.binary?.code_gen_modules_field).toBeNull();
    expect(
      report.limitations.some((line) =>
        line.includes("static CodeRegistration pair was not resolved"),
      ),
    ).toBe(true);
  },
);

cliTest(
  "writes Ghidra function seeds for a linked ELF and refuses to overwrite them",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-seeds-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "libil2cpp.so");
    const seeds = join(root, "seeds.tsv");
    const shifted = join(root, "shifted.tsv");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    await writeFile(binaryPath, createElfFixture(createIl2cppBinaryFixture()));
    const run = (output: string, extra: readonly string[] = []) =>
      cli.run({
        arguments: [
          "inspect-il2cpp-metadata",
          path,
          "--binary",
          binaryPath,
          "--ghidra-seeds",
          output,
          ...extra,
          "--json",
        ],
      });

    const linked = await run(seeds);
    expect(linked.exitCode, linked.stderr).toBe(0);
    const linkedFacts = il2cppMetadataSchema.parse(
      parseEvidence(linked.json).normalized_result,
    );
    // This ELF is linked at the fixture base, so Ghidra keeps that base.
    expect(await readFile(seeds, "utf8")).toBe(
      [
        "0x100000200\tfunction\tGame.Player$$.ctor",
        "0x100000210\tfunction\tGame.Player$$Update",
        "0x100000220\tfunction\tGame.Player.Slot$$Add",
        "0x100000230\tfunction\tSystem.Größe$$.ctor",
        `# metadata_sha256 ${linkedFacts.artifact.sha256}`,
        `# binary_sha256 ${linkedFacts.binary!.artifact.sha256}`,
        "# link_base 0x100000000",
        "# seed_base 0x100000000",
        "",
      ].join("\n"),
    );

    const moved = await run(shifted, ["--seed-base", "0x100000"]);
    expect(moved.exitCode, moved.stderr).toBe(0);
    expect((await readFile(shifted, "utf8")).split("\n")[0]).toBe(
      "0x100200\tfunction\tGame.Player$$.ctor",
    );

    await writeFile(seeds, "kept\n");
    const again = await run(seeds);
    expect(again.exitCode).not.toBe(0);
    expect(again.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["ghidra_seeds"],
            message: expect.stringContaining("already exists"),
          },
        ],
      },
    });
    expect(await readFile(seeds, "utf8")).toBe("kept\n");

    const unlinked = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--ghidra-seeds",
        join(root, "unlinked.tsv"),
        "--json",
      ],
    });
    expect(unlinked.exitCode).not.toBe(0);
    expect(unlinked.json).toMatchObject({
      code: "invalid_request",
      details: {
        issues: [
          {
            path: ["ghidra_seeds"],
            message:
              "Ghidra seed output links method addresses in binary_path.",
          },
        ],
      },
    });
  },
);

for (const version of [24, 31] as const)
  cliTest(
    `seeds version ${version} generic method instances and preserves CLI/MCP agreement`,
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-il2cpp-generic-");
      const path = join(root, "global-metadata.dat");
      const binaryPath = join(root, "libil2cpp.so");
      const seeds = join(root, "seeds.tsv");
      await writeFile(
        path,
        createIl2cppMetadataFixture({ version, genericOwners: true }).bytes,
      );
      await writeFile(
        binaryPath,
        createElfFixture(
          createIl2cppBinaryFixture({
            legacyGenericClass: version === 24,
            genericMethods: version === 24 ? { modulesOffset: 120 } : {},
          }),
        ),
      );
      const linked = await cli.run({
        arguments: [
          "inspect-il2cpp-metadata",
          path,
          "--binary",
          binaryPath,
          "--generic-instances",
          "--ghidra-seeds",
          seeds,
          "--json",
        ],
      });
      expect(linked.exitCode, linked.stderr).toBe(0);
      const { call } = await connectLocalToolsMcp();
      const response = await call("inspect_il2cpp_metadata", {
        path,
        binary_path: binaryPath,
        generic_instances: true,
        detail: "complete",
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      expect(parseCliMetadata(response.structuredContent)).toEqual(
        parseCliMetadata(linked.json),
      );
      const written = await readFile(seeds, "utf8");
      expect(written.slice(0, written.indexOf("# metadata_sha256"))).toBe(
        [
          "0x100000200\tfunction\tGame.Player$$.ctor",
          "0x100000210\tfunction\tGame.Player$$Update",
          "0x100000220\tfunction\tGame.Player.Slot$$Add",
          "0x100000230\tfunction\tSystem.Größe$$.ctor",
          "0x100000240\tfunction\tSystem.Größe<int>$$.ctor",
          "# folded 0x100000200 Game.Player$$.ctor also Game.Player.Slot$$Add<Größe<int>,_int>",
          "",
        ].join("\n"),
      );

      const unlinked = await cli.run({
        arguments: [
          "inspect-il2cpp-metadata",
          path,
          "--generic-instances",
          "--json",
        ],
      });
      expect(unlinked.exitCode).not.toBe(0);
      expect(unlinked.json).toMatchObject({
        code: "invalid_request",
        details: { issues: [{ path: ["genericInstances"] }] },
      });
    },
  );

cliTest(
  "keeps IL2CPP rank-one arrays distinct from vectors in CLI type rows",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-array-kind-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "GameAssembly.dylib");
    await writeFile(
      path,
      createLinkedIl2cppMetadataFixture({ version: 31 }).bytes,
    );

    const makeBinary = (kind: "vector" | "array", rank = 1) => {
      const bytes = createIl2cppBinaryFixture();
      // Type record 0 is the returned type; slot 3 is the fixture's `int`.
      const typeRecord = 0x980;
      const intType = FIXTURE_BINARY_BASE + 0x9b0n;
      if (kind === "vector") {
        bytes.writeBigUInt64LE(intType, typeRecord);
        return bytes;
      }
      // ARRAY points to Il2CppArrayType: element pointer, then rank byte.
      const arrayType = 0xb00;
      bytes.writeBigUInt64LE(
        FIXTURE_BINARY_BASE + BigInt(arrayType),
        typeRecord,
      );
      bytes.writeUInt32LE(0x14 << 16, typeRecord + 8);
      bytes.writeBigUInt64LE(intType, arrayType);
      bytes.writeUInt8(rank, arrayType + 8);
      return bytes;
    };

    const inspect = async (binary: Buffer) => {
      await writeFile(binaryPath, binary);
      const result = await cli.run({
        arguments: inspectMetadataWithBinaryArguments(path, binaryPath),
      });
      return result;
    };

    const vector = await inspect(makeBinary("vector"));
    expect(vector.exitCode, vector.stderr).toBe(0);
    const vectorType = parseMetadata(vector.json).return_types[0];
    expect(vectorType?.name).toBe("int[]");

    const rankOne = await inspect(makeBinary("array", 1));
    expect(rankOne.exitCode, rankOne.stderr).toBe(0);
    const rankOneType = parseMetadata(rankOne.json).return_types[0];
    expect(rankOneType?.name).toBe("int[*]");
    expect(rankOneType?.type).toBe(vectorType?.type);

    const rankTwo = await inspect(makeBinary("array", 2));
    expect(rankTwo.exitCode, rankTwo.stderr).toBe(0);
    expect(parseMetadata(rankTwo.json).return_types[0]?.name).toBe("int[,]");

    const malformed = await inspect(makeBinary("array", 0));
    expect(malformed.exitCode).not.toBe(0);
    expect(JSON.stringify(malformed.json)).toContain("array rank is zero");
  },
);

cliTest.skipIf(process.platform === "win32")(
  "refuses a Ghidra seed path below a regular file as caller input",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-seeds-parent-");
    const path = join(root, "global-metadata.dat");
    const binaryPath = join(root, "libil2cpp.so");
    const parent = join(root, "regular-file");
    await writeFile(path, createLinkedIl2cppMetadataFixture().bytes);
    await writeFile(binaryPath, createElfFixture(createIl2cppBinaryFixture()));
    await writeFile(parent, "unchanged");
    const result = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--binary",
        binaryPath,
        "--ghidra-seeds",
        join(parent, "seeds.tsv"),
        "--json",
      ],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      details: {
        issues: [
          {
            path: ["ghidra_seeds"],
            message: expect.stringContaining("not a directory"),
          },
        ],
      },
    });
    expect(await readFile(parent, "utf8")).toBe("unchanged");
  },
);

cliTest(
  "preserves unreadable and recorded-invalid generic method identities through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-method-identity-");
    const path = join(root, "global-metadata.dat");
    await writeFile(
      path,
      createIl2cppMetadataFixture({ version: 31, genericOwners: true }).bytes,
    );
    const { call } = await sharedMcp();
    for (const entry of [
      {
        name: "unreadable",
        options: { methodSpecs: 0xffffffffffffffffn },
        methods: [null, null, null],
      },
      {
        name: "recorded-negative",
        options: { firstSpecMethod: -1 },
        methods: [-1, 2, 4],
      },
    ] as const) {
      const binaryPath = join(root, entry.name + ".so");
      await writeFile(
        binaryPath,
        createElfFixture(
          createIl2cppBinaryFixture({ genericMethods: entry.options }),
        ),
      );
      const result = await cli.run({
        arguments: [
          "inspect-il2cpp-metadata",
          path,
          "--binary",
          binaryPath,
          "--generic-instances",
          "--json",
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(
        parseMetadata(result.json).generic_method_instances?.map(
          (row) => row.method,
        ),
      ).toEqual(entry.methods);
      const response = await call("inspect_il2cpp_metadata", {
        path,
        binary_path: binaryPath,
        generic_instances: true,
        detail: "complete",
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      expect(
        parseMetadata(response.structuredContent).generic_method_instances?.map(
          (row) => row.method,
        ),
      ).toEqual(entry.methods);
    }
  },
);

cliTest(
  "projects per-call IL2CPP budget refusals with adapter flags and recovers on retry through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-il2cpp-budget-cli-mcp-");
    const path = join(root, "global-metadata.dat");
    const { bytes } = createIl2cppMetadataFixture();
    await writeFile(path, bytes);

    const fileRefused = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--max-file-bytes",
        "16",
        "--json",
      ],
    });
    expect(fileRefused.exitCode).toBe(1);
    expect(fileRefused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          cli_flag: "--max-file-bytes",
          effective_value: 16,
          required_value: bytes.length,
          unit: "bytes",
          minimum: 1,
          maximum: 256 * 1024 * 1024,
          default_value: 256 * 1024 * 1024,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_il2cpp_metadata",
          control: "max_file_bytes",
        },
      },
      remediation: {
        action: expect.stringContaining("--max-file-bytes"),
      },
    });

    const outputRefused = await cli.run({
      arguments: [
        "inspect-il2cpp-metadata",
        path,
        "--max-output-bytes",
        "256",
        "--json",
      ],
    });
    expect(outputRefused.exitCode).toBe(1);
    expect(outputRefused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_output_bytes",
          cli_flag: "--max-output-bytes",
          effective_value: 256,
          unit: "bytes",
          minimum: 1,
          maximum: 64 * 1024 * 1024,
          default_value: 64 * 1024 * 1024,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_il2cpp_metadata",
          control: "max_output_bytes",
        },
      },
      remediation: {
        action: expect.stringContaining("--max-output-bytes"),
      },
    });

    const { call } = await sharedMcp();
    const mcpRefused = await call("inspect_il2cpp_metadata", {
      path,
      detail: "complete",
      max_file_bytes: 16,
    });
    expect(mcpRefused.isError).toBe(true);
    const mcpError = parseMcpToolError(mcpRefused).error;
    expect(mcpError).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          effective_value: 16,
          required_value: bytes.length,
          unit: "bytes",
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_il2cpp_metadata",
          control: "max_file_bytes",
        },
      },
    });
    expect(
      (mcpError.details as { limit?: Record<string, unknown> } | undefined)
        ?.limit,
    ).not.toHaveProperty("cli_flag");

    const mcpRecovered = await call("inspect_il2cpp_metadata", {
      path,
      detail: "complete",
      max_file_bytes: bytes.length,
    });
    expect(mcpRecovered.isError, JSON.stringify(mcpRecovered.content)).not.toBe(
      true,
    );
    expect(parseEvidence(mcpRecovered.structuredContent).parameters).toEqual({
      path,
      max_file_bytes: bytes.length,
    });
  },
);
