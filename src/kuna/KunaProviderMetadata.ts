import type { AnalysisOperation } from "../ports/AnalysisProvider.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";

export const KUNA_PROVIDER_IDENTITY = Object.freeze({
  id: KUNA_PROVIDER_ID,
  name: "Kuna",
  version: null,
});

export const KUNA_OPERATIONS = Object.freeze([
  "list_documents",
  "list_procedures",
  "search_procedures",
  "list_strings",
  "search_strings",
  "read_bytes",
  "procedure_address",
  "address_name",
  "procedure_pseudo_code",
  "procedure_assembly",
  "analyze_function",
  "procedure_callers",
  "procedure_callees",
  "xrefs",
] as const satisfies readonly Exclude<AnalysisOperation, "health">[]);
