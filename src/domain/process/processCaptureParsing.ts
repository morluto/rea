import { z } from "zod";

import { processCaptureSchema } from "./processCapture.js";

declare const processCaptureProof: unique symbol;
const verifiedProcessCaptureSchema =
  processCaptureSchema.brand<typeof processCaptureProof>();

export type ProcessCapture = z.output<typeof verifiedProcessCaptureSchema>;

export const safeParseProcessCapture = (input: unknown) =>
  verifiedProcessCaptureSchema.safeParse(input);

export const parseProcessCapture = (input: unknown): ProcessCapture =>
  verifiedProcessCaptureSchema.parse(input);
