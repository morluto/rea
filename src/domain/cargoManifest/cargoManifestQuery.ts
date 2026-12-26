import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { parameterBudgetSchema } from "../parameterBudget.js";
import { CARGO_MANIFEST_BUDGETS } from "./cargoManifest.js";

export const inspectCargoManifestInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to one local Cargo.toml manifest",
  ),
  format: z.literal("cargo-toml").default("cargo-toml"),
  max_file_bytes: parameterBudgetSchema(
    CARGO_MANIFEST_BUDGETS.max_file_bytes,
  ).describe("Maximum manifest bytes read (default 32 MiB, up to 256 MiB)"),
  max_fact_bytes: parameterBudgetSchema(
    CARGO_MANIFEST_BUDGETS.max_fact_bytes,
  ).describe(
    "Maximum retained-fact bytes kept while parsing the manifest (default 32 MiB, up to 256 MiB)",
  ),
});
export type InspectCargoManifestInput = z.output<
  typeof inspectCargoManifestInputSchema
>;
