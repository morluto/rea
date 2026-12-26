import { z } from "zod";

import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { DEFAULT_STATIC_READ_BYTES } from "../artifactReadBudget.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { MSF_BLOCK_SIZES } from "../pdb/msfSuperblock.js";

const uint = z.number().int().min(0).max(0xffffffff);
const streamIndex = z.number().int().min(0).max(0xfffe).nullable();
const guid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);

export const PDB_FILE_CEILING_BYTES = 0xffffffff;
export const MAX_INSPECT_PDB_READ_BYTES = 536870912;
export const MAX_INSPECT_PDB_PAGE = 4096;

export const PDB_NAME_TEXT_BUDGET = {
  minimum: 1,
  maximum: 268_435_456,
  default_value: 16_777_216,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const pdbNameTextLimit = (
  effectiveValue: number,
  requiredValue?: number | bigint,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    "max_text_bytes",
    PDB_NAME_TEXT_BUDGET,
    effectiveValue,
    requiredValue,
  );

export const PDB_LIMITATIONS = {
  notRead:
    "Content listed in coverage.not_read was located or named but not decoded. It is unknown, not empty.",
  noDbi:
    "The file has no DBI stream content, so it declares no modules, machine or DBI age.",
  ageOnly:
    "The GUIDs are equal and the ages differ. Tools that update a PDB after linking raise its age, so an age difference alone does not show that the files come from different links.",
  noRecord:
    "The PE declares no CodeView debug record, so it names no PDB to compare.",
  noGuid:
    "The PE's CodeView record is an NB10 record, which has no GUID to compare.",
  undecodable:
    "The PE declares CodeView debug data that could not be decoded, so nothing was compared.",
  peNotRead:
    "The selected PE was not read to completion, so nothing was compared.",
} as const;

export const inspectPdbInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an MSF 7.00 PDB file",
  ),
  pe_path: absoluteLocalPathStringSchema
    .optional()
    .describe(
      "Optional absolute path of one PE image whose CodeView GUID and age are compared with the PDB's",
    ),
  max_file_bytes: z
    .number()
    .int()
    .min(64)
    .max(MAX_INSPECT_PDB_READ_BYTES)
    .default(DEFAULT_STATIC_READ_BYTES)
    .describe(
      "Maximum bytes this reader reads from each selected file: headers, directories and the streams it decodes (default 64 MiB). A file may be larger; its one hashing pass is not counted",
    ),
  max_text_bytes: parameterBudgetSchema(PDB_NAME_TEXT_BUDGET).describe(
    "Maximum module and object-file name bytes decoded for one returned page (default 16 MiB)",
  ),
  view: z
    .enum(["modules", "streams"])
    .default("modules")
    .describe(
      "List the linked modules, or the container's streams with their sizes; counts always cover both",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .max(0xffffffff)
    .default(0)
    .describe("Zero-based index into the selected list"),
  limit: z
    .number()
    .int()
    .min(0)
    .max(MAX_INSPECT_PDB_PAGE)
    .default(64)
    .describe("Maximum rows to return in this page; 0 returns counts only"),
});
export type InspectPdbInput = z.infer<typeof inspectPdbInputSchema>;

const storedNameSchema = z.union([
  z.strictObject({ text: z.string() }),
  z.strictObject({
    text: z.null(),
    bytes_hex: z.string().regex(/^(?:[0-9a-f]{2})+$/u),
  }),
]);
export type PdbStoredName = z.infer<typeof storedNameSchema>;

const moduleSchema = z.strictObject({
  index: uint,
  name: storedNameSchema,
  object_file: storedNameSchema,
  symbol_stream: streamIndex,
  source_file_count: z.number().int().min(0).max(0xffff),
});
export type PdbModule = z.infer<typeof moduleSchema>;

const streamSchema = z.strictObject({
  index: uint,
  bytes: uint.nullable(),
  blocks: uint,
});
export type PdbStream = z.infer<typeof streamSchema>;

export const PDB_UNREAD_CONTENT = [
  "public_symbols",
  "global_symbols",
  "types",
  "ids",
  "module_symbols",
  "line_information",
  "section_contributions",
  "frame_data",
  "named_streams",
] as const;

const notReadSchema = z.strictObject({
  content: z.enum(PDB_UNREAD_CONTENT),
  stream: streamIndex,
  stream_bytes: uint.nullable(),
});
export type PdbUnreadContent = z.infer<typeof notReadSchema>;

const dbiSchema = z.strictObject({
  version: uint,
  age: uint,
  build_number: z.number().int().min(0).max(0xffff),
  toolchain_version: z
    .strictObject({
      major: z.number().int().min(0).max(0x7f),
      minor: z.number().int().min(0).max(0xff),
    })
    .nullable(),
  machine: z.number().int().min(0).max(0xffff),
  incrementally_linked: z.boolean(),
  stripped: z.boolean(),
  conflicting_types: z.boolean(),
  global_symbol_stream: streamIndex,
  public_symbol_stream: streamIndex,
  symbol_record_stream: streamIndex,
});
export type PdbDbi = z.infer<typeof dbiSchema>;

const codeViewSchema = z.strictObject({
  guid: guid.nullable(),
  age: uint,
  pdb_path: storedNameSchema,
});

const peSideSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  machine: z.number().int().min(0).max(0xffff),
  codeview: codeViewSchema.nullable(),
});

const peMatchSchema = z.strictObject({
  status: z.enum(["match", "mismatch", "not_comparable"]),
  reason: z
    .enum([
      "codeview_absent",
      "codeview_without_guid",
      "codeview_undecodable",
      "pe_not_read",
    ])
    .nullable(),
  differences: z.array(z.enum(["guid", "age"])).max(2),
  pdb: z.strictObject({ guid, age: uint, dbi_age: uint.nullable() }),
  pe: peSideSchema.nullable(),
});
export type PdbPeMatch = z.infer<typeof peMatchSchema>;
export type PdbPeSide = z.infer<typeof peSideSchema>;

export const pdbSchema = z.strictObject({
  artifact: artifactReportSourceSchema(uint),
  format: z.literal("msf-7.00"),
  container: z.strictObject({
    block_size: z.literal(MSF_BLOCK_SIZES),
    block_count: uint,
    free_block_map_block: z.literal([1, 2]),
    block_map_block: uint,
    directory_bytes: uint,
    trailing_bytes: uint,
  }),
  identity: z.strictObject({
    version: uint,
    signature: uint,
    age: uint,
    guid,
  }),
  dbi: dbiSchema.nullable(),
  pe_match: peMatchSchema.nullable(),
  coverage: z.strictObject({
    streams: z.strictObject({ status: knownCoverageStatusSchema, total: uint }),
    modules: z.strictObject({ status: knownCoverageStatusSchema, total: uint }),
    not_read: z.array(notReadSchema),
  }),
  page: z.strictObject({
    view: z.enum(["modules", "streams"]),
    offset: uint,
    limit: uint,
    returned: uint,
    total: uint,
    next_offset: uint.nullable(),
  }),
  modules: z.array(moduleSchema),
  streams: z.array(streamSchema),
  limitations: z.array(z.string().min(1)),
});
export type Pdb = z.infer<typeof pdbSchema>;

type Comparison = Pick<PdbPeMatch, "status" | "reason" | "differences">;

export const comparePdbIdentity = (
  pdb: PdbPeMatch["pdb"],
  codeview: PdbPeSide["codeview"],
): Comparison => {
  if (codeview === null)
    return {
      status: "not_comparable",
      reason: "codeview_absent",
      differences: [],
    };
  if (codeview.guid === null)
    return {
      status: "not_comparable",
      reason: "codeview_without_guid",
      differences: [],
    };
  const differences: Comparison["differences"] = [];
  if (codeview.guid !== pdb.guid) differences.push("guid");
  if (codeview.age !== pdb.age) differences.push("age");
  return {
    status: differences.length === 0 ? "match" : "mismatch",
    reason: null,
    differences,
  };
};

export const pdbMatchLimitations = ({
  reason,
  differences,
}: Comparison): string[] => {
  switch (reason) {
    case "codeview_absent":
      return [PDB_LIMITATIONS.noRecord];
    case "codeview_without_guid":
      return [PDB_LIMITATIONS.noGuid];
    case "codeview_undecodable":
      return [PDB_LIMITATIONS.undecodable];
    case "pe_not_read":
      return [PDB_LIMITATIONS.peNotRead];
    case null:
      return differences.length === 1 && differences[0] === "age"
        ? [PDB_LIMITATIONS.ageOnly]
        : [];
  }
};
