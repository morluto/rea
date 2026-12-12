export const BINARY_OVERVIEW_SOURCES = {
  aggregate: "read_binary_inventory_summary",
  document: ["current_document", "list_documents"],
  inventories: ["list_procedures", "list_strings"],
} as const;

/** An overview needs either the aggregate or all required fallback reads. */
export const supportsBinaryOverview = (
  hasOperation: (operation: string) => boolean,
): boolean =>
  hasOperation(BINARY_OVERVIEW_SOURCES.aggregate) ||
  (BINARY_OVERVIEW_SOURCES.document.some(hasOperation) &&
    BINARY_OVERVIEW_SOURCES.inventories.every(hasOperation));
