import { expect } from "vitest";
import { deflateSync } from "node:zlib";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { lazyLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { pngFromIdat } from "../../fixtures/pngChunk.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createWebScreenshotArtifact } from "../../../src/domain/webScreenshot.js";

const connect = lazyLocalToolsMcp();

cliTest(
  "preserves spatial provenance through CLI, MCP contracts and retained Evidence",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-screenshot-regions-");
    const connected = await connect();
    const artifact = (red: number) =>
      createWebScreenshotArtifact(
        pngFromIdat(
          2,
          1,
          6,
          deflateSync(Buffer.from([0, 0, 0, 0, 255, red, 0, 0, 255])),
        ),
      );
    const input = {
      before: artifact(0),
      after: artifact(24),
      regions: [
        { x: 0, y: 0, width: 1, height: 1 },
        { x: 1, y: 0, width: 1, height: 1 },
      ],
    };
    const advertised = (await connected.client.listTools()).tools.find(
      ({ name }) => name === "compare_web_screenshots",
    );
    if (advertised === undefined) throw new Error("Missing screenshot tool");
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const validateInput = ajv.compile(advertised.inputSchema);
    const validateOutput = ajv.compile(canonicalOutputSchema(advertised.name));
    expect(validateInput(input)).toBe(true);
    const response = await connected.call(advertised.name, input);
    expect(response.isError).not.toBe(true);
    expect(
      validateOutput(response.structuredContent),
      JSON.stringify(validateOutput.errors),
    ).toBe(true);
    const mcp = parseEvidence(response.structuredContent);
    expect(mcp.parameters).toMatchObject({
      regions: input.regions,
      before_artifact_sha256: input.before.sha256,
      after_artifact_sha256: input.after.sha256,
    });
    expect(mcp.normalized_result).toMatchObject({
      changed_bounds: { x: 1, y: 0, width: 1, height: 1 },
      region_diffs: [
        { status: "identical", changed_bounds: null },
        { status: "different", changed_pixels: 1 },
      ],
    });
    const paths = [
      join(root, "before.json"),
      join(root, "after.json"),
      join(root, "regions.json"),
    ] as const;
    await Promise.all(
      paths.map((path, index) =>
        writeFile(
          path,
          JSON.stringify([input.before, input.after, input.regions][index]),
        ),
      ),
    );
    for (const selection of [paths[2], JSON.stringify(input.regions)]) {
      const result = await cli.run({
        arguments: [
          "compare-web-screenshots",
          paths[0],
          paths[1],
          "--regions",
          selection,
          "--json",
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const cliEvidence = parseEvidence(result.json);
      expect(cliEvidence.evidence_id).toBe(mcp.evidence_id);
      expect(cliEvidence.normalized_result).toEqual(mcp.normalized_result);
    }
    const lowBudget = parseMcpToolError(
      await connected.call(advertised.name, {
        ...input,
        max_region_pixel_visits: 1,
      }),
    ).error;
    expect(lowBudget).toMatchObject({
      code: "resource_constraint",
      details: {
        resource: "cpu",
        limit: {
          control_kind: "parameter",
          parameter: "max_region_pixel_visits",
          effective_value: 1,
          required_value: 2,
        },
      },
    });
    const refused = await cli.run({
      arguments: [
        "compare-web-screenshots",
        paths[0],
        paths[1],
        "--regions",
        paths[2],
        "--max-region-pixel-visits",
        "1",
        "--json",
      ],
    });
    expect(refused.json).toMatchObject({
      code: lowBudget.code,
      details: lowBudget.details,
    });
    const selected = parseEvidence(
      (
        await connected.call(advertised.name, {
          ...input,
          max_region_pixel_visits: 2,
        })
      ).structuredContent,
    );
    expect(selected.parameters).toMatchObject({ max_region_pixel_visits: 2 });
    expect(mcp.parameters).not.toHaveProperty("max_region_pixel_visits");
    expect(selected.evidence_id).not.toBe(mcp.evidence_id);
    expect(selected.normalized_result).toEqual(mcp.normalized_result);
    const selectedCli = await cli.run({
      arguments: [
        "compare-web-screenshots",
        paths[0],
        paths[1],
        "--regions",
        paths[2],
        "--max-region-pixel-visits",
        "2",
        "--json",
      ],
    });
    expect(selectedCli.exitCode, selectedCli.stderr).toBe(0);
    expect(parseEvidence(selectedCli.json).evidence_id).toBe(
      selected.evidence_id,
    );

    const other = parseEvidence(
      (
        await connected.call(advertised.name, {
          ...input,
          regions: [input.regions[0]!],
        })
      ).structuredContent,
    );
    expect(other.evidence_id).not.toBe(mcp.evidence_id);
    const empty = parseEvidence(
      (await connected.call(advertised.name, { ...input, regions: [] }))
        .structuredContent,
    );
    expect(empty.parameters).toMatchObject({ regions: [] });
    expect(empty.normalized_result).toMatchObject({ region_diffs: [] });
    const { regions: _regions, ...wholeInput } = input;
    const whole = parseEvidence(
      (await connected.call(advertised.name, wholeInput)).structuredContent,
    );
    expect(whole.parameters).not.toHaveProperty("regions");
    expect(whole.normalized_result).not.toHaveProperty("region_diffs");
    for (const region of [
      { x: -1, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 0, height: 1 },
      { x: 0, y: 0, width: 1, height: 1, extra: true },
    ])
      expect(validateInput({ ...input, regions: [region] })).toBe(false);
    const outOfBounds = [{ x: 2, y: 0, width: 1, height: 1 }];
    const rejected = await connected.call(advertised.name, {
      ...input,
      regions: outOfBounds,
    });
    expect(parseMcpToolError(rejected)).toMatchObject({
      error: {
        code: "invalid_request",
        details: { issues: [{ path: ["regions", 0], reason: "out_of_range" }] },
      },
    });
    const rejectedCli = await cli.run({
      arguments: [
        "compare-web-screenshots",
        paths[0],
        paths[1],
        "--regions",
        JSON.stringify(outOfBounds),
        "--json",
      ],
    });
    expect(rejectedCli.json).toMatchObject({
      code: "invalid_request",
      details: { issues: [{ path: ["regions", 0], reason: "out_of_range" }] },
    });
    const bundle = join(root, "evidence.json");
    expect(
      (await connected.call("export_evidence_bundle", { path: bundle }))
        .isError,
    ).not.toBe(true);
    const retained = JSON.parse(await readFile(bundle, "utf8")) as {
      records: unknown[];
    };
    expect(
      retained.records
        .map(parseEvidence)
        .find(({ evidence_id }) => evidence_id === mcp.evidence_id)
        ?.normalized_result,
    ).toEqual(mcp.normalized_result);
  },
);

cliTest.for([
  {
    count: 65,
    width: 1024,
    height: 1024,
    imageWidth: 1024,
    imageHeight: 1024,
    resource: "cpu",
    boundary: "png-screenshot-regions",
  },
  {
    count: 192,
    width: 1,
    height: 1,
    imageWidth: 8192,
    imageHeight: 2729,
    resource: "memory",
    boundary: "png-screenshot-comparison",
  },
])(
  "reports region $resource admission through CLI and MCP",
  async (
    { count, width, height, imageWidth, imageHeight, resource, boundary },
    { cli },
  ) => {
    const root = await createTestTempDirectory("rea-region-admission-");
    const connected = await connect();
    const artifact = createWebScreenshotArtifact(
      pngFromIdat(imageWidth, imageHeight, 6, deflateSync(Buffer.from([0]))),
    );
    const regions = Array.from({ length: count }, () => ({
      x: 0,
      y: 0,
      width,
      height,
    }));
    const response = await connected.call("compare_web_screenshots", {
      before: artifact,
      after: artifact,
      regions,
    });
    const mcp = parseMcpToolError(response).error;
    expect(mcp).toMatchObject({
      code: "resource_constraint",
      details: { resource, reported_limits: { boundary } },
    });
    const imagePath = join(root, "image.json"),
      regionsPath = join(root, "regions.json");
    await writeFile(imagePath, JSON.stringify(artifact));
    await writeFile(regionsPath, JSON.stringify(regions));
    const result = await cli.run({
      arguments: [
        "compare-web-screenshots",
        imagePath,
        imagePath,
        "--regions",
        regionsPath,
        "--json",
      ],
    });
    expect(result.json).toMatchObject({ code: mcp.code, details: mcp.details });
  },
);
