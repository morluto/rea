/**
 * Operation names of the native observation and inventory families. This
 * module has no imports so that operation registries, including the analysis
 * settings, can name these families without loading their result schemas.
 */
export const NATIVE_PRIMITIVE_OBSERVATION_OPERATIONS = [
  "procedure_address",
  "procedure_callees",
  "procedure_callers",
  "resolve_containing_procedure",
] as const;
export const NATIVE_OBSERVATION_OPERATIONS = [
  ...NATIVE_PRIMITIVE_OBSERVATION_OPERATIONS,
  "get_call_graph",
  "xrefs",
] as const;
export type NativeObservationOperation =
  (typeof NATIVE_OBSERVATION_OPERATIONS)[number];

/** One operation family shared by view projection and response-budget recovery. */
export const isNativeObservationOperation = (
  operation: string,
): operation is NativeObservationOperation =>
  NATIVE_OBSERVATION_OPERATIONS.some((supported) => supported === operation);

export const NATIVE_INVENTORY_OPERATIONS = [
  "list_procedures",
  "search_procedures",
  "list_strings",
  "search_strings",
  "list_names",
] as const;
export type NativeInventoryOperation =
  (typeof NATIVE_INVENTORY_OPERATIONS)[number];

export const isNativeInventoryOperation = (
  operation: string,
): operation is NativeInventoryOperation =>
  NATIVE_INVENTORY_OPERATIONS.some((supported) => supported === operation);
