import { expect, it, vi } from "vitest";

import { tokenize } from "../../scripts/verify/source-tokens.mjs";
import { recordPredicateCounts } from "../../scripts/verify/record-predicate-guard.mjs";

vi.mock("../../scripts/verify/source-tokens.mjs", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../scripts/verify/source-tokens.mjs")
    >();
  return { ...actual, tokenize: vi.fn(actual.tokenize) };
});

it("reuses the token stream already scanned for a guard source", () => {
  const source =
    'const isObject = (input) => typeof input === "object" && input !== null && !Array.isArray(input);';
  const { tokens } = tokenize(source);
  vi.mocked(tokenize).mockClear();
  expect(recordPredicateCounts(source, tokens)).toEqual({
    named: 0,
    bodies: 1,
    inline: 0,
  });
  expect(tokenize).not.toHaveBeenCalled();
});

it("counts both function forms and does not depend on the parameter name", () => {
  const predicate =
    'typeof input === "object" && input !== null && !Array.isArray(input)';
  expect(
    recordPredicateCounts(`function isObject(input) { return ${predicate}; }`)
      .bodies,
  ).toBe(1);
  expect(
    recordPredicateCounts(`const isObject = (input) => ${predicate};`).bodies,
  ).toBe(1);
  expect(
    recordPredicateCounts(
      `const a = (input) => ${predicate}; const b = (input) => ${predicate};`,
    ).bodies,
  ).toBe(2);
});

it.each([
  [
    "with a type predicate",
    'const isObject = (input: unknown): input is Record<string, unknown> => {\n  return typeof input === "object" && input !== null && !Array.isArray(input);\n};',
  ],
  [
    "without a return annotation",
    'const isObject = (input) => { return typeof input === "object" && input !== null && !Array.isArray(input); };',
  ],
])(
  "counts a block-bodied arrow predicate %s and does not depend on the parameter name",
  (_, source) => {
    expect(recordPredicateCounts(source)).toMatchObject({
      named: 0,
      bodies: 1,
    });
  },
);

it("counts the same predicate with spaced arguments in both block forms", () => {
  const predicate =
    'typeof input === "object" && input !== null && !Array.isArray( input )';
  const source = `const arrow = (input) => { return ${predicate}; };
function declaration(input) { return ${predicate}; }`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 2,
    inline: 0,
  });
});

it("counts a single-parameter arrow without parentheses", () => {
  const predicate =
    'typeof input === "object" && input !== null && !Array.isArray(input)';
  const source = `const expression = input => ${predicate};
const block = input => { return ${predicate}; };`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 2,
    inline: 0,
  });
});

it.each([
  [
    "a typed const binding",
    'const isObject: (input: unknown) => input is Record<string, unknown> = (input): input is Record<string, unknown> => typeof input === "object" && input !== null && !Array.isArray(input);',
  ],
  [
    "a generic function declaration",
    'function isObject<T>(input: T): input is T & object { return typeof input === "object" && input !== null && !Array.isArray(input); }',
  ],
  [
    "a generic function type annotation with a default",
    'const isObject: <T = unknown>(input: T) => boolean = (input) => typeof input === "object" && input !== null && !Array.isArray(input);',
  ],
  [
    "an anonymous generic function expression",
    'const isObject = function<T>(input: T) { return typeof input === "object" && input !== null && !Array.isArray(input); };',
  ],
  [
    "a generic arrow",
    'const isObject = <T,>(input: T) => typeof input === "object" && input !== null && !Array.isArray(input);',
  ],
])("counts a typed record predicate helper with %s as a body", (_, source) => {
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 1,
    inline: 0,
  });
});

const canonicalCheck =
  'typeof value === "object" && value !== null && !Array.isArray(value)';

it("ignores declarations and predicates inside quoted source, comments, and regexes", () => {
  const helper = `const isRecord = value => ${canonicalCheck};`;
  const source = [
    `const quoted = '${helper}';`,
    `const template = \`${helper}\`;`,
    `/* ${helper} */`,
    `const regex = /${helper}/;`,
  ].join("\n");
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 0,
    inline: 0,
  });
});

it("counts a block-bodied anonymous function expression as a helper", () => {
  const source = `const isObject = function (input) {
  return typeof input === "object" && input !== null && !Array.isArray(input);
};`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 1,
    inline: 0,
  });
});

it("counts named and anonymous function expression helpers together", () => {
  const source = `const first = function isObject(value) { return ${canonicalCheck}; };
const second = function (value) { return ${canonicalCheck}; };`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 2,
    inline: 0,
  });
});

it.each(["", "<unknown>"])(
  "keeps a return after a property call named function%s in the inline count",
  (typeArguments) => {
    const source = `function inspect(value) {
  callbacks.function${typeArguments}(value)
  { return ${canonicalCheck}; }
}`;
    expect(recordPredicateCounts(source)).toEqual({
      named: 0,
      bodies: 0,
      inline: 1,
    });
  },
);

it("counts standalone checks separately from actual helpers", () => {
  const propertyCheck = canonicalCheck.replaceAll("value", "input.value");
  const source = `const isRecord = value => ${canonicalCheck};
const direct = ${propertyCheck};`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 1,
    bodies: 1,
    inline: 1,
  });
});

it("keeps a predicate after a bare return in the inline count", () => {
  const source = `const arrow = value => { return
${canonicalCheck}; };`;
  expect(recordPredicateCounts(source)).toEqual({
    named: 0,
    bodies: 0,
    inline: 1,
  });
});
