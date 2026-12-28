import { z } from "zod";

export const processArgumentSchema = z
  .string()
  .regex(/^[^\x00]*$/u, "NUL is not an argument character");
