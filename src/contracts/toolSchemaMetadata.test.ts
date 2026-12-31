import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  analysisSettingDefinition,
  analysisSettingIds,
} from "../domain/analysisSettingDefinitions.js";
import { artifactReaderLimitsInputSchema } from "../domain/artifactReaderLimits.js";
import { JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS } from "../domain/javascript/javascriptSemanticPrecision.js";
import { JAVASCRIPT_APPLICATION_CONTRACT } from "./javascript/javascriptApplicationContract.js";
import { ADVERTISED_INPUT_SCHEMA_MAX_BYTES } from "./advertisedDialect.js";
import { ANALYSIS_SETTINGS_TOOL_CONTRACTS } from "./analysisSettingsContracts.js";
import { APPLICATION_TOOL_CONTRACTS } from "./applicationToolContracts.js";
import { ARTIFACT_TOOL_CONTRACTS } from "./artifactToolContracts.js";
import { BROWSER_TOOL_CONTRACTS } from "./browserToolContracts.js";
import { compactAdvertisedInputSchema } from "./compactInputSchema.js";
import { ENHANCED_TOOL_CONTRACTS } from "./enhancedToolContracts.js";
import { COMPARE_SOURCE_TO_BUNDLE_TOOL_CONTRACT } from "./sourceToBundleToolContract.js";
import { ELECTRON_TOOL_CONTRACTS } from "./javascript/electronToolContracts.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import {
  advertisedInputJsonSchema,
  hasGuaranteedObjectOutputRoot,
  omitAdvertisedOutputJsonSchema,
  toolInputSchemaWithMetadata,
  toolOutputSchemaWithMetadata,
} from "./toolSchemaMetadata.js";

it("exposes the same semantic precision keys and defaults for captured and local scripts", () => {
  const bundle = BROWSER_TOOL_CONTRACTS.find(
    ({ name }) => name === "analyze_web_bundle",
  );
  if (bundle === undefined) throw new Error("Missing web bundle contract");
  for (const contract of [bundle, JAVASCRIPT_APPLICATION_CONTRACT]) {
    const { schema } = compactAdvertisedInputSchema(
      advertisedInputJsonSchema(contract),
      ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
    );
    for (const [key, value] of Object.entries(
      JAVASCRIPT_SEMANTIC_PRECISION_DEFAULTS,
    ))
      expect(schema, contract.name).toHaveProperty(
        "properties.semantic_precision.description",
        expect.stringContaining(`${key} ${String(value)}`),
      );
  }
});

it.each(["inspect_artifact", "extract_artifact"])(
  "names the accepted artifact limit keys in the compact %s input",
  (name) => {
    const tool = ARTIFACT_TOOL_CONTRACTS.find(
      (contract) => contract.name === name,
    );
    if (tool === undefined) throw new Error(`Missing ${name} contract`);
    const { schema } = compactAdvertisedInputSchema(
      advertisedInputJsonSchema(tool),
      ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
    );
    for (const key of Object.keys(artifactReaderLimitsInputSchema.shape))
      expect(schema).toHaveProperty(
        "properties.artifact_limits.description",
        expect.stringMatching(new RegExp(`\\b${key}\\b`, "u")),
      );
  },
);

it("keeps target selection guidance on the schemas that accept those selectors", () => {
  const page = BROWSER_TOOL_CONTRACTS.find(
    ({ name }) => name === "inspect_web_page",
  );
  const native = OFFICIAL_TOOL_CONTRACTS.find(
    ({ name }) => name === "inspect_native_instruction",
  );
  if (page === undefined || native === undefined)
    throw new Error("Missing contract fixture");
  const input = advertisedInputJsonSchema(page);
  expect(input).toHaveProperty(
    "properties.target_id.description",
    expect.stringContaining("CDP target"),
  );
  expect(input).toHaveProperty(
    "properties.cdp_endpoint.description",
    expect.stringContaining("loopback"),
  );
  expect(advertisedInputJsonSchema(native)).toHaveProperty(
    "properties.document.description",
    expect.stringContaining("provider document"),
  );
  const unrelated = advertisedInputJsonSchema({
    ...page,
    examples: [],
    inputSchema: z.strictObject({
      target_id: z.string().min(1),
      cdp_endpoint: z.string(),
      document: z.string().optional(),
    }),
  });
  for (const field of ["target_id", "cdp_endpoint", "document"])
    expect(unrelated).not.toHaveProperty(["properties", field, "description"]);
});

it("describes the Objective-C class name filter on its own contract", () => {
  const classes = ENHANCED_TOOL_CONTRACTS.find(
    ({ name }) => name === "get_objc_classes",
  );
  if (classes === undefined)
    throw new Error("Missing class discovery contract");
  const input = advertisedInputJsonSchema(classes);
  expect(input).toHaveProperty(
    "properties.pattern.description",
    expect.stringMatching(/case-sensitive literal substring/i),
  );
  expect(input).toHaveProperty("properties.pattern.default", "");
  const other = advertisedInputJsonSchema({
    ...classes,
    examples: [],
    inputSchema: z.strictObject({ pattern: z.string() }),
  });
  expect(other).not.toHaveProperty("properties.pattern.description");
});

it("describes an exclusion as a recorded rule on a source-relative path", () => {
  const fields = expect.objectContaining({
    path: expect.objectContaining({
      description: expect.stringMatching(/source-relative POSIX path/i),
    }),
    pattern: expect.objectContaining({
      description: expect.stringMatching(/rule that excluded/i),
    }),
  });
  const rule = expect.objectContaining({ properties: fields });
  const entry = expect.objectContaining({
    items: expect.objectContaining({ oneOf: expect.arrayContaining([rule]) }),
  });
  const graph = expect.objectContaining({
    properties: expect.objectContaining({ exclusions: entry }),
  });
  expect(
    advertisedInputJsonSchema(COMPARE_SOURCE_TO_BUNDLE_TOOL_CONTRACT),
  ).toHaveProperty(
    "properties.reference.anyOf",
    expect.arrayContaining([graph]),
  );
});

const objectContract = ELECTRON_TOOL_CONTRACTS.find(
  ({ name }) => name === "analyze_javascript_application",
);
const unionObjectContract = APPLICATION_TOOL_CONTRACTS.find(
  ({ name }) => name === "guided_workflows",
);
if (objectContract === undefined || unionObjectContract === undefined)
  throw new Error("Missing expected contract fixtures");

it("shares one advertised wrapper and projection per contract across registrations", () => {
  const contract = objectContract;
  const options = { target: "draft-2020-12" } as const;

  const firstInput = toolInputSchemaWithMetadata(contract);
  const secondInput = toolInputSchemaWithMetadata(contract);
  expect(secondInput).toBe(firstInput);
  expect(secondInput["~standard"].jsonSchema.input(options)).toBe(
    firstInput["~standard"].jsonSchema.input(options),
  );

  const firstOutput = toolOutputSchemaWithMetadata(contract);
  const secondOutput = toolOutputSchemaWithMetadata(contract);
  expect(secondOutput).toBe(firstOutput);
  expect(secondOutput["~standard"].jsonSchema.output(options)).toBe(
    firstOutput["~standard"].jsonSchema.output(options),
  );
});

it("declares an object root only on the advertised output of an object union", () => {
  const contract = unionObjectContract;
  const advertised = toolOutputSchemaWithMetadata(contract)[
    "~standard"
  ].jsonSchema.output({ target: "draft-2020-12" });
  expect(advertised).toMatchObject({ type: "object" });
  expect(advertised).toHaveProperty("oneOf");
  expect(z.toJSONSchema(contract.outputSchema)).not.toHaveProperty("type");
});

it("identifies guaranteed object-root outputs and omits unused output projections safely", () => {
  const nonObjectUnionContract = APPLICATION_TOOL_CONTRACTS.find(
    ({ name }) => name === "search_guidance",
  );
  if (nonObjectUnionContract === undefined)
    throw new Error("Missing expected contract fixtures");

  expect(
    hasGuaranteedObjectOutputRoot(toolOutputSchemaWithMetadata(objectContract)),
  ).toBe(true);
  expect(
    hasGuaranteedObjectOutputRoot(
      toolOutputSchemaWithMetadata(unionObjectContract),
    ),
  ).toBe(true);
  expect(
    hasGuaranteedObjectOutputRoot(
      toolOutputSchemaWithMetadata(nonObjectUnionContract),
    ),
  ).toBe(false);

  const schema = z.strictObject({ ok: z.literal(true) });
  const output = vi.spyOn(schema["~standard"].jsonSchema, "output");
  const omitted = omitAdvertisedOutputJsonSchema(schema);
  expect(
    omitted["~standard"].jsonSchema.output({ target: "draft-2020-12" }),
  ).toEqual({ type: "object" });
  expect(output).not.toHaveBeenCalled();
  expect(omitted["~standard"].validate({ ok: true })).toEqual({
    value: { ok: true },
  });
  expect(omitted["~standard"].validate({ ok: false })).toMatchObject({
    issues: expect.any(Array),
  });
});

it("keeps update_analysis_settings compact advertised input inline under the depth cap", () => {
  const contract = ANALYSIS_SETTINGS_TOOL_CONTRACTS.find(
    ({ name }) => name === "update_analysis_settings",
  );
  if (contract === undefined)
    throw new Error("Missing update_analysis_settings contract");
  const canonical = advertisedInputJsonSchema(contract);
  const compacted = compactAdvertisedInputSchema(
    canonical,
    ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  );
  expect(compacted.presentation).toBe("inline");
  const validate = new Ajv2020({ strict: false }).compile(compacted.schema);
  for (const setting of analysisSettingIds) {
    const { minimum } = analysisSettingDefinition(setting);
    expect(
      validate({ changes: [{ setting, action: "set", value: minimum }] }),
      `set ${setting}`,
    ).toBe(true);
    expect(
      validate({ changes: [{ setting, action: "reset" }] }),
      `reset ${setting}`,
    ).toBe(true);
    expect(
      validate({ changes: [{ setting, action: "set", value: "invalid" }] }),
      `set ${setting} with a string`,
    ).toBe(false);
  }
  expect(
    validate({ changes: [{ setting: "unknown.setting", action: "reset" }] }),
  ).toBe(false);
});
