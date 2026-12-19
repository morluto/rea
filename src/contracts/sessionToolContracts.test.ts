import { expect, it } from "vitest";

import { SESSION_TOOL_CONTRACTS } from "./sessionToolContracts.js";
import { advertisedInputJsonSchema } from "./toolSchemaMetadata.js";

it("describes cluster_artifacts delivery when retained Evidence can and cannot be paged", () => {
  const contract = SESSION_TOOL_CONTRACTS.find(
    (candidate) => candidate.name === "cluster_artifacts",
  );
  if (contract === undefined) throw new Error("Missing cluster_artifacts");

  expect(contract.description).toContain(
    "Omitted detail follows the agent result budget when the session retains Evidence and offers inspect_analysis_view",
  );
  expect(contract.description).toContain(
    "Oversized results return a retained summary when it fits and can be retained, or paging instructions",
  );
  expect(contract.description).toContain(
    "Sessions without retention or paging return complete Evidence within the transport limit",
  );
  expect(contract.description).toContain(
    "detail complete requests the full Evidence inline",
  );
  expect(contract.description).toContain(
    "detail summary retains complete Evidence and returns its inspect_analysis_view summary",
  );

  expect(advertisedInputJsonSchema(contract).properties).toMatchObject({
    detail: { enum: ["complete", "summary"] },
  });
});
