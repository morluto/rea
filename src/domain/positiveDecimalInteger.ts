import { z } from "zod";

const decimalInteger = /^[1-9]\d*$/u;

export const positiveDecimalIntegerSchema = (
  minimum: number,
  maximum: number,
  constraint: string,
) =>
  z
    .string()
    .regex(decimalInteger, { error: constraint })
    .refine(
      (value) => {
        if (!decimalInteger.test(value)) return true;
        const parsed = BigInt(value);
        return parsed >= BigInt(minimum) && parsed <= BigInt(maximum);
      },
      { error: constraint },
    )
    .transform(Number);
