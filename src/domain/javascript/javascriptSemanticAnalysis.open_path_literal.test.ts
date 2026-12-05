import { openSync } from "node:fs";
import { expect, it } from "vitest";

import {
  analyzeJavaScriptSemantics,
  analyzeParsedJavaScriptSemantics,
} from "./javascriptSemanticAnalysis.js";
import { parseJavaScriptSource } from "./javascriptSourceParser.js";

const acquisitions = (path: string, parameter = "p") => {
  const result = analyzeJavaScriptSemantics(`
    import { open, openSync } from "node:fs";
    import { open as openPromise } from "node:fs/promises";
    async function use(${parameter}, bytes, values) {
      const sync = openSync(${path}, "r");
      open(${path}, "r", () => {});
      const promise = await openPromise(${path}, "r");
      promise.close();
    }
  `);
  expect(result.coverage.status).toBe("complete");
  return result.resourceOperations;
};

it.each([
  ["false", false],
  ["null", null],
  ["42", 42],
  ["0n", 0n],
  ["-42", -42],
  ["+42", 42],
  ["!false", true],
  ["void 0", undefined],
  ["undefined", undefined],
  ["NaN", NaN],
  ["Infinity", Infinity],
  [String.raw`"a\0b"`, "a\0b"],
  ["`a\\0b`", "a\0b"],
] as const)(
  "does not acquire a file for the rejected path %s",
  (source, value) => {
    expect(() => Reflect.apply(openSync, undefined, [value, "r"])).toThrow(
      TypeError,
    );
    expect(acquisitions(source)).toEqual([]);
  },
);

it.each([
  '"input.txt"',
  "`input.txt`",
  "p",
  "bytes",
  'Buffer.from("input.txt")',
  'new URL("file:///input.txt")',
  "typeof p",
  "...values",
])("keeps a potentially accepted path %s undecided", (source) => {
  expect(
    acquisitions(source).map(({ kind, method }) => ({ kind, method })),
  ).toEqual([
    { kind: "acquire", method: "openSync" },
    { kind: "acquire", method: "open" },
    { kind: "acquire", method: "open" },
    { kind: "release", method: "close" },
  ]);
});

it.each(["undefined", "NaN", "Infinity"])(
  "keeps a path supplied by a parameter named %s undecided",
  (parameter) => {
    expect(acquisitions(parameter, parameter)).toHaveLength(4);
  },
);

it.each(["undefined", "NaN", "Infinity"])(
  "retains an acquisition when direct eval may supply the path through %s",
  (name) => {
    const parsed = parseJavaScriptSource(
      `function use() {
        const { openSync } = require("node:fs");
        eval("var ${name} = 'input.txt'");
        const fd = openSync(${name}, "r");
      }`,
      "entry.cjs",
    );
    if (parsed === null) throw new Error("Expected a CommonJS fixture");
    const result = analyzeParsedJavaScriptSemantics(parsed);
    expect(result.coverage.status).toBe("complete");
    expect(
      result.resourceOperations.map(({ kind, method }) => ({ kind, method })),
    ).toEqual([{ kind: "acquire", method: "openSync" }]);
  },
);

it("does not report file effects when the path argument is omitted", () => {
  expect(() => Reflect.apply(openSync, undefined, [])).toThrow(TypeError);
  const result = analyzeJavaScriptSemantics(`
    import { open, openSync } from "node:fs";
    import { open as openPromise } from "node:fs/promises";
    open();
    openSync();
    const handle = await openPromise();
    handle.close();
  `);
  expect(result.coverage.status).toBe("complete");
  expect(result.resourceOperations).toEqual([]);
});

it("keeps a stream's fd override separate from open's path validation", () => {
  const result = analyzeJavaScriptSemantics(`
    import { createReadStream } from "node:fs";
    const stream = createReadStream(false, { fd: suppliedFd });
    stream.destroy();
  `);
  expect(result.resourceOperations.map(({ kind }) => kind)).toEqual([
    "acquire",
    "release",
  ]);
});

it("retains candidate acquisitions when an unknown loader may supply open", () => {
  const parsed = parseJavaScriptSource(
    `const other = require("node:fs/promises");
     const handle = other.open(false, "r");`,
    "entry.MJS",
  );
  if (parsed === null) throw new Error("Expected an unknown-loader fixture");
  const result = analyzeParsedJavaScriptSemantics(parsed);
  expect(result.coverage.status).toBe("complete");
  expect(result.resourceOperations).toContainEqual(
    expect.objectContaining({
      kind: "acquire",
      method: "open",
      builtinAuthority: "candidate",
    }),
  );
});
