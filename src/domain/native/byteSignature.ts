import { z } from "zod";
import { addressCoordinate } from "./addressCoordinate.js";
import { skippedMemoryBlockSchema } from "./nativeInstructionSearch.js";

const LISTED_COMPETITORS = 100;

const hexBytes = z.string().regex(/^(?:[0-9a-f]{2})+$/u);
const procedure = z
  .strictObject({ address: z.string(), name: z.string() })
  .nullable();

const length = z
  .int()
  .min(1)
  .max(2 ** 31 - 1);

export const byteSignatureFields = {
  min_length: length
    .default(16)
    .describe(
      "Shortest signature to return, in bytes. A shorter one is more likely to match unrelated code in another build. Code that ends sooner still gives a shorter signature.",
    ),
  max_length: length
    .default(64)
    .describe("Longest signature to try, in bytes."),
};

export const validateByteSignatureLengths = (
  value: { readonly min_length: number; readonly max_length: number },
  context: z.RefinementCtx,
): void => {
  if (value.min_length > value.max_length)
    context.addIssue({
      code: "custom",
      path: ["min_length"],
      message: "min_length must not exceed max_length",
    });
};

export const byteSignatureResultSchema = z
  .strictObject({
    address: z.string().describe("The signature starts at this address."),
    procedure,
    status: z
      .enum(["unique", "ambiguous"])
      .describe(
        "unique: no other match in the searched memory. ambiguous: other places match even at the longest length tried.",
      ),
    pattern: z
      .string()
      .regex(/^(?:[0-9a-f]{2}|\?\?)+$/u)
      .describe("Pass to search_bytes, with mask unless it is null."),
    mask: hexBytes
      .nullable()
      .describe(
        "Set when a byte is only partly fixed. When null, omit it from search_bytes.",
      ),
    length: z.int().positive(),
    limited_by: z
      .enum(["max_length", "code_end"])
      .nullable()
      .describe(
        "Why an ambiguous signature stopped growing. A larger max_length can help only for max_length.",
      ),
    variable_bytes: z
      .array(
        z.strictObject({
          offset: z.int().nonnegative(),
          length: z.int().positive(),
          reason: z.enum([
            "relocation",
            "absolute_address",
            "pc_relative",
            "address_part",
          ]),
        }),
      )
      .describe("Bytes left open because they encode an address, and why."),
    competing: z
      .array(z.strictObject({ address: z.string(), procedure }))
      .max(LISTED_COMPETITORS)
      .describe(
        "Other matching places; competing_total counts those not listed.",
      ),
    competing_total: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    searched_bytes: z.int().positive().max(Number.MAX_SAFE_INTEGER),
    skipped_blocks: z
      .array(skippedMemoryBlockSchema)
      .describe("Memory blocks not compared with the signature."),
  })
  .superRefine((value, context) => {
    const issue = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if (value.pattern.length !== value.length * 2)
      issue("pattern", "Pattern length must equal length");
    if (value.mask !== null && value.mask.length !== value.pattern.length)
      issue("mask", "Mask length must equal pattern length");
    const unique = value.competing_total === 0;
    if (
      unique !== (value.status === "unique") ||
      unique !== (value.limited_by === null) ||
      value.competing.length !==
        Math.min(value.competing_total, LISTED_COMPETITORS)
    )
      issue("status", "Status and competing matches disagree");
    const start = addressCoordinate(value.address);
    if (
      value.competing.some(({ address }) => {
        const other = addressCoordinate(address);
        return other?.space === start?.space && other?.offset === start?.offset;
      })
    )
      issue("competing", "A signature cannot compete with its own address");
    let end = 0;
    for (const range of value.variable_bytes) {
      if (range.offset < end || range.offset + range.length > value.length)
        issue("variable_bytes", "Variable bytes must be ordered and in range");
      end = range.offset + range.length;
    }
  });
