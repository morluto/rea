import { expect, it } from "vitest";
import {
  decodeElfDynamicFlags,
  derivedElfVersionMaxima,
  DF_1_FLAG_BITS,
  DF_FLAG_BITS,
  elfSearchPathTokens,
  inspectElfDependenciesInputSchema,
  splitElfSearchPath,
} from "./elfDependencies.js";

it("rejects extra caller arguments and applies dependency budgets", () => {
  expect(
    inspectElfDependenciesInputSchema.safeParse({
      path: "/artifacts/program",
      extra: true,
    }).success,
  ).toBe(false);
  expect(
    inspectElfDependenciesInputSchema.parse({ path: "/artifacts/program" }),
  ).toMatchObject({
    max_file_bytes: 67108864,
    max_needed: 1024,
    max_versions: 4096,
    max_imports: 65536,
    max_dynamic_symbols: 262144,
  });
  expect(
    inspectElfDependenciesInputSchema.parse({
      path: "/artifacts/program",
      max_needed: 1_048_576,
      max_versions: 1_048_576,
      max_imports: 4_194_304,
      max_dynamic_symbols: 4_194_304,
    }),
  ).toMatchObject({
    max_needed: 1_048_576,
    max_versions: 1_048_576,
    max_imports: 4_194_304,
    max_dynamic_symbols: 4_194_304,
  });
  expect(
    inspectElfDependenciesInputSchema.safeParse({
      path: "/artifacts/program",
      max_needed: 1_048_577,
    }).success,
  ).toBe(false);
  expect(
    inspectElfDependenciesInputSchema.safeParse({
      path: "/artifacts/program",
      max_versions: 1_048_577,
    }).success,
  ).toBe(false);
  expect(
    inspectElfDependenciesInputSchema.safeParse({
      path: "/artifacts/program",
      max_imports: 4_194_305,
    }).success,
  ).toBe(false);
  expect(
    inspectElfDependenciesInputSchema.safeParse({
      path: "/artifacts/program",
      max_dynamic_symbols: 4_194_305,
    }).success,
  ).toBe(false);
});

it("splits search paths without dropping empty entries and reports tokens as written", () => {
  expect(splitElfSearchPath("$ORIGIN/../lib:$LIB:${PLATFORM}/lib:")).toEqual([
    "$ORIGIN/../lib",
    "$LIB",
    "${PLATFORM}/lib",
    "",
  ]);
  expect(
    elfSearchPathTokens("$ORIGIN/../lib:$LIB:${PLATFORM}/lib:$ORIGIN"),
  ).toEqual(["$ORIGIN", "$LIB", "$PLATFORM"]);
  expect(elfSearchPathTokens("/usr/lib")).toEqual([]);
});

it("derives the highest GNU-style NAME_x.y string per namespace", () => {
  expect(
    derivedElfVersionMaxima([
      "GLIBC_2.2.5",
      "GLIBC_2.34",
      "GLIBCXX_3.4.29",
      "not-a-version",
    ]),
  ).toEqual([
    { namespace: "GLIBC", maximum: "GLIBC_2.34", evidence_kind: "derived" },
    {
      namespace: "GLIBCXX",
      maximum: "GLIBCXX_3.4.29",
      evidence_kind: "derived",
    },
  ]);
});

it("compares large version components exactly and skips empty namespaces", () => {
  expect(
    derivedElfVersionMaxima([
      "LIB_9007199254740993",
      "LIB_9007199254740992",
      "LIB_9007199254740994",
      "_2.5",
    ]),
  ).toEqual([
    {
      namespace: "LIB",
      maximum: "LIB_9007199254740994",
      evidence_kind: "derived",
    },
  ]);
  expect(
    derivedElfVersionMaxima(["LIB_9007199254740992", "LIB_9007199254740993"]),
  ).toEqual([
    {
      namespace: "LIB",
      maximum: "LIB_9007199254740993",
      evidence_kind: "derived",
    },
  ]);
});

it("decodes named DT_FLAGS and DT_FLAGS_1 bits without expanding unrecognized values", () => {
  expect(decodeElfDynamicFlags(0x9, DF_FLAG_BITS)).toEqual({
    raw: 0x9,
    names: ["ORIGIN", "BIND_NOW"],
    unrecognized: 0,
  });
  expect(decodeElfDynamicFlags(0x08000881, DF_1_FLAG_BITS)).toEqual({
    raw: 0x08000881,
    names: ["NOW", "ORIGIN", "NODEFLIB", "PIE"],
    unrecognized: 0,
  });
  expect(decodeElfDynamicFlags(0x80000008, DF_FLAG_BITS)).toEqual({
    raw: 0x80000008,
    names: ["BIND_NOW"],
    unrecognized: 0x80000000,
  });
  expect(decodeElfDynamicFlags(0x100000008, DF_FLAG_BITS)).toEqual({
    raw: 0x100000008,
    names: ["BIND_NOW"],
    unrecognized: 0x100000000,
  });
});

it("orders dotted suffixes by integer components", () => {
  const long = Array.from({ length: 30000 }, () => "1").join(".");
  expect(
    derivedElfVersionMaxima([
      "A_1.9",
      "A_01.10",
      "B_1.2",
      "B_1.2.0.1",
      "C_1.0",
      "C_1",
      `D_${long}`,
      `D_${long}.0.2`,
      `D_${long}.0.1`,
    ]).map((entry) => entry.maximum),
  ).toEqual(["A_01.10", "B_1.2.0.1", "C_1.0", `D_${long}.0.2`]);
});

it("does not rescan a long saved maximum for each shorter equal version", () => {
  const zeros = Array.from({ length: 30000 }, () => "0").join(".");
  const names = [`A_1.${zeros}`, ...Array.from({ length: 4094 }, () => "A_1")];
  const started = performance.now();
  expect(derivedElfVersionMaxima(names).map((entry) => entry.maximum)).toEqual([
    `A_1.${zeros}`,
  ]);
  expect(performance.now() - started).toBeLessThan(500);
  expect(
    derivedElfVersionMaxima(["B_1.0.0", "B_1", "B_1.0.1", "B_1.0.01.0"]).map(
      (entry) => entry.maximum,
    ),
  ).toEqual(["B_1.0.1"]);
});
