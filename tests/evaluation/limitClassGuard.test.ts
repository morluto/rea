import { expect, it } from "vitest";
import { localLimitErrorClassCount } from "../../scripts/verify/limit-class-guard.mjs";

it("counts plain-Error limit classes in every layout", () => {
  expect(
    localLimitErrorClassCount("class ProbeLimitFailure extends Error {}"),
  ).toBe(1);
  expect(
    localLimitErrorClassCount(
      "export class ProbeBudgetError<T> extends Error {}",
    ),
  ).toBe(1);
  expect(
    localLimitErrorClassCount(
      "class ProbeExhausted<T extends Map<string, number>>\n  extends Error {}",
    ),
  ).toBe(1);
  expect(
    localLimitErrorClassCount("class ProbeExceeded\n  extends Error {}"),
  ).toBe(1);
});

it.each([
  ["class ProbeLimit {}", 0],
  ["const ProbeBudget = class {};", 0],
  ["class ProbeLimit /* base */ extends\nError {}", 1],
  ["const ProbeBudget = class\n/* base */ extends Error {};", 1],
])("checks inheritance in %s", (source, expected) => {
  expect(localLimitErrorClassCount(source)).toBe(expected);
});

it("counts limit subclasses of BinaryResourceFailure, which names its allowance", () => {
  expect(
    localLimitErrorClassCount(
      "export class ProbeLimitFailure extends BinaryResourceFailure {}",
    ),
  ).toBe(1);
});

it("ignores classes on the shared owners and unrelated names", () => {
  expect(
    localLimitErrorClassCount(
      'class ProbeLimit extends ParseFailureError<"limit"> {}',
    ),
  ).toBe(0);
  expect(localLimitErrorClassCount("class ProbeFailure extends Error {}")).toBe(
    0,
  );
  expect(
    localLimitErrorClassCount("class ProbeLimit extends ErrorBase {}"),
  ).toBe(0);
});

it("counts limit-named variables assigned an anonymous or named class expression", () => {
  expect(
    localLimitErrorClassCount(
      "const ProbeLimitFailure = class extends Error {};",
    ),
  ).toBe(1);
  expect(
    localLimitErrorClassCount(
      "export const ProbeBudgetError = class Named<T> extends Error {};",
    ),
  ).toBe(1);
  expect(
    localLimitErrorClassCount(
      "let ProbeExhausted = class extends BinaryResourceFailure {};",
    ),
  ).toBe(1);
});

it("does not double count a class expression whose own name also identifies it", () => {
  expect(
    localLimitErrorClassCount(
      "const ProbeLimitFailure = class ProbeLimitFailure extends Error {};",
    ),
  ).toBe(1);
  expect(
    localLimitErrorClassCount("const ProbeFailure = class extends Error {};"),
  ).toBe(0);
});

it.each([
  ["typed", "const ProbeLimitFailure: typeof Error = class extends Error {};"],
  ["grouped", "const first = 0, ProbeLimitFailure = class extends Error {};"],
])(
  "counts a class expression in a %s variable declaration",
  (_kind, source) => {
    expect(localLimitErrorClassCount(source)).toBe(1);
  },
);

it("ignores class text in strings and comments", () => {
  expect(
    localLimitErrorClassCount(
      'const example = "class ProbeLimit extends Error {}";\n' +
        "// class OtherBudget extends Error {}",
    ),
  ).toBe(0);
});

it("counts nested classes when only escaped names identify a limit", () => {
  const source = String.raw`
    class Ordinary extends Error {}
    function makeErrors() {
      class ProbeL\u0069mit extends Error {}
      const ProbeB\u{75}dget = class extends BinaryResourceFailure {};
    }
  `;
  expect(localLimitErrorClassCount(source)).toBe(2);
});

it("still rejects invalid syntax in unrelated subclasses", () => {
  expect(() => localLimitErrorClassCount("class Ordinary extends {}")).toThrow(
    SyntaxError,
  );
});
