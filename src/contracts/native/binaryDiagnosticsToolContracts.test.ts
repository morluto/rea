import { expect, it } from "vitest";

import { advertisedInputJsonSchema } from "../toolSchemaMetadata.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "./binaryDiagnosticsToolContracts.js";

it("describes firmware MMIO delivery and advertises the explicit detail choices", () => {
  const contract = BINARY_DIAGNOSTICS_TOOL_CONTRACTS.find(
    (candidate) => candidate.name === "inspect_firmware_mmio",
  );
  if (contract === undefined) throw new Error("Missing inspect_firmware_mmio");

  expect(contract.description).toContain(
    "Omitted detail follows the agent result budget when the session retains Evidence and offers inspect_analysis_view",
  );
  expect(contract.description).toContain(
    "Oversized results return a retained summary when it fits and can be retained, or paging instructions",
  );
  expect(contract.description).toContain(
    "detail complete requests the full Evidence inline",
  );
  expect(contract.description).toContain(
    "detail summary retains complete Evidence for inspect_analysis_view kind firmware-mmio",
  );
  expect(advertisedInputJsonSchema(contract).properties).toMatchObject({
    detail: { enum: ["complete", "summary"] },
  });
});
