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
  const expressions = [
    "function() {} / 2",
    "function named() {} / 2",
    "async function() {} / 2",
    "wrap(function() {} / 2)",
    "(function() {} / 2)",
    "`value: ${function() {} / 2}`",
    "function<T>() {} / 2",
    "function(): number {} / 2",
    "function<T>(): T | undefined {} / 2",
    "function(): () => { label: string } {} / 2",
  ];
  for (const expression of expressions) {
    const source = `const value = ${expression}; // result`;
    const offset = source.indexOf("/ 2");
    const { tokens, comments } = tokenize(source);
    expect(tokens.find(({ start }) => start === offset)).toMatchObject({
      kind: "punct",
      text: "/",
    });
    expect(comments.map(({ text }) => text)).toEqual(["// result"]);
    expect(blankComments(source)).toBe(
      source.replace("// result", " ".repeat(9)),
    );
  }
});

it("keeps function context when blanking comments after earlier tokens", () => {
  const expression = "const value = function<T>(): T {} / 2;";
  const note = " // result";
  for (let i = 24; i < 40; i += 1) {
    const code = "value; ".repeat(i) + expression;
    expect(blankComments(code + note)).toBe(code + " ".repeat(note.length));
  }
});

it("reads a regular expression after a function declaration", () => {
  for (const statement of ["notes.of", "notes?.of", "async"]) {
    const source = `${statement}\nfunction read() {} /label/u.test(name); // result`;
    const offset = source.indexOf("/label");
    const { tokens, comments } = tokenize(source);
    expect(tokens.find(({ start }) => start === offset)?.kind).toBe("regex");
    expect(comments.map(({ text }) => text)).toEqual(["// result"]);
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

it("keeps punctuation separate from decimals and compound operators", () => {
  const source = "@wrap({x:[.5,...xs]}) class C{n=~1;}";
  const { tokens } = tokenize(source);
  expect(tokens.map(({ text }) => text)).toEqual(
    "@ wrap ( { x : [ .5 , ... xs ] } ) class C { n = ~ 1 ; }".split(" "),
  );
  for (const { text, start } of tokens)
    expect(source.slice(start, start + text.length)).toBe(text);
});

it("distinguishes numeric starts from digits inside identifiers", () => {
  const { tokens } = tokenize("this.#x9?.π0 ?? .5e+2 + 0xFFn");
  expect(tokens.map(({ kind, text }) => [kind, text])).toEqual([
    ["id", "this"],
    ["punct", "."],
    ["id", "#x9"],
    ["punct", "?."],
    ["id", "π0"],
    ["punct", "??"],
    ["number", ".5e+2"],
    ["punct", "+"],
    ["number", "0xFFn"],
  ]);
});

it("keeps token offsets across control and Unicode whitespace", () => {
  const source = "\uFEFFπ\v!\f~\u00A0名\u2028=>\r\nx \t  y\u3000";
  const { tokens } = tokenize(source);
  expect(tokens.map(({ text, start }) => [text, start])).toEqual([
    ["π", 1],
    ["!", 3],
    ["~", 5],
    ["名", 7],
    ["=>", 9],
    ["x", 13],
    ["y", 18],
  ]);
});

it("keeps division after an await expression", () => {
  const { tokens } = tokenize("const q = await (load()) / 2;");
  expect(
    tokens.some((token) => token.kind === "punct" && token.text === "/"),
  ).toBe(true);
});

it.each([
  ["const value = a / b;", "const value = a / b;"],
  ['const url = "https://example.org";', 'const url = "https://example.org";'],
  ["a // b", "a     "],
  ["a /* b */ c", "a         c"],
])("blanks only comment spans in %s", (source, expected) => {
  expect(blankComments(source)).toBe(expected);
  expect(blankComments(source, tokenize(source).comments)).toBe(expected);
});

it("keeps tokens after the last comment and blanks its entire span", () => {
  const suffix = "\nconst result = 42";
  for (const prefix of ["// note", "/* note */", "/* outer // inner */"]) {
    const source = prefix + suffix;
    expect(blankComments(source)).toBe(" ".repeat(prefix.length) + suffix);
    expect(tokenize(source).tokens.at(-1)).toEqual({
      kind: "number",
      text: "42",
      start: source.length - 2,
    });
  }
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
