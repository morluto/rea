import { z } from "zod";
import { functionBodySchema } from "./functionBody.js";
import { nativeByteReadSchema } from "./nativeByteRead.js";
import { nativeInventoryRowsSchemas } from "./nativeInventory.js";
import { containingProcedureResolutionSchema } from "./nativeObservation.js";
import { procedureReferencesSchema } from "./procedureReferences.js";

export interface NativeOperationFactContract<Operation extends string, Fact> {
  readonly operation: Operation;
  readonly subject: string;
  readonly schema: z.ZodType<Fact>;
}

const factContract = <Operation extends string, Schema extends z.ZodType>(
  operation: Operation,
  subject: string,
  schema: Schema,
) => Object.freeze({ operation, subject, schema });

export const listNamesFact = factContract(
  "list_names",
  "name inventory",
  nativeInventoryRowsSchemas.names,
);
export const listProceduresFact = factContract(
  "list_procedures",
  "procedure inventory",
  nativeInventoryRowsSchemas.names,
);
export const exportBodyMetadataSchema = z.strictObject({
  body: functionBodySchema,
  limitations: z.array(z.string()),
});

export const decompileExportInventoryFact = factContract(
  "list_procedures",
  "procedure inventory for decompile export",
  z.array(
    nativeInventoryRowsSchemas.names.element.extend({
      export_body_metadata: exportBodyMetadataSchema.exactOptional(),
    }),
  ),
);

export const searchProceduresFact = factContract(
  "search_procedures",
  "procedure search result",
  nativeInventoryRowsSchemas.names,
);
export const listStringsFact = factContract(
  "list_strings",
  "string inventory",
  nativeInventoryRowsSchemas.strings,
);
export const searchStringsFact = factContract(
  "search_strings",
  "string search result",
  nativeInventoryRowsSchemas.strings,
);
export const resolveContainingProcedureFact = factContract(
  "resolve_containing_procedure",
  "containing-procedure resolution",
  containingProcedureResolutionSchema,
);
export const procedureReferencesFact = factContract(
  "procedure_references",
  "procedure reference result",
  procedureReferencesSchema,
);
export const readBytesFact = factContract(
  "read_bytes",
  "byte read",
  nativeByteReadSchema,
);
