import { readFileSync } from "node:fs";
import {
  cliCommands,
  commandOwnOperations,
} from "../../../src/cli/commandRegistry.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCli } from "../../../src/cli.js";
import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";

const BASELINE_CEILING = 16;
const BASELINE_URL = new URL(
  "./cliContractSchemaParity.baseline.json",
  import.meta.url,
);

type Probe = {
  readonly id: string;
  readonly value: unknown;
  readonly expect: "refused" | "resolved";
};

const admits = (schema: z.ZodType, value: unknown): boolean =>
  schema.safeParse(value).success;

const ABSOLUTE = process.platform === "win32" ? "C:\\rea\\x" : "/rea/x";
const RELATIVE = "rea/x";

const refusesAsRelativeHostPath = (contract: z.ZodType): boolean =>
  contract
    .safeParse(RELATIVE)
    .error?.issues.some(({ message }) =>
      message.includes("absolute local filesystem path"),
    ) === true;

const NUMERIC_SPELLINGS = [
  "01",
  "+1",
  "1e3",
  "0x10",
  "1.5",
  " 1",
  "-1",
  "1_000",
  "99999999999999999999",
] as const;

const innermost = (contract: z.ZodType): unknown => {
  let current: unknown = contract;
  for (
    let depth = 0;
    depth < 8 &&
    !(current instanceof z.ZodString) &&
    !(current instanceof z.ZodNumber);
    depth += 1
  ) {
    const def = (current as { _zod?: { def?: Record<string, unknown> } })?._zod
      ?.def;
    const inner = def?.["in"] ?? def?.["innerType"] ?? def?.["schema"];
    if (inner === undefined) break;
    current = inner;
  }
  return current;
};

const probesFor = (contract: z.ZodType): readonly Probe[] => {
  const probes: Probe[] = [];
  const unwrapped = innermost(contract);
  const text = admits(contract, "x")
    ? "x"
    : admits(contract, ABSOLUTE)
      ? ABSOLUTE
      : undefined;
  if (unwrapped instanceof z.ZodString && !admits(contract, ""))
    probes.push({ id: "empty", value: "", expect: "refused" });
  if (
    unwrapped instanceof z.ZodString &&
    !admits(contract, `${text ?? "x"}\u0000`)
  )
    probes.push({
      id: "nul",
      value: `${text ?? "x"}\u0000`,
      expect: "refused",
    });
  if (text !== undefined) {
    if (text === ABSOLUTE && refusesAsRelativeHostPath(contract))
      probes.push({ id: "relative", value: RELATIVE, expect: "resolved" });
  }
  const numeric = unwrapped instanceof z.ZodNumber;
  if (numeric || admits(contract, 0) || admits(contract, 1)) {
    const minValue = numeric ? unwrapped.minValue : null;
    const maxValue = numeric ? unwrapped.maxValue : null;
    const bounds = [
      ...(minValue === null || !Number.isFinite(minValue)
        ? []
        : [String(minValue - 1)]),
      ...(maxValue === null || !Number.isFinite(maxValue)
        ? []
        : [String(maxValue + 1)]),
    ].filter((value) => !admits(contract, Number(value)));
    for (const value of [...NUMERIC_SPELLINGS, ...bounds])
      probes.push({
        id: `numeric:${JSON.stringify(value)}`,
        value,
        expect: "refused",
      });
  }
  return probes;
};

const snake = (name: string): string =>
  name.replaceAll("-", "_").replace(/[A-Z]/gu, (c) => `_${c.toLowerCase()}`);

const contractShape = (
  schema: unknown,
): Readonly<Record<string, z.ZodType>> | undefined => {
  let current: unknown = schema;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof z.ZodObject)
      return current.shape as Record<string, z.ZodType>;
    if (current instanceof z.ZodUnion) {
      const shapes = current.options.map((option) => contractShape(option));
      const first = shapes[0];
      if (first === undefined || shapes.some((shape) => shape === undefined))
        return undefined;
      const common = Object.fromEntries(
        Object.entries(first).filter(([key, value]) =>
          shapes.every((shape) => shape?.[key] === value),
        ),
      );
      return Object.keys(common).length === 0 ? undefined : common;
    }
    const def = (current as { _zod?: { def?: Record<string, unknown> } })._zod
      ?.def;
    const inner = def?.["in"] ?? def?.["innerType"] ?? def?.["schema"];
    if (inner === undefined) return undefined;
    current = inner;
  }
  return undefined;
};

const collectParity = () => {
  const cli = createCli();
  const commands = cliCommands(cli);
  const contracts = new Map<string, z.ZodType>(
    TOOL_CONTRACTS.map((contract) => [contract.name, contract.inputSchema]),
  );
  const mismatches: string[] = [];
  const uncomparable: string[] = [];
  let compared = 0;
  let commandsCompared = 0;
  for (const command of commands) {
    const { name, definition: entry } = command;
    const ownOperations = commandOwnOperations(command);
    const contractNames: readonly string[] =
      ownOperations.length > 0
        ? ownOperations.map((operation) => operation.name)
        : [snake(name)];
    for (const contractName of contractNames) {
      const contract = contracts.get(contractName);
      if (contract === undefined) {
        uncomparable.push(`${name}: no contract ${contractName}`);
        continue;
      }
      const shape = contractShape(contract);
      if (shape === undefined) {
        uncomparable.push(`${name}: no object shape ${contractName}`);
        continue;
      }
      commandsCompared += 1;
      for (const group of ["args", "options"] as const) {
        const declared = (entry as unknown as Record<string, unknown>)[group];
        const fields: Readonly<Record<string, z.ZodType>> =
          declared instanceof z.ZodObject
            ? (declared.shape as Record<string, z.ZodType>)
            : {};
        for (const [fieldName, cliField] of Object.entries(fields)) {
          const contractField = shape[snake(fieldName)];
          if (contractField === undefined) continue;
          for (const probe of probesFor(contractField)) {
            compared += 1;
            const cliValue = cliField.safeParse(probe.value);
            const mismatch =
              probe.expect === "resolved"
                ? !cliValue.success
                : cliValue.success && !admits(contractField, cliValue.data);
            if (mismatch)
              mismatches.push(`${name} ${group}.${fieldName} ${probe.id}`);
          }
        }
      }
    }
  }
  return {
    mismatches: [...new Set(mismatches)].sort(),
    compared,
    commandsCompared,
    uncomparable,
  };
};

describe("CLI and contract field admission parity", () => {
  it("probes constrained strings without needing a valid sample", () => {
    const probes = probesFor(z.string().regex(/^[a-f0-9]{64}$/u));
    expect(probes.map(({ id }) => id)).toEqual(["empty", "nul"]);
  });
  it("probes numeric fields whose range admits neither 0 nor 1", () => {
    const ids = probesFor(z.number().int().min(256).max(65536).optional()).map(
      ({ id }) => id,
    );
    expect(ids).toEqual(
      expect.arrayContaining([
        'numeric:"-1"',
        'numeric:"99999999999999999999"',
        'numeric:"255"',
        'numeric:"65537"',
      ]),
    );
  });
  it("compares union fields shared by every operation", () => {
    const limit = z.number().int().positive();
    const schema = z.discriminatedUnion("operation", [
      z.object({ operation: z.literal("one"), limit }),
      z.object({ operation: z.literal("two"), limit }),
    ]);
    expect(contractShape(schema)).toEqual({ limit });
  });
  it("admits no new value the contract refuses, and the baseline only shrinks", () => {
    const { mismatches, compared, commandsCompared, uncomparable } =
      collectParity();
    expect(uncomparable).toEqual(
      JSON.parse(
        readFileSync(
          new URL(
            "./cliContractSchemaParity.uncomparable.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
    expect(commandsCompared).toBeGreaterThan(100);
    expect(compared).toBeGreaterThan(500);
    const baseline = JSON.parse(
      readFileSync(BASELINE_URL, "utf8"),
    ) as readonly string[];
    expect(baseline.length).toBeLessThanOrEqual(BASELINE_CEILING);
    expect(new Set(baseline).size).toBe(baseline.length);
    const recorded = new Set(baseline);
    const observed = new Set(mismatches);
    expect(
      mismatches.filter((entry) => !recorded.has(entry)),
      "new CLI fields that admit values their contract refuses",
    ).toEqual([]);
    expect(
      baseline.filter((entry) => !observed.has(entry)),
      "fixed mismatches still listed in the baseline; remove them",
    ).toEqual([]);
  });
});
