import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { setImmediate as immediate } from "node:timers/promises";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { inspectElfDependenciesInputSchema } from "../../domain/native/elfDependencies.js";
import { elfDependencyFixture } from "./ElfDependencies.fixture.js";
import { ElfDependenciesProvider } from "./ElfDependenciesProvider.js";
import {
  ParseFailureError,
  malformedInput,
} from "../../domain/parseFailure.js";

vi.mock("node:timers/promises", async () => {
  const original = await vi.importActual<typeof import("node:timers/promises")>(
    "node:timers/promises",
  );
  return { ...original, setImmediate: vi.fn(original.setImmediate) };
});

afterEach(() => vi.mocked(immediate).mockClear());

it("keeps the read file's identity when parsing fails", async () => {
  const root = await createTestTempDirectory("rea-elf-dependencies-parse-");
  const path = join(root, "not-elf");
  const bytes = Buffer.from("not an ELF image, but it was read completely");
  await writeFile(path, bytes);
  const provider = new ElfDependenciesProvider();
  try {
    const result = await provider.inspect(
      inspectElfDependenciesInputSchema.parse({ path }),
    );
    if (result.ok) throw new Error("Expected a parse failure");
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  } finally {
    await provider.close();
  }
});

const inspectFixture = async (bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-elf-dependencies-limit-");
  const path = join(root, "program");
  await writeFile(path, bytes);
  const provider = new ElfDependenciesProvider();
  onTestFinished(() => provider.close());
  return (budgets: Record<string, number> = {}) =>
    provider.inspect(
      inspectElfDependenciesInputSchema.parse({ path, ...budgets }),
    );
};

const countLimitOf = (
  result: Awaited<ReturnType<ElfDependenciesProvider["inspect"]>>,
) => {
  if (result.ok) throw new Error("Expected a limit failure");
  expect(result.error).toBeInstanceOf(AnalysisResourceConstraintError);
  const error = result.error as AnalysisResourceConstraintError;
  expect(error.retryable).toBe(false);
  expect(error.cause).toBeInstanceOf(ParseFailureError);
  return error.reportedLimits;
};

it.each([
  ["max_needed", 1_048_576],
  ["max_versions", 1_048_576],
  ["max_imports", 4_194_304],
  ["max_dynamic_symbols", 4_194_304],
] as const)(
  "reports which budget failed and recovers when %s is raised",
  async (parameter, ceiling) => {
    const inspect = await inspectFixture(elfDependencyFixture());
    const failed = await inspect({ [parameter]: 2 });
    const required = parameter === "max_dynamic_symbols" ? 6 : 3;
    expect(countLimitOf(failed)).toMatchObject({
      boundary: parameter,
      maximum: 2,
      required,
    });
    if (failed.ok) throw new Error("Expected a limit failure");
    const limit = (failed.error as AnalysisResourceConstraintError).limit;
    expect(limit).toMatchObject({
      control_kind: "parameter",
      parameter,
      effective_value: 2,
      maximum: ceiling,
    });
    if (parameter === "max_dynamic_symbols")
      expect(limit).toMatchObject({ required_value: 6 });
    else expect(limit).not.toHaveProperty("required_value");
    const raised = await inspect({ [parameter]: ceiling });
    if (!raised.ok) throw raised.error;
    expect(raised.value.coverage.status).toBe("complete");
  },
);

it("admits more than 262144 imports once max_dynamic_symbols and max_imports are raised", async () => {
  const imports = Array.from({ length: 262145 }, () => ({ name: "symbol" }));
  const inspect = await inspectFixture(elfDependencyFixture({ imports }));
  const defaultRefused = await inspect();
  expect(countLimitOf(defaultRefused)).toMatchObject({
    boundary: "max_dynamic_symbols",
    maximum: 262144,
    required: 262146,
  });
  if (defaultRefused.ok) throw new Error("Expected max_dynamic_symbols limit");
  expect(
    (defaultRefused.error as AnalysisResourceConstraintError).limit,
  ).toMatchObject({
    control_kind: "parameter",
    parameter: "max_dynamic_symbols",
    effective_value: 262144,
    maximum: 4_194_304,
    required_value: 262146,
  });
  const importsRefused = await inspect({ max_dynamic_symbols: 262146 });
  expect(countLimitOf(importsRefused)).toMatchObject({
    boundary: "max_imports",
    maximum: 65536,
    required: 65537,
  });
  if (importsRefused.ok) throw new Error("Expected max_imports limit");
  expect(
    (importsRefused.error as AnalysisResourceConstraintError).limit,
  ).toMatchObject({
    control_kind: "parameter",
    parameter: "max_imports",
    effective_value: 65536,
    maximum: 4_194_304,
  });
  const raised = await inspect({
    max_dynamic_symbols: 262146,
    max_imports: 262145,
  });
  if (!raised.ok) throw raised.error;
  expect(raised.value.imports).toHaveLength(262145);
});

it("maps GNU hash limits to max_dynamic_symbols and preserves the 262144 default", async () => {
  const bytes = elfDependencyFixture({
    omitHash: true,
    gnuHash: true,
    sectionSizes: { ".dynsym": 1 },
  });
  const inspect = await inspectFixture(bytes);
  const chainRefused = await inspect({ max_dynamic_symbols: 2 });
  if (chainRefused.ok) throw new Error("Expected a GNU hash limit");
  const chainError = chainRefused.error as AnalysisResourceConstraintError;
  expect(chainError.retryable).toBe(false);
  expect(chainError.limit).toMatchObject({
    control_kind: "parameter",
    parameter: "max_dynamic_symbols",
    effective_value: 2,
    maximum: 4_194_304,
    default_value: 262144,
  });
  expect(chainError.limit).not.toHaveProperty("required_value");
  expect(chainError.reportedLimits?.required).toBeUndefined();

  const headerBytes = Buffer.from(bytes);
  const shoff = Number(headerBytes.readBigUInt64LE(0x28));
  const shent = headerBytes.readUInt16LE(0x3a);
  const shnum = headerBytes.readUInt16LE(0x3c);
  let dynamic = -1;
  for (let i = 0; i < shnum; i += 1) {
    const at = shoff + i * shent;
    if (headerBytes.readUInt32LE(at + 4) === 6)
      dynamic = Number(headerBytes.readBigUInt64LE(at + 24));
  }
  let hash = -1;
  for (let offset = dynamic; offset + 16 <= headerBytes.length; offset += 16) {
    const tag = headerBytes.readBigUInt64LE(offset);
    if (tag === 0x6ffffef5n) {
      hash = Number(headerBytes.readBigUInt64LE(offset + 8));
      break;
    }
    if (tag === 0n) break;
  }
  const largeDefined = elfDependencyFixture({
    stripped: true,
    omitHash: true,
    gnuHash: true,
    imports: [{ name: "printf", version: 1 }],
    definedSymbols: 70_000,
    verneed: [],
    verdef: [],
  });
  const inspectWithinDefault = await inspectFixture(largeDefined);
  const withinDefault = await inspectWithinDefault();
  if (!withinDefault.ok) throw withinDefault.error;
  expect(withinDefault.value.coverage.status).toBe("complete");
  expect(withinDefault.value.imports.map(({ name }) => name)).toEqual([
    "printf",
  ]);

  const overDefault = Buffer.from(headerBytes);
  overDefault.writeUInt32LE(300_000, hash + 4);
  const inspectHeader = await inspectFixture(overDefault);
  const headerRefused = await inspectHeader();
  if (headerRefused.ok) throw new Error("Expected a GNU hash header limit");
  const headerError = headerRefused.error as AnalysisResourceConstraintError;
  expect(headerError.limit).toMatchObject({
    control_kind: "parameter",
    parameter: "max_dynamic_symbols",
    effective_value: 262144,
    maximum: 4_194_304,
    required_value: 300_000,
  });
});

it("classifies repeated dynamic string text exhaustion as the derived text budget", async () => {
  const name = `sym_${"x".repeat(60000)}`;
  const bytes = elfDependencyFixture({
    imports: Array.from({ length: 64 }, () => ({ name })),
    verneed: [],
    verdef: [],
  });
  const inspect = await inspectFixture(bytes);
  const refused = await inspect();
  if (refused.ok) throw new Error("Expected a text budget failure");
  const error = refused.error as AnalysisResourceConstraintError;
  expect(error.retryable).toBe(false);
  expect(error.fixedAllowance).toMatchObject({
    name: "The ELF dependency text budget fixed by the admitted image length",
    kind: "parser",
    limit: bytes.length,
    unit: "bytes",
  });
  expect(error.fixedAllowance?.narrowing).toContain(
    "raising max_file_bytes does not",
  );
  expect(error.fixedAllowance?.narrowing).not.toContain("Raise max_file_bytes");
  expect(error.reportedLimits).toMatchObject({
    boundary: "retained_text_bytes",
    maximum: bytes.length,
  });
});

it.each([
  { label: "default", reason: undefined },
  { label: "parser-failure", reason: malformedInput("elf", "caller reason") },
])(
  "cancels at a GNU hash checkpoint with a $label abort reason and remains reusable after cleanup",
  async ({ reason }) => {
    const root = await createTestTempDirectory(
      "rea-elf-dependencies-checkpoint-",
    );
    const path = join(root, "program");
    const bytes = elfDependencyFixture({
      stripped: true,
      omitHash: true,
      gnuHash: true,
    });
    await writeFile(path, bytes);
    const provider = new ElfDependenciesProvider();
    const controller = new AbortController();
    const original = await vi.importActual<
      typeof import("node:timers/promises")
    >("node:timers/promises");
    vi.mocked(immediate).mockImplementationOnce(async () => {
      controller.abort(reason);
      await original.setImmediate();
    });
    try {
      const input = inspectElfDependenciesInputSchema.parse({ path });
      const cancelled = await provider.inspect(input, {
        signal: controller.signal,
      });
      if (cancelled.ok)
        throw new Error("Expected cancellation at the hash checkpoint");
      expect(cancelled.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        partialObservation: {
          kind: "file-snapshot-hash",
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
      });
      expect(immediate).toHaveBeenCalledTimes(1);
      const retried = await provider.inspect(input);
      if (!retried.ok) throw retried.error;
      expect(retried.value.imports).toHaveLength(5);
    } finally {
      await provider.close();
    }
  },
);
