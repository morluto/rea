import { expect, it } from "vitest";

import {
  advertiseToolOutput,
  type RecordedOutputAdvertisement,
} from "./advertisedTool.js";
import { COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES } from "./mcpSchemaPresentation.js";

const canonical = {
  type: "object",
  description: "root stays",
  properties: {
    value: { type: "string", description: "nested guidance leaves" },
  },
  required: ["value"],
  additionalProperties: false,
} as const;

const presentation: RecordedOutputAdvertisement = {
  recordedTools: new Set(["search_guidance"]),
  live: { budgetBytes: COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES },
};

it("keeps recorded output intact even after compacting the same schema for a live tool", () => {
  const expected = {
    type: "object",
    description: "root stays",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  };
  expect(advertiseToolOutput(canonical, presentation, "search_guidance")).toBe(
    canonical,
  );
  expect(
    advertiseToolOutput(canonical, presentation, "discover_tools"),
  ).toEqual(expected);
  expect(advertiseToolOutput(canonical, presentation, "search_guidance")).toBe(
    canonical,
  );
  expect(canonical.properties.value.description).toBe("nested guidance leaves");
  expect(advertiseToolOutput({ ...canonical }, presentation)).toEqual(expected);
});
