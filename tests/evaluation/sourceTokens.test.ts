import { expect, it } from "vitest";
import {
  blankComments,
  tokenize,
} from "../../scripts/verify/source-tokens.mjs";

const cliText = /--pool-policy/gu;
const count = (source: string) =>
  [...blankComments(source).matchAll(cliText)].length;

it("keeps code after a string that holds a comment opener", () => {
  const source = [
    'const missing = "No lib/*/libapp.so was found";',
    'const remediation = "(CLI --pool-policy JSON)";',
    "/** The next budget. */",
    "const again = `(CLI --pool-policy JSON)`;",
  ].join("\n");
  expect(count(source)).toBe(2);
});

it("keeps code after a regular expression or template that holds one", () => {
  expect(count('const g = /lib\\/*x/u; const r = "--pool-policy";')).toBe(1);
  expect(
    count('const t = `${/[/*]/.test(v)}`; const r = "--pool-policy";'),
  ).toBe(1);
});

it("reads a regular expression after a statement block", () => {
  for (const block of [
    "if (ready) {}",
    "function f(): T {}",
    "x => {}",
    "else {}",
  ])
    expect(
      count(
        `${block} /[/*]/.test(v); const r = "--pool-policy"; /* real comment */`,
      ),
    ).toBe(1);
  expect(
    count(
      'const r = { n: 1 } / 2; const h = "--pool-policy"; const g = "a/b";',
    ),
  ).toBe(1);
});

it("reads a regular expression after a generic declaration body", () => {
  for (const declaration of [
    "class Box<T> {}",
    "interface Box<T> {}",
    "class Box extends Base<Entry> {}",
    "class Box extends Base<Entry> implements Readable<T> {}",
    "interface Box<T> extends Base<Entry>, Other<T> {}",
  ])
    expect(
      count(
        `${declaration} /[/*]/.test(v); const r = "--pool-policy"; /* real comment */`,
      ),
    ).toBe(1);
  const assertion =
    'const value = <string>{} / 2; const r = "--pool-policy"; /* real comment */';
  expect(count(assertion)).toBe(1);
  expect(
    tokenize(assertion).tokens.some(
      (token) => token.kind === "punct" && token.text === "/",
    ),
  ).toBe(true);
});

it("keeps division and comments after a function expression body", () => {
  for (const expression of [
    "function() {}",
    "function named() {}",
    "async function() {}",
  ]) {
    const source = [
      `const value = ${expression} / 2; // --pool-policy`,
      'const r = "--pool-policy";',
    ].join("\n");
    expect(count(source)).toBe(1);
    const { tokens, comments } = tokenize(source);
    expect(tokens.some((token) => token.kind === "regex")).toBe(false);
    expect(
      tokens.some((token) => token.kind === "punct" && token.text === "/"),
    ).toBe(true);
    expect(comments.map(({ text }) => text)).toContain("// --pool-policy");
  }
});

it("reads a regular expression after a for-await statement head", () => {
  for (const source of [
    [
      "for await (const item of items) /[/*]/.test(item);",
      'const r = "--pool-policy";',
    ],
    [
      "async function read(items) {",
      "  for await (const item of items) /[/*]/.test(item);",
      '  return "--pool-policy";',
      "}",
    ],
  ]) {
    const text = source.join("\n");
    expect(count(text)).toBe(1);
    expect(blankComments(text)).toContain("--pool-policy");
  }
});

it("keeps division after an await expression", () => {
  const { tokens } = tokenize("const q = await (load()) / 2;");
  expect(
    tokens.some((token) => token.kind === "punct" && token.text === "/"),
  ).toBe(true);
});

it("blanks line and block comments in place", () => {
  const source =
    "/* --pool-policy 😀\n   block */ const a = 1; // --pool-policy\n// --pool-policy\nconst b = 2;";
  const code = blankComments(source);
  expect(code).toHaveLength(source.length);
  expect(code.split("\n")).toHaveLength(source.split("\n").length);
  expect(count(source)).toBe(0);
  expect(code).toContain("const a = 1;");
  expect(code.split("\n")[3]).toBe("const b = 2;");
});
