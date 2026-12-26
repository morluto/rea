import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import { z } from "zod";

import {
  analysisSettingDefinition,
  analysisSettingIds,
} from "../domain/analysisSettingDefinitions.js";
import { ADVERTISED_INPUT_SCHEMA_MAX_BYTES } from "./advertisedDialect.js";
import { ANALYSIS_SETTINGS_TOOL_CONTRACTS } from "./analysisSettingsContracts.js";
import { APPLICATION_TOOL_CONTRACTS } from "./applicationToolContracts.js";
import { BROWSER_TOOL_CONTRACTS } from "./browserToolContracts.js";
import { compactAdvertisedInputSchema } from "./compactInputSchema.js";
import { ELECTRON_TOOL_CONTRACTS } from "./javascript/electronToolContracts.js";
import { OFFICIAL_TOOL_CONTRACTS } from "./officialToolContracts.js";
import {
  advertisedInputJsonSchema,
  hasGuaranteedObjectOutputRoot,
  omitAdvertisedOutputJsonSchema,
  toolInputSchemaWithMetadata,
  toolOutputSchemaWithMetadata,
} from "./toolSchemaMetadata.js";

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

it("shares one advertised wrapper and projection per contract across registrations", () => {
  const contract = ELECTRON_TOOL_CONTRACTS.find(
    ({ name }) => name === "analyze_javascript_application",
  );
  if (contract === undefined) throw new Error("Missing contract fixture");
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
  const contract = APPLICATION_TOOL_CONTRACTS.find(
    ({ name }) => name === "guided_workflows",
  );
  if (contract === undefined) throw new Error("Missing guided_workflows");
  const advertised = toolOutputSchemaWithMetadata(contract)[
    "~standard"
  ].jsonSchema.output({ target: "draft-2020-12" });
  expect(advertised).toMatchObject({ type: "object" });
  expect(advertised).toHaveProperty("oneOf");
  expect(z.toJSONSchema(contract.outputSchema)).not.toHaveProperty("type");
});

it("identifies guaranteed object-root outputs and omits unused output projections safely", async () => {
  const objectContract = ELECTRON_TOOL_CONTRACTS.find(
    ({ name }) => name === "analyze_javascript_application",
  );
  const unionObjectContract = APPLICATION_TOOL_CONTRACTS.find(
    ({ name }) => name === "guided_workflows",
  );
  const nonObjectUnionContract = APPLICATION_TOOL_CONTRACTS.find(
    ({ name }) => name === "search_guidance",
  );
  if (
    objectContract === undefined ||
    unionObjectContract === undefined ||
    nonObjectUnionContract === undefined
  )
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
  const originalOutput = schema["~standard"].jsonSchema.output;
  let calls = 0;
  Object.defineProperty(schema, "~standard", {
    value: {
      ...schema["~standard"],
      jsonSchema: {
        ...schema["~standard"].jsonSchema,
        output: (options: unknown) => {
          calls += 1;
          return originalOutput(options as never);
        },
      },
    },
  });
  const omitted = omitAdvertisedOutputJsonSchema(schema);
  expect(
    omitted["~standard"].jsonSchema.output({ target: "draft-2020-12" }),
  ).toEqual({ type: "object" });
  expect(calls).toBe(0);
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
