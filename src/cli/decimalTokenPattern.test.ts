import { strictEqual } from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import { expect, it } from "vitest";

import { cliDecimalField } from "./options.js";

const ajv = new Ajv2020({ strict: false });

it("keeps advertised decimal bounds aligned across decimal-width transitions", () => {
  for (const [minimum, maximum] of [
    [0, 0],
    [0, 16],
    [1, 9],
    [8, 12],
    [76, 256],
    [99, 100],
    [256, 65536],
    [9007199254740980, Number.MAX_SAFE_INTEGER],
  ] as const) {
    const domain = z.number().int().min(minimum).max(maximum);
    const field = cliDecimalField(domain);
    const validate = ajv.compile(z.toJSONSchema(field));
    const boundaries = new Set([
      0,
      9_999,
      10_000,
      minimum - 1,
      minimum,
      minimum + 1,
      maximum - 1,
      maximum,
      maximum + 1,
    ]);
    for (const value of new Set([
      ...Array.from({ length: 1001 }, (_, i) => i),
      ...boundaries,
    ])) {
      if (value < 0) continue;
      const admitted = minimum <= value && value <= maximum;
      for (const token of [String(value), `000${value}`]) {
        const context = `${minimum}..${maximum}: ${token}`;
        strictEqual(validate(token), admitted, `Schema ${context}`);
        if (!boundaries.has(value)) continue;
        strictEqual(
          field.safeParse(token).success,
          admitted,
          `Parser ${context}`,
        );
      }
    }
  }
  const decimal = cliDecimalField(z.number().int().min(0).max(256));
  const validate = ajv.compile(z.toJSONSchema(decimal));
  for (const token of [
    "",
    " ",
    "\t",
    " 1",
    "1\n",
    "1e2",
    "0x10",
    "0b1",
    "+1",
    "-0",
    "1.0",
    "9007199254740992",
  ]) {
    expect(validate(token), token).toBe(false);
    expect(decimal.safeParse(token).success, token).toBe(false);
  }
});

it("retains exclusive bounds, wrappers, and parser-only refinements", () => {
  const field = cliDecimalField(
    z.number().int().gt(0).lt(10).nullable().default(2).readonly(),
  );
  const validate = ajv.compile(z.toJSONSchema(field));
  for (const value of ["0", "10", "00010", 0, 10])
    expect(validate(value)).toBe(false);
  for (const value of ["1", "09", "0009", 1, 9, null])
    expect(validate(value)).toBe(true);
  expect(field.parse(undefined)).toBe(2);
  expect(field.parse("09")).toBe(9);
  expect(field.parse(null)).toBeNull();

  const refined = cliDecimalField(
    z
      .number()
      .int()
      .min(1)
      .max(10)
      .refine((value) => value % 2 === 0),
  );
  expect(ajv.compile(z.toJSONSchema(refined))("3")).toBe(true);
  expect(refined.safeParse("3").success).toBe(false);
});

it("keeps a positive floor when the domain has no ceiling", () => {
  for (const minimum of [1, 5, 10, 256]) {
    const field = cliDecimalField(z.number().min(minimum));
    const validate = ajv.compile(z.toJSONSchema(field));
    for (const value of [
      minimum - 1,
      minimum,
      minimum + 1,
      65536,
      9007199254740992,
      1e20,
    ]) {
      for (const token of [String(value), `000${String(value)}`])
        expect(validate(token), `${String(minimum)}..: ${token}`).toBe(
          field.safeParse(token).success,
        );
    }
    expect(validate("")).toBe(false);
  }
});

it("derives decimal token bounds matching z.toJSONSchema across ZodNumber shapes", () => {
  const domains = [
    z.number(),
    z.number().int(),
    z.int32(),
    z.uint32(),
    z.number().min(5).max(10),
    z.number().gt(0).lt(100),
    z.number().positive(),
    z.number().nonnegative(),
    z.number().min(1.5).max(9.5),
    z.number().gt(1.5).lt(9.5),
    z.number().max(-1),
    z.number().min(10).max(5),
  ] as const;
  for (const domain of domains) {
    const schema = z.toJSONSchema(domain);
    const numeric = ajv.compile(schema);
    const token = ajv.compile(z.toJSONSchema(cliDecimalField(domain)));
    for (const value of [
      0,
      1,
      2,
      4,
      5,
      9,
      10,
      11,
      99,
      100,
      2 ** 31 - 1,
      2 ** 31,
      2 ** 32 - 1,
      2 ** 32,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ])
      strictEqual(
        token(String(value)),
        numeric(value),
        JSON.stringify({ schema, value }),
      );
  }
});
