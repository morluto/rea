import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { IL2CPP_TOOL_CONTRACTS } from "../../../src/contracts/il2cpp/il2cppToolContracts.js";
import { il2cppMetadataSchema } from "../../../src/domain/il2cpp/il2cppMetadata.js";

export const il2cppMetadataOutput = contractNamed(
  IL2CPP_TOOL_CONTRACTS,
  "inspect_il2cpp_metadata",
).outputSchema;

export const parseMetadata = (value: unknown) =>
  il2cppMetadataSchema.parse(
    il2cppMetadataOutput.parse(value).normalized_result,
  );
