import { z } from "zod";

export const analysisViewPageFields = <Kind extends string>(kind: Kind) =>
  ({
    kind: z.literal(kind),
    offset: z.int().nonnegative().default(0),
    limit: z.int().positive().default(64),
  }) as const;

export const facetPage = <Facet extends string, Items extends z.ZodType>(
  facet: Facet,
  items: Items,
) => z.strictObject({ facet: z.literal(facet), items });

export const nameFilter = (description: string) =>
  z.array(z.string().min(1)).min(1).optional().describe(description);
