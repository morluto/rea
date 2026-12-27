import { z } from "zod";

export const fixedTupleSchema = <
  const Items extends readonly [z.ZodType, ...z.ZodType[]],
>(
  items: Items,
): z.ZodTuple<Items, z.ZodUnion<Items>> =>
  z
    .tuple(items, z.union(items))
    .check(z.minLength(items.length), z.maxLength(items.length));
