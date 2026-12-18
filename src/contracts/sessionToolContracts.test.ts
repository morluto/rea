import { expect, it } from "vitest";

import { toolContract } from "./toolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("describes cluster_artifacts omitted detail as budgeted delivery", () => {
  const contract = toolContract("cluster_artifacts");
  expect(contract.description).toContain(
    "Omitted detail returns complete Evidence inline when it fits the agent result budget and otherwise the retained summary",
  );
  expect(contract.description).toContain(
    "detail complete requests the full Evidence inline",
  );
  expect(contract.description).toContain(
    "detail summary retains complete Evidence and returns its inspect_analysis_view summary",
  );

  const schema = advertisedInputJsonSchema(contract);
  const properties = schema.properties as
    | Record<string, { description?: string }>
    | undefined;
  const description = properties?.detail?.description ?? "";
  expect(description).toContain(
    "complete Evidence inline when it fits the agent result budget",
  );
  expect(description).toContain("otherwise the retained summary");
});
