import { producerSummarySchema } from "../analysisViewBase.js";
import { elfDependenciesSummarySchema } from "../elfDependenciesView.js";

export const elfDependenciesSummaryViewResultSchema = producerSummarySchema(
  "inspect_elf_dependencies",
  elfDependenciesSummarySchema,
);
