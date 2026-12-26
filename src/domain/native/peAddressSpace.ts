import { z } from "zod";

export const peVaSchema = z.string().regex(/^0x[0-9a-f]+$/u);

export const peImageBaseSchema = peVaSchema
  .optional()
  .describe(
    "Optional-header ImageBase as a hex VA; a VA field is this plus the matching RVA",
  );

export const peVa = (imageBase: bigint, rva: number): string =>
  `0x${(imageBase + BigInt(rva)).toString(16)}`;

export const peImageBaseHex = (imageBase: bigint): string =>
  `0x${imageBase.toString(16)}`;
