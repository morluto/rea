import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";

import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

const uint = z.number().int().min(0).max(0xffffffff);
const range = z.strictObject({ offset: uint, bytes: uint });

export const MAX_INSPECT_ERLANG_BEAM_FILE_BYTES = 536870912;
export const MAX_INSPECT_ERLANG_BEAM_CHUNKS = 256;
export const MAX_INSPECT_ERLANG_BEAM_ATOMS = 65536;
export const MAX_INSPECT_ERLANG_BEAM_TABLE_ROWS = 1_048_576;

export const ERLANG_BEAM_BUDGETS = {
  max_file_bytes: {
    minimum: 16,
    maximum: MAX_INSPECT_ERLANG_BEAM_FILE_BYTES,
    default_value: 67108864,
    unit: "bytes",
  },
  max_chunks: {
    minimum: 1,
    maximum: MAX_INSPECT_ERLANG_BEAM_CHUNKS,
    default_value: 64,
    unit: "count",
  },
  max_atoms: {
    minimum: 1,
    maximum: MAX_INSPECT_ERLANG_BEAM_ATOMS,
    default_value: 4096,
    unit: "count",
  },
  max_table_rows: {
    minimum: 1,
    maximum: MAX_INSPECT_ERLANG_BEAM_TABLE_ROWS,
    default_value: 65536,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;
export type ErlangBeamBudget = keyof typeof ERLANG_BEAM_BUDGETS;

export const erlangBeamBudgetLimit =
  parameterBudgetLimitFor<ErlangBeamBudget>(ERLANG_BEAM_BUDGETS);

export const inspectErlangBeamInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a BEAM file",
  ),
  max_file_bytes: parameterBudgetSchema(
    ERLANG_BEAM_BUDGETS.max_file_bytes,
  ).describe(
    "Maximum bytes of the file, and of the module after gzip decompression (default 64 MiB)",
  ),
  max_chunks: parameterBudgetSchema(ERLANG_BEAM_BUDGETS.max_chunks).describe(
    "Maximum IFF chunks to examine; exceeding the budget fails without partial success",
  ),
  max_atoms: parameterBudgetSchema(ERLANG_BEAM_BUDGETS.max_atoms).describe(
    "Maximum atom-table entries to decode; exceeding the budget fails without partial success",
  ),
  max_table_rows: parameterBudgetSchema(
    ERLANG_BEAM_BUDGETS.max_table_rows,
  ).describe(
    "Maximum export, import and lambda rows combined (default 65536); exceeding the budget fails without partial success",
  ),
});

const atomSchema = z.strictObject({
  index: uint,
  name: z.string(),
});

const exportSchema = z.strictObject({
  function_index: uint,
  function: z.string().nullable(),
  arity: uint,
  label: uint,
});

const importSchema = z.strictObject({
  module_index: uint,
  module: z.string().nullable(),
  function_index: uint,
  function: z.string().nullable(),
  arity: uint,
});

const lambdaSchema = exportSchema.extend({
  index: uint,
  free_vars: uint,
  old_unique: uint,
});

const chunkSchema = z.strictObject({
  index: uint,
  name: z.string().length(4),
  location: range,
  payload: z.strictObject({
    location: range,
    bytes: uint,
    sha256: digestSchema,
  }),
});

export const erlangBeamSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  decompressed: z
    .strictObject({
      compression: z.literal("gzip"),
      sha256: digestSchema,
      bytes: uint,
    })
    .optional()
    .describe(
      "Present when the file is compressed. Every offset in this report then refers to the decompressed bytes",
    ),
  form: z.strictObject({
    location: range,
    size: uint,
  }),
  chunks: z.array(chunkSchema),
  atoms: z.array(atomSchema).nullable(),
  atom_encoding: z.enum(["latin1", "utf8"]).nullable(),
  exports: z.array(exportSchema).nullable(),
  imports: z.array(importSchema).nullable(),
  lambdas: z.array(lambdaSchema).nullable(),
  code: z
    .strictObject({
      instruction_set: uint,
      opcode_max: uint,
      labels: uint,
      functions: uint,
      extra_header_bytes: uint,
      instructions: range,
    })
    .nullable(),
  module: z.string().nullable(),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    examined_chunks: uint,
    atoms: uint,
    trailing_bytes: uint.optional(),
  }),
  limitations: z.array(z.string()),
});

export type ErlangBeam = z.infer<typeof erlangBeamSchema>;
export type InspectErlangBeamInput = z.infer<
  typeof inspectErlangBeamInputSchema
>;
