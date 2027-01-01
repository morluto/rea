import { z } from "zod";

export const nonEmptyTextSchema = z.string().min(1);
