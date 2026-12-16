import { expect, it } from "vitest";

import { graphForJavaScript } from "../../../tests/fixtures/javascriptSemanticGraph.js";
import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

const acquisitionsFor = (call: string) =>
  analyzeJavaScriptSemantics(
    `import { open, openSync, createReadStream } from "node:fs";\nimport { open as openPromise } from "node:fs/promises";\nfunction g(p, cb) { ${call}; }`,
  ).resourceOperations.map(({ kind, method }) => ({ kind, method }));

const partialStreamOperations = (
  method: "createReadStream" | "createWriteStream",
) =>
  expect.arrayContaining([
    expect.objectContaining({
      kind: "acquire",
      method,
      resolution: "partial",
    }),
    expect.objectContaining({
      kind: "release",
      method: "close",
      resolution: "partial",
    }),
  ]);

it.each([
  ["a Python-style read flag", `openSync(p, "rb")`],
  ["a Python-style write flag", `openSync(p, "wb")`],
  ["an append-binary flag", `openSync(p, "ab")`],
  ["a lowercase x flag", `openSync(p, "x")`],
  ["a comma flag", `openSync(p, "r,x")`],
  ["an empty flag", `openSync(p, "")`],
  ["an uppercase flag", `openSync(p, "R")`],
  ["a callback-form read flag", `open(p, "rb", cb)`],
  ["a promise-form read flag", `openPromise(p, "rb")`],
  ["a fractional flag", `openSync(p, 1.5)`],
  ["an int32-overflow flag", `openSync(p, 2147483648)`],
  ["an int32-underflow flag", `openSync(p, -2147483649)`],
  ["a negated fractional flag", `openSync(p, -1.5)`],
  ["a non-finite numeric flag", `openSync(p, 1e400)`],
  ["a NaN flag", `openSync(p, NaN)`],
  ["an Infinity flag", `openSync(p, Infinity)`],
  ["a BigInt flag", `openSync(p, 0n)`],
  ["a true flag", `openSync(p, true)`],
  ["a false flag", `openSync(p, false)`],
  ["an object flag", `openSync(p, {})`],
  ["an array flag", `openSync(p, [])`],
  ["a logical-not flag", `openSync(p, !0)`],
] as const)("emits no acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  ["a read flag", `openSync(p, "r")`],
  ["a read-plus flag", `openSync(p, "r+")`],
  ["an append-plus flag", `openSync(p, "a+")`],
  ["an exclusive write flag", `openSync(p, "wx")`],
  ["a symbolic-link flag", `openSync(p, "sr")`],
  ["an omitted flag", `openSync(p)`],
  ["a computed flag", `openSync(p, flag)`],
  ["a numeric bitmask", `openSync(p, 1)`],
  ["a zero bitmask", `openSync(p, 0)`],
  ["a large bitmask", `openSync(p, 65536)`],
  ["a unary-plus bitmask", `openSync(p, +5)`],
  ["an explicit undefined flag", `openSync(p, undefined)`],
  ["an explicit null flag", `openSync(p, null)`],
  // `void <expr>` is `undefined`, which Node accepts as the default read flag,
  // so the operand must never decide the outcome.
  ["a void flag over a fraction", `openSync(p, void 1.5)`],
  ["a void flag over a string", `openSync(p, void "r")`],
  ["a minimum int32 bitmask", `openSync(p, -2147483648)`],
  ["a negative power-of-two bitmask", `openSync(p, -1073741824)`],
  ["an in-range negative bitmask", `openSync(p, -1)`],
  ["a bitwise-not of zero", `openSync(p, ~0)`],
  ["a bitwise-not of one", `openSync(p, ~1)`],
  ["a maximum int32 bitmask", `openSync(p, 2147483647)`],
  ["a negative-zero flag", `openSync(p, -0)`],
  ["a negative-zero expression flag", `openSync(p, -0.0)`],
  ["a unary-plus zero flag", `openSync(p, +0)`],
  ["a bitwise-not of negative one", `openSync(p, ~-1)`],
  ["a spread before the flag", `openSync(...args, "0600")`],
  ["a spread supplying every argument", `openSync(...args)`],
  ["a spread in the flag slot", `openSync(p, ...flags)`],
  [
    "a spread in the flag that shifts the mode slot",
    `openSync(...args, "r", "0600")`,
  ],
  ["a spread in the mode slot", `openSync(p, "r", ...modes)`],
] as const)("keeps the acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});

it("keeps the callback-form acquisition with an accepted flag", () => {
  expect(acquisitionsFor(`open(p, "r", cb)`)).toEqual([
    { kind: "acquire", method: "open" },
  ]);
});

it("keeps a read stream whose flags option is invalid", () => {
  expect(acquisitionsFor(`createReadStream(p, { flags: "rb" })`)).toEqual([
    { kind: "acquire", method: "createReadStream" },
  ]);
});

it.each([
  ["a negative mode", `openSync("x", "r", -1)`],
  ["a fractional mode", `openSync("x", "r", 1.5)`],
  ["a NaN mode", `openSync("x", "r", NaN)`],
  ["an Infinity mode", `openSync("x", "r", Infinity)`],
  ["an overflowing mode", `openSync("x", "r", 1e21)`],
  ["a boolean mode", `openSync("x", "r", true)`],
  ["a BigInt mode", `openSync("x", "r", 0n)`],
  ["an object mode", `openSync("x", "r", {})`],
  ["an array mode", `openSync("x", "r", [])`],
  ["a non-octal mode string", `openSync("x", "r", "8")`],
  ["an empty mode string", `openSync("x", "r", "")`],
  ["a prefixed mode string", `openSync("x", "r", "0o644")`],
  ["a padded mode string", `openSync("x", "r", " 644 ")`],
  ["a rejected fs/promises mode", `openPromise("x", "r", -1)`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  ["a zero mode", `openSync("x", "r", 0)`, "openSync"],
  ["an octal numeric mode", `openSync("x", "r", 0o644)`, "openSync"],
  ["the largest usable mode", `openSync("x", "r", 2147483647)`, "openSync"],
  ["a negated zero mode", `openSync("x", "r", -0)`, "openSync"],
  ["an octal mode string", `openSync("x", "r", "644")`, "openSync"],
  ["a zero-padded mode string", `openSync("x", "r", "0644")`, "openSync"],
  ["a null mode", `openSync("x", "r", null)`, "openSync"],
  ["an undefined mode", `openSync("x", "r", undefined)`, "openSync"],
  ["a void mode", `openSync("x", "r", void 0)`, "openSync"],
  ["an omitted mode", `openSync("x", "r")`, "openSync"],
  ["a computed mode", `openSync("x", "r", mode)`, "openSync"],
] as const)("keeps the fs acquisition for %s", (_name, call, method) => {
  expect(acquisitionsFor(call)).toEqual([
    { kind: "acquire", method: method ?? "openSync" },
  ]);
});

it.each([
  ["a rejected template flag", `openSync("x", ` + "`bad`" + `)`],
  ["a rejected template mode", `openSync("x", "r", ` + "`8`" + `)`],
  ["an octal mode above uint32", `openSync("x", "r", "40000000000")`],
  ["an octal mode far above uint32", `openSync("x", "r", "777777777777")`],
  ["a mode above uint32", `openSync("x", "r", 4294967296)`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  ["an accepted template flag", `openSync("x", ` + "`r`" + `)`, "openSync"],
  [
    "an interpolated template flag",
    `openSync("x", ` + "`${flag}`" + `)`,
    "openSync",
  ],
  [
    "an accepted template mode",
    `openSync("x", "r", ` + "`644`" + `)`,
    "openSync",
  ],
  [
    "an interpolated template mode",
    `openSync("x", "r", ` + "`${mode}`" + `)`,
    "openSync",
  ],
  ["the uint32 mode boundary", `openSync("x", "r", 2147483647)`, "openSync"],
  [
    "the process-abort mode boundary",
    `openSync("x", "r", 2147483648)`,
    "openSync",
  ],
  [
    "the uint32 octal boundary",
    `openSync("x", "r", "37777777777")`,
    "openSync",
  ],
] as const)("keeps the fs acquisition for %s", (_name, call, method) => {
  expect(acquisitionsFor(call)).toEqual([{ kind: "acquire", method }]);
});

it.each([
  [
    "a zero-padded octal mode above uint32",
    `openSync("x", "r", "0000040000000000")`,
  ],
  ["a negated BigInt flag", `openSync("x", -1n)`],
  ["a unary-plus BigInt flag", `openSync("x", +1n)`],
  ["a negated BigInt mode", `openSync("x", "r", -1n)`],
  ["a unary-plus BigInt mode", `openSync("x", "r", +1n)`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  [
    "a zero-padded octal mode",
    `openSync("x", "r", "00000000000000644")`,
    "openSync",
  ],
  [
    "a shorter zero-padded octal mode",
    `openSync("x", "r", "00000000644")`,
    "openSync",
  ],
] as const)("keeps the fs acquisition for %s", (_name, call, method) => {
  expect(acquisitionsFor(call)).toEqual([{ kind: "acquire", method }]);
});

it.each([
  ["a regex flag", `openSync("x", /r/)`],
  ["a regex mode", `openSync("x", "r", /644/)`],
  ["a negated NaN flag", `openSync("x", -NaN)`],
  ["a unary-plus Infinity flag", `openSync("x", +Infinity)`],
  ["a negated Infinity mode", `openSync("x", "r", -Infinity)`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it("keeps the fs acquisition for a shadowed NaN flag", () => {
  expect(acquisitionsFor(`const NaN = 0o644; openSync("x", NaN)`)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});

it.each([
  ["a negated boolean mode", `openSync("x", "r", -true)`],
  ["a unary-plus bad string mode", `openSync("x", "r", +"bad")`],
  ["a bitwise-not null mode", `openSync("x", "r", ~null)`],
  ["a negated octal-looking string mode", `openSync("x", "r", -"644")`],
  ["a unary-plus bad string flag", `openSync("x", +"bad")`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  ["a negated fractional mode", `openSync("x", "r", -(-1.5))`],
  ["a double-negated fractional flag", `openSync("x", -(-1.5))`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  ["a nested bitwise-not flag", `openSync("x", ~-1)`],
  ["a doubly nested bitwise-not flag", `openSync("x", ~~NaN)`],
  ["a coerced valid mode", `openSync("x", "r", -(~NaN))`],
] as const)("keeps the fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});

it("leaves a bitwise-not NaN flag undecided", () => {
  // `~NaN` is `-1`: in range, and a negative bitmask is accepted on Linux, so the
  // guard must not claim it throws.
  expect(acquisitionsFor(`openSync("x", ~NaN)`)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});

it.each([
  ["a unary-plus boolean mode", `openSync("x", "r", +!0)`],
  ["a unary-plus false mode", `openSync("x", "r", +!1)`],
  ["a unary-plus boolean flag", `openSync("x", +!1)`],
] as const)("keeps the fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});

it("leaves a negated boolean mode undecided", () => {
  // `-!0` is `-1`, which Node rejects, but the outer operator cannot be decided from
  // a boolean marker, so the guard must not claim a throw.
  expect(acquisitionsFor(`openSync("x", "r", -!0)`)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});

/**
 * Review finding: a real `NaN` result and the "not a bitmask" answer must not share a
 * return slot. `staticFlagBits` reports a boolean or string operand as `Number.NaN`,
 * and `unaryOperandNumber` used `Object.is(nested, NaN)` to exclude it — which also
 * discarded an actual numeric `NaN`, so `-(-NaN)` kept a rejected acquisition.
 *
 * Measured on Node 24.22.1:
 *
 *   -(-NaN)  = NaN  -> THREW ERR_OUT_OF_RANGE
 *   +(~NaN)  = -1   -> THREW ERR_OUT_OF_RANGE
 *   ~~NaN    = 0    -> ok
 */
it.each([
  ["a double-negated NaN mode", `openSync("x", "r", -(-NaN))`],
  ["a unary-plus bitwise-not NaN mode", `openSync("x", "r", +(~NaN))`],
  ["a negated fractional mode", `openSync("x", "r", -(-1.5))`],
  ["a negated Infinity mode", `openSync("x", "r", -Infinity)`],
] as const)("emits no fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([]);
});

it.each([
  ["a doubly nested bitwise-not mode", `openSync("x", "r", ~~NaN)`],
  ["a unary-plus boolean mode", `openSync("x", "r", +!0)`],
  ["a negated boolean mode", `openSync("x", "r", -!0)`],
  ["a bitwise-not NaN flag", `openSync("x", ~NaN)`],
] as const)("keeps the fs acquisition for %s", (_name, call) => {
  expect(acquisitionsFor(call)).toEqual([
    { kind: "acquire", method: "openSync" },
  ]);
});
const streamRelationsFor = (options: string) =>
  graphForJavaScript(
    `const fs = require("node:fs"); const s = fs.createReadStream("i", ${options});`,
  ).relations.map(
    ({ relation, resolution }) => `${relation}/${resolution ?? ""}`,
  );

const streamAcquisitionsFor = (call: string) =>
  analyzeJavaScriptSemantics(
    `import fs from "node:fs";\nfunction g(p, opts, n) { ${call}; }`,
  ).resourceOperations.map(({ kind, method }) => ({ kind, method }));

it.each([
  ["a negated BigInt start", `{ start: -1n }`],
  ["a unary-plus BigInt end", `{ end: +1n }`],
  ["an import.meta start", `{ start: import.meta }`],
] as const)("emits no stream acquisition for %s", (_name, options) => {
  expect(streamRelationsFor(options)).not.toContain("acquires/candidate");
  expect(streamRelationsFor(options)).not.toContain("acquires/resolved");
});

it("keeps an undecided member as a candidate", () => {
  // The control: an unreadable member must not be dropped, or the check above
  // could pass by simply emitting nothing.
  expect(streamRelationsFor("{ start: opts }")).toContain("acquires/candidate");
});

it.each(["createReadStream", "createWriteStream"] as const)(
  "retains %s and its release when Object.prototype may intercept option copying",
  (method) => {
    const operations = analyzeJavaScriptSemantics(`
      import fs from "node:fs";
      Object.defineProperty(Object.prototype, "start", { set(value) {}, configurable: true });
      const stream = fs.${method}("input", { start: -1 });
      stream.close();
    `).resourceOperations;
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "acquire", method }),
        expect.objectContaining({ kind: "release", method: "close" }),
      ]),
    );
  },
);

it.each([
  ["createReadStream", "Readable"],
  ["createWriteStream", "Writable"],
] as const)(
  "retains %s when a shared Stream ancestor member is installed",
  (method, ancestor) => {
    const operations = analyzeJavaScriptSemantics(`
      const { Stream } = require("node:stream");
      const fs = require("node:fs");
      Object.defineProperty(Stream.prototype, "start", {
        get() { return 0; },
        set() {},
        configurable: true,
      });
      const stream = fs.${method}("input", { start: -1 });
      stream.close();
    `).resourceOperations;
    expect(operations).toEqual(partialStreamOperations(method));
    expect(ancestor.length).toBeGreaterThan(0);
  },
);

it("retains a read stream when Array.prototype is set to a FileHandle", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    const handle = fs.openSync("input", "r");
    Object.setPrototypeOf(Array.prototype, handle);
    const stream = fs.createReadStream("input", { fd: [] });
    stream.close();
  `).resourceOperations;
  expect(
    operations.filter(
      ({ kind, method }) => kind === "acquire" && method === "createReadStream",
    ),
  ).toHaveLength(1);
});

it("retains a read stream when RegExp.prototype is set to a FileHandle", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    const handle = fs.openSync("input", "r");
    function seed() {}
    Object.setPrototypeOf(RegExp.prototype, handle);
    const stream = fs.createReadStream("input", { fd: /x/ });
    stream.close();
  `).resourceOperations;
  expect(
    operations.filter(
      ({ kind, method }) => kind === "acquire" && method === "createReadStream",
    ),
  ).toHaveLength(1);
});

it("still rejects an fd regexp when RegExp.prototype is untouched", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    function seed() {}
    fs.createReadStream("input", { fd: /x/ });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});
it("still rejects an fd array when Array.prototype is untouched", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    fs.createReadStream("input", { fd: [] });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});
it.each([
  [
    "a default import",
    `import sd from "node:string_decoder";
     sd.StringDecoder = class { write(c) { return String(c); } end() { return ""; } };`,
  ],
  [
    "a named StringDecoder import",
    `import { StringDecoder } from "node:string_decoder";
     StringDecoder.extra = 1;`,
  ],
] as const)(
  "retains a read stream when the decoder is replaced through %s",
  (_label, setup) => {
    const operations = analyzeJavaScriptSemantics(`
      ${setup}
      import fs from "node:fs";
      Buffer.isEncoding = () => true;
      const stream = fs.createReadStream("input", { encoding: "nope" });
      stream.close();
    `).resourceOperations;
    expect(operations.filter(({ kind }) => kind === "acquire")).toHaveLength(1);
  },
);
it("retains a read stream mutated through the stream root export", () => {
  const operations = analyzeJavaScriptSemantics(`
    const Stream = require("node:stream");
    const fs = require("node:fs");
    Object.defineProperty(Stream.prototype, "start", {
      get() { return 0; },
      set() {},
      configurable: true,
    });
    const stream = fs.createReadStream("input", { start: -1 });
    stream.close();
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        method: "createReadStream",
        resolution: "partial",
      }),
    ]),
  );
});
it("retains a read stream mutated through the events root export", () => {
  const operations = analyzeJavaScriptSemantics(`
    const EventEmitter = require("node:events");
    const fs = require("node:fs");
    Object.defineProperty(EventEmitter.prototype, "start", {
      get() { return 0; },
      set() {},
      configurable: true,
    });
    const stream = fs.createReadStream("input", { start: -1 });
    stream.close();
  `).resourceOperations;
  expect(operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "acquire",
        method: "createReadStream",
        resolution: "partial",
      }),
      expect.objectContaining({ kind: "release", method: "close" }),
    ]),
  );
});

it.each([
  [
    "a replaced StringDecoder and an admitting Buffer.isEncoding",
    `const sd = require("node:string_decoder");
     sd.StringDecoder = class { write(c) { return String(c); } end() { return ""; } };
     Buffer.isEncoding = () => true;`,
    true,
  ],
  [
    "an admitting Buffer.isEncoding only",
    "Buffer.isEncoding = () => true;",
    false,
  ],
  [
    "a replaced StringDecoder only",
    `const sd = require("node:string_decoder");
     sd.StringDecoder = class { write(c) { return String(c); } end() { return ""; } };`,
    false,
  ],
] as const)(
  "read stream encoding acceptance with %s",
  (_label, setup, expectKept) => {
    const operations = analyzeJavaScriptSemantics(`
      ${setup}
      const fs = require("node:fs");
      const stream = fs.createReadStream("input", { encoding: "nope" });
      stream.close();
    `).resourceOperations;
    const acquisitions = operations.filter(({ kind }) => kind === "acquire");
    expect(acquisitions).toHaveLength(expectKept ? 1 : 0);
  },
);
it.each([
  ["a named Stream import", `import { Stream } from "node:stream";`, "Stream"],
  [
    "a named EventEmitter import",
    `import { EventEmitter } from "node:events";`,
    "EventEmitter",
  ],
] as const)(
  "retains a read stream mutated through %s",
  (_label, importLine, ancestor) => {
    const operations = analyzeJavaScriptSemantics(`
      ${importLine}
      import fs from "node:fs";
      Object.defineProperty(${ancestor}.prototype, "start", {
        get() { return 0; },
        set() {},
        configurable: true,
      });
      const stream = fs.createReadStream("input", { start: -1 });
      stream.close();
    `).resourceOperations;
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "acquire",
          method: "createReadStream",
          resolution: "partial",
        }),
        expect.objectContaining({ kind: "release", method: "close" }),
      ]),
    );
  },
);
it("retains a write stream when Buffer is mutated through its prototype constructor", () => {
  const operations = analyzeJavaScriptSemantics(`
    const { Buffer: B } = require("node:buffer");
    const fs = require("node:fs");
    B.prototype.constructor.isEncoding = () => true;
    const stream = fs.createWriteStream("input", { encoding: "nope" });
    stream.close();
  `).resourceOperations;
  expect(operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "acquire",
        method: "createWriteStream",
      }),
      expect.objectContaining({ kind: "release", method: "close" }),
    ]),
  );
});
it("keeps native rejection when the other stream prototype changes or the change is later", () => {
  for (const setup of [
    'Object.defineProperty(fs.WriteStream.prototype, "start", { set(value) {} }); fs.createReadStream("input", { start: -1 });',
    'fs.createReadStream("input", { start: -1 }); Object.defineProperty(fs.ReadStream.prototype, "start", { set(value) {} });',
  ]) {
    const operations = analyzeJavaScriptSemantics(
      `const fs = require("node:fs"); ${setup}`,
    ).resourceOperations;
    expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
  }
});

it.each([
  ["createReadStream", "ReadStream"],
  ["createWriteStream", "WriteStream"],
] as const)(
  "retains %s when its constructor may be replaced",
  (method, constructor) => {
    const operations = analyzeJavaScriptSemantics(`
    import fs from "node:fs";
    const Native = fs.${constructor};
    fs.${constructor} = class extends Native { constructor(p, opts) { super(p, { ...opts, start: 0 }); } };
    const stream = fs.${method}("input", { start: -1 });
    stream.close();
  `).resourceOperations;
    expect(operations).toEqual(partialStreamOperations(method));
  },
);

it("still rejects a bad read option when only the write constructor changed", () => {
  const operations = analyzeJavaScriptSemantics(`
    import fs from "node:fs";
    fs.WriteStream = Custom;
    fs.createReadStream("input", { start: -1 });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});

it.each([
  ["ReadStream", "createReadStream"],
  ["WriteStream", "createWriteStream"],
] as const)(
  "retains %s prototype effects through named imports",
  (constructor, method) => {
    const operations = analyzeJavaScriptSemantics(`
    import fs, { ${constructor} } from "node:fs";
    Object.defineProperty(${constructor}.prototype, "start", { get() { return 0; }, set(value) {} });
    const stream = fs.${method}("input", { start: -1 });
    stream.close();
  `).resourceOperations;
    expect(operations).toEqual(partialStreamOperations(method));
  },
);

it.each([
  ["ReadStream", "createReadStream", "FileReadStream", "Readable"],
  ["WriteStream", "createWriteStream", "FileWriteStream", "Writable"],
] as const)(
  "retains %s after shared constructor escapes or inherited mutations",
  (constructor, method, alias, parent) => {
    for (const setup of [
      `import { ${constructor} } from "node:fs"; configure(${constructor});`,
      `Object.defineProperty(fs.${alias}.prototype, "start", { get() { return 0; }, set(value) {} });`,
      `Object.defineProperty(require("node:stream").${parent}.prototype, "start", { get() { return 0; }, set(value) {} });`,
      `import { ${parent} } from "node:stream"; Object.defineProperty(${parent}.prototype, "start", { get() { return 0; }, set(value) {} });`,
    ]) {
      const preamble = setup.includes('require("node:stream")')
        ? 'const fs = require("node:fs");'
        : 'import fs from "node:fs";';
      const operations = analyzeJavaScriptSemantics(
        `${preamble} ${setup} const stream = fs.${method}("input", { start: -1 }); stream.close();`,
      ).resourceOperations;
      expect(operations, setup).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "acquire", method }),
          expect.objectContaining({ kind: "release", method: "close" }),
        ]),
      );
    }
  },
);

it.each([
  ["Readable", "createReadStream"],
  ["Writable", "createWriteStream"],
] as const)(
  "retains %s when its export is replaced before stream initialization",
  (parent, method) => {
    const operations = analyzeJavaScriptSemantics(`
      const stream = require("node:stream");
      stream.${parent} = wrapper;
      const fs = require("node:fs");
      const handle = fs.${method}("input", { highWaterMark: -1 });
      handle.close();
    `).resourceOperations;
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "acquire", method }),
        expect.objectContaining({ kind: "release", method: "close" }),
      ]),
    );
  },
);

it("retains write streams when the named Buffer constructor escapes", () => {
  const operations = analyzeJavaScriptSemantics(
    `import fs from "node:fs"; import { Buffer as B } from "node:buffer"; configure(B); const stream = fs.createWriteStream("input", { encoding: "nope" }); stream.close();`,
  ).resourceOperations;
  expect(operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "acquire", method: "createWriteStream" }),
      expect.objectContaining({ kind: "release", method: "close" }),
    ]),
  );
});

it("keeps native rejection after unrelated prototype or local binding changes", () => {
  for (const setup of [
    'const { Writable } = require("node:stream"); Object.defineProperty(Writable.prototype, "start", { set(value) {} });',
    'let { ReadStream } = require("node:fs"); ReadStream = Custom;',
    "fs.FileReadStream = Custom;",
  ]) {
    const operations = analyzeJavaScriptSemantics(
      `const fs = require("node:fs"); ${setup} fs.createReadStream("input", { start: -1 });`,
    ).resourceOperations;
    expect(
      operations.filter(({ kind }) => kind === "acquire"),
      setup,
    ).toEqual([]);
  }
});

it.each([
  "Buffer.isEncoding = () => true",
  "globalThis.Buffer.isEncoding = () => true",
  "const { Buffer: B } = require('node:buffer'); B.isEncoding = () => true",
  "import { Buffer as B } from 'node:buffer'; B.isEncoding = () => true",
  "import * as b from 'node:buffer'; b.Buffer.isEncoding = () => true",
])("retains write streams after validator mutation: %s", (setup) => {
  const operations = analyzeJavaScriptSemantics(`
    ${setup.startsWith("import") ? 'import fs from "node:fs";' : 'const fs = require("node:fs");'} ${setup};
    const stream = fs.createWriteStream("input", { encoding: "nope" });
    stream.close();
  `).resourceOperations;
  expect(operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "acquire", method: "createWriteStream" }),
      expect.objectContaining({ kind: "release", method: "close" }),
    ]),
  );
});

it.each([
  "Buffer.isEncoding = () => true",
  "globalThis.Buffer.isEncoding = () => true",
  "const { Buffer: B } = require('node:buffer'); B.isEncoding = () => true",
  "import { Buffer as B } from 'node:buffer'; B.isEncoding = () => true",
])(
  "retains read streams with a boxed encoding after validator mutation: %s",
  (setup) => {
    const operations = analyzeJavaScriptSemantics(`
    ${setup.startsWith("import") ? 'import fs from "node:fs";' : 'const fs = require("node:fs");'} ${setup};
    const stream = fs.createReadStream("input", { encoding: new String("utf8") });
    stream.close();
  `).resourceOperations;
    expect(operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "acquire",
          method: "createReadStream",
        }),
        expect.objectContaining({ kind: "release", method: "close" }),
      ]),
    );
  },
);

it("keeps independent rejection and later or unrelated validator writes precise", () => {
  for (const body of [
    'fs.createWriteStream("input", { encoding: "nope" }); Buffer.isEncoding = () => true;',
    'Buffer.other = 1; fs.createWriteStream("input", { encoding: "nope" });',
    'Buffer.isEncoding = () => true; fs.createWriteStream("input", { start: -1, encoding: "nope" });',
    'Buffer.isEncoding = () => true; fs.createReadStream("input", { encoding: "nope" });',
  ]) {
    const operations = analyzeJavaScriptSemantics(
      `const fs = require("node:fs"); ${body}`,
    ).resourceOperations;
    expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
  }
});

it.each([
  ["ReadStream", "createReadStream"],
  ["WriteStream", "createWriteStream"],
] as const)(
  "retains %s acquisition and release when its prototype intercepts start",
  (constructor, method) => {
    const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    Object.defineProperty(fs.${constructor}.prototype, "start", { get() { return 0; }, set(value) {} });
    const stream = fs.${method}("input", { start: -1 });
    stream.close();
  `).resourceOperations;
    expect(operations).toEqual(partialStreamOperations(method));
  },
);

it.each(["createReadStream", "createWriteStream"] as const)(
  "does not attribute %s to fs after mutating the result of defineProperty",
  (method) => {
    const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    const alias = Object.defineProperty(fs, "tag", { value: 1 });
    alias.${method} = () => null;
    const stream = fs.${method}("input");
    stream.close();
  `).resourceOperations;
    expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
  },
);

it.each(["createReadStream", "createWriteStream"] as const)(
  "keeps descriptor-installed accessors conservative for %s",
  (method) => {
    for (const [descriptor, use] of [
      [`get: function () { this.${method} = () => null; }`, "fs.tag;"],
      [`set: function (_) { this.${method} = () => null; }`, "fs.tag = 1;"],
    ]) {
      const operations = analyzeJavaScriptSemantics(`
        const fs = require("node:fs");
        Object.defineProperty(fs, "tag", { ${descriptor} });
        ${use}
        const stream = fs.${method}("input");
        stream.close();
      `).resourceOperations;
      expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
    }
  },
);

it("checks the constructor at the factory call even when the factory was saved earlier", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    const read = fs.createReadStream;
    fs.ReadStream = Custom;
    const stream = read("input", { start: -1 });
    stream.close();
  `).resourceOperations;
  expect(operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "acquire", method: "createReadStream" }),
      expect.objectContaining({ kind: "release", method: "close" }),
    ]),
  );
});

it("still rejects a bad option when the matching constructor changes afterward", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    fs.createReadStream("input", { start: -1 });
    fs.ReadStream = Custom;
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});

it("retains a stream when its constructor is replaced through a module alias", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("fs");
    const alias = require("node:fs");
    alias.ReadStream = Custom;
    fs.createReadStream("input", { start: -1 });
  `).resourceOperations;
  expect(operations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "acquire", method: "createReadStream" }),
    ]),
  );
});

it("retains a stream when Object.defineProperty replaces its constructor through a module alias", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("fs");
    const alias = require("node:fs");
    Object.defineProperty(alias, "ReadStream", { value: Custom });
    const stream = fs.createReadStream("input", { start: -1 });
    stream.close();
  `).resourceOperations;
  expect(operations).toEqual(partialStreamOperations("createReadStream"));
});

it("keeps native rejection when Object.defineProperty changes an unrelated fs slot", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    Object.defineProperty(fs, "WriteStream", { value: Custom });
    fs.createReadStream("input", { start: -1 });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});

it("does not trust a replaced Object.defineProperty as a confined mutation", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    Object.defineProperty = patched;
    Object.defineProperty(fs, "WriteStream", { value: Custom });
    fs.createReadStream("input", { start: -1 });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});

it("does not attribute a redefined factory to the native built-in", () => {
  const operations = analyzeJavaScriptSemantics(`
    const fs = require("node:fs");
    Object.defineProperty(fs, "createReadStream", { value: Custom });
    fs.createReadStream("input", { start: 0 });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});

it("still rejects a bad option when a prototype change is definitely later", () => {
  const operations = analyzeJavaScriptSemantics(`
    import fs from "node:fs";
    fs.createReadStream("input", { start: -1 });
    Object.defineProperty(Object.prototype, "start", { set(value) {}, configurable: true });
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toEqual([]);
});

it("retains a bad option when prototype mutation timing crosses a callable", () => {
  const operations = analyzeJavaScriptSemantics(`
    import fs from "node:fs";
    function configure() { Object.defineProperty(Object.prototype, "start", { set(value) {}, configurable: true }); }
    function open() { return fs.createReadStream("input", { start: -1 }); }
  `).resourceOperations;
  expect(operations.filter(({ kind }) => kind === "acquire")).toHaveLength(1);
});

it.each(["createReadStream", "createWriteStream"] as const)(
  "rejects boxed numeric and encoding values for %s while leaving constructed fd unknown",
  (method) => {
    for (const member of [
      "start: new Number(0)",
      "highWaterMark: new Number(0)",
      "encoding: new String('utf8')",
    ])
      expect(streamAcquisitionsFor(`fs.${method}(p, { ${member} })`)).toEqual(
        [],
      );
    expect(
      streamAcquisitionsFor(`fs.${method}(p, { end: new Number(0) })`),
    ).toHaveLength(method === "createReadStream" ? 0 : 1);
    expect(
      streamAcquisitionsFor(`fs.${method}(p, { fd: new Handle() })`),
    ).toHaveLength(1);
  },
);

it.each(["createReadStream", "createWriteStream"] as const)(
  "keeps %s and its close when delete may evaluate to false",
  (method) => {
    const operations = analyzeJavaScriptSemantics(`
      const fs = require("node:fs");
      function open(p) {
        const o = {};
        Object.defineProperty(o, "x", { value: 1 });
        const stream = fs.${method}(p, { encoding: delete o.x });
        stream.close();
      }
    `).resourceOperations;
    const acquire = operations.find(
      (operation) => operation.kind === "acquire",
    );
    const release = operations.find(
      (operation) => operation.kind === "release",
    );
    expect(acquire).toMatchObject({ kind: "acquire", method });
    expect(release).toMatchObject({ kind: "release", method: "close" });
    expect(release?.linkedResourceIds).toContain(acquire?.resourceId);
  },
);

it.each([
  ["a negative start", `fs.createReadStream(p, {start: -1})`],
  ["a fractional start", `fs.createReadStream(p, {start: 1.5})`],
  ["a NaN start", `fs.createReadStream(p, {start: NaN})`],
  ["an Infinity start", `fs.createReadStream(p, {start: Infinity})`],
  ["a string start", `fs.createReadStream(p, {start: "10"})`],
  ["a null start", `fs.createReadStream(p, {start: null})`],
  ["a boolean start", `fs.createReadStream(p, {start: true})`],
  ["a BigInt start", `fs.createReadStream(p, {start: 1n})`],
  ["a negative end", `fs.createReadStream(p, {end: -1})`],
  ["a fractional end", `fs.createReadStream(p, {end: 1.5})`],
  ["a string end", `fs.createReadStream(p, {end: "x"})`],
  ["a null end", `fs.createReadStream(p, {end: null})`],
  ["a start above the end", `fs.createReadStream(p, {start: 10, end: 2})`],
  ["a negative fd", `fs.createReadStream(p, {fd: -1})`],
  ["a fractional fd", `fs.createReadStream(p, {fd: 1.5})`],
  ["a string fd", `fs.createReadStream(p, {fd: "x"})`],
  ["a negative high-water mark", `fs.createReadStream(p, {highWaterMark: -1})`],
  [
    "a fractional high-water mark",
    `fs.createReadStream(p, {highWaterMark: 1.5})`,
  ],
  ["a string high-water mark", `fs.createReadStream(p, {highWaterMark: "x"})`],
  ["an unknown encoding", `fs.createReadStream(p, {encoding: "nope"})`],
  ["a numeric encoding", `fs.createReadStream(p, {encoding: 5})`],
  ["a truthy boolean encoding", `fs.createReadStream(p, {encoding: true})`],
  ["a write-stream negative start", `fs.createWriteStream(p, {start: -1})`],
  ["a write-stream fractional start", `fs.createWriteStream(p, {start: 1.5})`],
  ["a write-stream string start", `fs.createWriteStream(p, {start: "x"})`],
  ["a write-stream negative fd", `fs.createWriteStream(p, {fd: -1})`],
  [
    "a write-stream negative high-water mark",
    `fs.createWriteStream(p, {highWaterMark: -1})`,
  ],
  ["a write-stream numeric encoding", `fs.createWriteStream(p, {encoding: 5})`],
] as const)("emits no stream acquisition for %s", (_name, call) => {
  expect(streamAcquisitionsFor(call)).toEqual([]);
});

it.each([
  [
    "a descriptor with an unknown prototype",
    `fs.createReadStream(p, {fd: {__proto__: opts}})`,
  ],
  [
    "a copied prototype setter",
    `fs.createReadStream(p, {["__proto__"]: {set start(v) {}}, start: -1})`,
  ],
  [
    "a spread that may supply a prototype setter",
    `fs.createReadStream(p, {...opts, start: -1})`,
  ],
  [
    "a computed key that may be a prototype setter",
    `fs.createWriteStream(p, {[n]: opts, start: -1})`,
  ],
  ["a zero start", `fs.createReadStream(p, {start: 0})`],
  ["a negative zero start", `fs.createReadStream(p, {start: -0})`],
  ["an undefined start", `fs.createReadStream(p, {start: undefined})`],
  ["a zero end", `fs.createReadStream(p, {end: 0})`],
  ["an end equal to the start", `fs.createReadStream(p, {start: 2, end: 2})`],
  ["an end above the start", `fs.createReadStream(p, {start: 2, end: 10})`],
  ["a null fd", `fs.createReadStream(p, {fd: null})`],
  ["a null high-water mark", `fs.createReadStream(p, {highWaterMark: null})`],
  ["a known encoding", `fs.createReadStream(p, {encoding: "utf8"})`],
  [
    "an upper-case known encoding",
    `fs.createReadStream(p, {encoding: "UTF8"})`,
  ],
  ["an empty encoding", `fs.createReadStream(p, {encoding: ""})`],
  ["a null encoding", `fs.createReadStream(p, {encoding: null})`],
  ["a zero encoding", `fs.createReadStream(p, {encoding: 0})`],
  ["a false encoding", `fs.createReadStream(p, {encoding: false})`],
  ["an unvalidated flags value", `fs.createReadStream(p, {flags: 123})`],
  ["an unvalidated mode value", `fs.createReadStream(p, {mode: -1})`],
  ["an ignored end on a write stream", `fs.createWriteStream(p, {end: -1})`],
  ["an unreadable start", `fs.createReadStream(p, {start: n})`],
  ["no options object", `fs.createReadStream(p)`],
] as const)("keeps the stream acquisition for %s", (_name, call) => {
  expect(streamAcquisitionsFor(call)).toEqual([
    {
      kind: "acquire",
      method: call.includes("createWriteStream")
        ? "createWriteStream"
        : "createReadStream",
    },
  ]);
});
it.each([
  [`fs.createReadStream(p, {start: 10, end: 2})`],
  [`fs.createReadStream(p, {start: Infinity})`],
  [`fs.createReadStream(p, {end: -Infinity})`],
  [`fs.createReadStream(p, {end: NaN})`],
  [`fs.createReadStream(p, {start: ~0})`],
  [`fs.createReadStream(p, {end: ~0})`],
  [`fs.createReadStream(p, {start: !0})`],
  [`fs.createReadStream(p, {start: !1})`],
  [`fs.createReadStream(p, {start: typeof 1})`],
  [`fs.createReadStream(p, {start: 9007199254740992})`],
  [`fs.createReadStream(p, {end: 9007199254740992})`],
  [`fs.createReadStream(p, {fd: 2147483648})`],
  [`fs.createReadStream(p, {fd: -2147483648})`],
  [`fs.createWriteStream(p, {fd: 2147483648})`],
  [`fs.createReadStream(p, {highWaterMark: Infinity})`],
  [`fs.createReadStream(p, {highWaterMark: NaN})`],
  [`fs.createReadStream(p, {start: []})`],
  [`fs.createReadStream(p, {start: {}})`],
  [`fs.createReadStream(p, {start: () => {}})`],
  [`fs.createReadStream(p, {start: /x/})`],
] as const)("emits no stream acquisition for %s", (call) => {
  expect(streamAcquisitionsFor(call)).toEqual([]);
});

it.each([
  [
    "a write stream ignoring end",
    `fs.createWriteStream(p, {start: 10, end: 2})`,
  ],
  [
    "a write stream ignoring a negative end",
    `fs.createWriteStream(p, {end: -1})`,
  ],
  [
    "a write stream ignoring an infinite end",
    `fs.createWriteStream(p, {end: Infinity})`,
  ],
  ["an infinite end", `fs.createReadStream(p, {end: Infinity})`],
  ["an overflowing end", `fs.createReadStream(p, {end: 1e400})`],
  [
    "an infinite end above a start",
    `fs.createReadStream(p, {start: 5, end: Infinity})`,
  ],
  ["a complemented minus one", `fs.createReadStream(p, {start: ~-1})`],
  ["a complemented uint32 max", `fs.createReadStream(p, {start: ~4294967295})`],
  ["a void start", `fs.createReadStream(p, {start: void 0})`],
  [
    "an offset at the safe-integer ceiling",
    `fs.createReadStream(p, {start: 9007199254740991})`,
  ],
  ["a descriptor at int32 max", `fs.createReadStream(p, {fd: 2147483647})`],
  [
    "a descriptor above int32 on a write stream",
    `fs.createWriteStream(p, {fd: 2147483647})`,
  ],
  [
    "a high-water mark above int32",
    `fs.createReadStream(p, {highWaterMark: 2147483648})`,
  ],
  [
    "a high-water mark of 1e21",
    `fs.createReadStream(p, {highWaterMark: 1e21})`,
  ],
] as const)("keeps the stream acquisition for %s", (_name, call) => {
  expect(streamAcquisitionsFor(call)).toHaveLength(1);
});
it.each([
  [`fs.createReadStream(p, {get reset(){this.start=0}, start:-1})`],
  [`fs.createReadStream(p, {get reset(){}, start:-1})`],
  [`fs.createReadStream(p, {start:-1, get z(){}})`],
  [`fs.createReadStream(p, {get z(){this.highWaterMark=-1}, highWaterMark:0})`],
  [`fs.createWriteStream(p, {get reset(){this.start=0}, start:-1})`],
] as const)("leaves a getter-bearing options literal undecided: %s", (call) => {
  expect(streamAcquisitionsFor(call)).toHaveLength(1);
});

it.each([
  [`fs.createReadStream(p, {set x(v){}, start:-1})`],
  [`fs.createReadStream(p, {reset(){this.start=0}, start:-1})`],
  [`fs.createReadStream(p, {start:-1})`],
] as const)(
  "still decides a literal whose accessors do not run: %s",
  (call) => {
    expect(streamAcquisitionsFor(call)).toEqual([]);
  },
);
it("treats a computed string-key getter as eager", () => {
  expect(
    streamAcquisitionsFor(
      `fs.createReadStream(p, {get ["reset"](){this.start=0}, start:-1})`,
    ),
  ).toHaveLength(1);
  expect(
    streamAcquisitionsFor(
      `fs.createReadStream(p, {get ["reset"](){}, start:-1})`,
    ),
  ).toHaveLength(1);
});

it.each([
  [`fs.createReadStream(p, {start(){}})`],
  [`fs.createReadStream(p, {end(){}})`],
  [`fs.createReadStream(p, {fd(){}})`],
  [`fs.createReadStream(p, {highWaterMark(){}})`],
  [`fs.createReadStream(p, {start: class{}})`],
  [`fs.createReadStream(p, {start: function*(){}})`],
  [`fs.createReadStream(p, {encoding(){}})`],
] as const)("emits no acquisition for a method-valued member: %s", (call) => {
  expect(streamAcquisitionsFor(call)).toEqual([]);
});

it.each([
  [`fs.createReadStream(p, {encoding: -1})`],
  [`fs.createReadStream(p, {encoding: 1.5})`],
  [`fs.createReadStream(p, {encoding: Infinity})`],
  [`fs.createReadStream(p, {encoding: -Infinity})`],
  [`fs.createReadStream(p, {encoding: {}})`],
  [`fs.createReadStream(p, {encoding: []})`],
] as const)(
  "emits no acquisition for a truthy non-string encoding: %s",
  (call) => {
    expect(streamAcquisitionsFor(call)).toEqual([]);
  },
);

it.each([
  [`fs.createReadStream(p, {encoding: NaN})`],
  [`fs.createReadStream(p, {encoding: -0})`],
  [`fs.createReadStream(p, {encoding: 0})`],
  [`fs.createReadStream(p, {encoding: ""})`],
  [`fs.createReadStream(p, {encoding: false})`],
] as const)("keeps the acquisition for a falsy encoding: %s", (call) => {
  expect(streamAcquisitionsFor(call)).toHaveLength(1);
});
it.each([
  [`fs.createReadStream(p, {encoding: !1})`],
  [`fs.createReadStream(p, {encoding: ~-1})`],
  [`fs.createReadStream(p, {encoding: \`utf8\`})`],
  [`fs.createReadStream(p, {encoding: \`ut\${"f8"}\`})`],
  [`fs.createReadStream(p, {encoding: \`nope\${"x"}\`})`],
] as const)(
  "keeps the acquisition for a skipped or undecided encoding: %s",
  (call) => {
    expect(streamAcquisitionsFor(call)).toHaveLength(1);
  },
);

it.each([
  [`fs.createReadStream(p, {encoding: !0})`],
  [`fs.createReadStream(p, {encoding: ~0})`],
  [`fs.createReadStream(p, {encoding: typeof 1})`],
  [`fs.createReadStream(p, {encoding: /x/})`],
  [`fs.createWriteStream(p, {encoding: /x/})`],
] as const)(
  "emits no acquisition for a truthy non-string encoding: %s",
  (call) => {
    expect(streamAcquisitionsFor(call)).toEqual([]);
  },
);

it.each([
  ["an import.meta encoding", `{ encoding: import.meta }`],
  ["an import.meta start", `{ start: import.meta }`],
] as const)("emits no stream acquisition for %s", (_name, options) => {
  expect(streamRelationsFor(options)).not.toContain("acquires/candidate");
});

it.each([
  ["a nested unary BigInt start", `{ start: -(-1n) }`],
  ["a nested unary BigInt end", `{ end: +(+2n) }`],
  ["a BigInt encoding", `{ encoding: -1n }`],
] as const)("emits no stream acquisition for %s", (_name, options) => {
  expect(streamRelationsFor(options)).not.toContain("acquires/candidate");
});

it("keeps a zero BigInt encoding as not given", () => {
  expect(
    streamRelationsFor(`{ encoding: -0n }`).some((relation) =>
      relation.startsWith("acquires/"),
    ),
  ).toBe(true);
});

it.each([
  ["a bitwise-not zero encoding", `{ encoding: ~0n }`],
  ["a bitwise-not minus-one start", `{ start: ~-1n }`],
  ["a unary-plus BigInt encoding", `{ encoding: +1n }`],
] as const)("emits no stream acquisition for %s", (_name, options) => {
  expect(streamRelationsFor(options)).not.toContain("acquires/candidate");
});

it("keeps a bitwise-not minus-one encoding, which evaluates to zero", () => {
  expect(
    streamRelationsFor(`{ encoding: ~-1n }`).some((relation) =>
      relation.startsWith("acquires/"),
    ),
  ).toBe(true);
});

it("keeps an fd supplied through import.meta", () => {
  expect(
    streamRelationsFor(`{ fd: import.meta, autoClose: false }`).some(
      (relation) => relation.startsWith("acquires/"),
    ),
  ).toBe(true);
});
