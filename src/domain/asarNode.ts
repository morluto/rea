import { z } from "zod";
import { isRecord } from "../kernel/isRecord.js";
import { isExactJsonNumber } from "./exactJsonNumber.js";
import { quotedExcerpt } from "./excerpt.js";

export const isAsarDeclaredSize = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

export class RoundedAsarSize {
  readonly excerpt: string;

  constructor(source: string) {
    this.excerpt = quotedExcerpt(source, 256);
  }
}

export const retainRoundedAsarSize = (
  owner: Record<string, unknown>,
  value: number,
  source: string,
): void => {
  if (
    isAsarDeclaredSize(value) &&
    source !== String(value) &&
    !isExactJsonNumber(value === 0 ? 0 : value, source)
  )
    owner.size = new RoundedAsarSize(source);
};

export const asarNodeSchema = z.looseObject({
  files: z.custom<Record<string, unknown>>(isRecord).optional(),
  link: z.string().optional(),
  size: z.number().nonnegative().safe().optional(),
  offset: z.string().optional(),
  unpacked: z.boolean().optional(),
  executable: z.boolean().optional(),
  integrity: z
    .looseObject({ algorithm: z.string(), hash: z.string() })
    .optional(),
});
