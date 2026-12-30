import { z } from "zod";

import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { abiRejectionSchema, solidityAbiShapeSchema } from "./solidityAbi.js";
import {
  abiPayloadMatchShape,
  type AbiPayloadSelection,
} from "./solidityAbiMatch.js";

const ABI_PAYLOAD_BUDGETS = {
  max_abi_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 16 * 1024 * 1024,
    unit: "bytes",
  },
  max_file_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 4 * 1024 * 1024,
    unit: "bytes",
  },
  max_decoded_words: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 262_144,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;

export const solidityAbiPayloadBudgetLimit =
  parameterBudgetLimitFor(ABI_PAYLOAD_BUDGETS);

const roleSchema = z.enum([
  "calldata",
  "return_data",
  "revert_data",
  "event_log",
]);
const encodingSchema = z.enum(["raw", "hex"]);

const FUNCTION_ROLE_RULE =
  "role return_data requires function; every other role rejects function.";
const TOPICS_ROLE_RULE =
  "role event_log accepts topics; every other role rejects topics.";
export const ABI_PAYLOAD_ROLE_RULES = `${FUNCTION_ROLE_RULE} ${TOPICS_ROLE_RULE}`;

export const decodeSolidityAbiPayloadInputSchema = z
  .strictObject({
    abi_path: absoluteLocalPathStringSchema.describe(
      "Absolute path to the caller-selected ABI: a JSON ABI array, a Hardhat or Foundry artifact, or solc metadata JSON",
    ),
    path: absoluteLocalPathStringSchema.describe(
      "Absolute path to the caller-selected payload; for event_log, the log data without topics",
    ),
    encoding: encodingSchema.describe(
      "Raw bytes or UTF-8 hex with optional 0x prefix and outer ASCII whitespace",
    ),
    role: roleSchema.describe("What the payload is"),
    function: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Required for return_data and invalid otherwise: canonical signature of the called function, for example balanceOf(address)",
      ),
    topics: z
      .array(z.string().regex(/^0x[0-9a-fA-F]{64}$/))
      .max(4)
      .optional()
      .describe(
        "Only for event_log: every 32-byte topic of the log, in order. Omit only when the log has no topics",
      ),
    max_abi_bytes: parameterBudgetSchema(
      ABI_PAYLOAD_BUDGETS.max_abi_bytes,
    ).describe("Maximum ABI file bytes to read (default 16 MiB)"),
    max_file_bytes: parameterBudgetSchema(
      ABI_PAYLOAD_BUDGETS.max_file_bytes,
    ).describe("Maximum payload file bytes to read (default 4 MiB)"),
    max_decoded_words: parameterBudgetSchema(
      ABI_PAYLOAD_BUDGETS.max_decoded_words,
    ).describe(
      "Maximum decoded size in 32-byte words across all candidates, counting values, dynamic content and long names (default 262144)",
    ),
  })
  .superRefine((input, context) => {
    const issue = (path: "function" | "topics", message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if ((input.function !== undefined) !== (input.role === "return_data"))
      issue("function", FUNCTION_ROLE_RULE);
    if (input.topics !== undefined && input.role !== "event_log")
      issue("topics", TOPICS_ROLE_RULE);
  });
export type DecodeSolidityAbiPayloadInput = z.output<
  typeof decodeSolidityAbiPayloadInputSchema
>;

export const abiPayloadSelection = ({
  role,
  function: signature = "",
  topics = [],
}: Pick<
  DecodeSolidityAbiPayloadInput,
  "role" | "function" | "topics"
>): AbiPayloadSelection => {
  if (role === "return_data") return { role, function: signature };
  return role === "event_log" ? { role, topics } : { role };
};

const byteCount = z.int().nonnegative();
const fileShape = {
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: byteCount,
};

export const solidityAbiPayloadSchema = z.strictObject({
  artifact: z.strictObject({ ...fileShape, encoding: encodingSchema }),
  payload: z.strictObject({
    role: roleSchema,
    sha256: fileShape.sha256,
    bytes: byteCount,
  }),
  abi: z.strictObject({
    ...fileShape,
    shape: solidityAbiShapeSchema,
    entries: byteCount,
    rejected: z.array(abiRejectionSchema),
  }),
  ...abiPayloadMatchShape,
  limitations: z.array(z.string()),
});
export type SolidityAbiPayload = z.output<typeof solidityAbiPayloadSchema>;
