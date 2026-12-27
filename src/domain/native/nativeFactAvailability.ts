import { z } from "zod";

export const unavailableNativeFactSchema = z
  .object({ available: z.literal(false), reason: z.string() })
  .strict();
