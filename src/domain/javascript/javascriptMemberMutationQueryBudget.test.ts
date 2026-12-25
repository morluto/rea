import { describe, expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";
import { onlyCallable } from "./javascriptSemanticAnalysis.fixture.js";

const tightPrecision = { alias_selections: 1 };

const analyze = (body: string, precision?: typeof tightPrecision) => {
  const ir = analyzeJavaScriptSemantics(
    `export function result(unknown, n) { ${body} }`,
    precision,
  );
  return {
    ir,
    value: onlyCallable(ir, "result").returnSites[0]?.value,
  };
};

const aliasChain = (root: string, length: number): string =>
  Array.from(
    { length },
    (_, index) =>
      `const ${root}${String(index + 1)} = ${index === 0 ? root : `${root}${String(index)}`};`,
  ).join(" ");

it.each([
  ["unrelated", "const other = { set selected(value) {} };", "", "literal"],
  [
    "reachable",
    "",
    "set selected(value) { unknown(this.watched); },",
    "unknown",
  ],
])(
  "preserves receiver effects for repeated writes when the setter is %s",
  (_name, declaration, setter, status) => {
    const { ir, value } = analyze(`
      ${declaration}
      const watched = { number: 7 };
      const base = { ${setter} watched };
      const holder = { value: base };
      const alias = holder.value;
      alias[n] = 1;
      alias[n] = 2;
      alias[n] = 3;
      return watched.number;
    `);
    expect(ir.coverage.status).toBe("complete");
    expect(value).toMatchObject(
      status === "literal" ? { status, value: 7 } : { status },
    );
  },
);

describe("a member-mutation query that outgrows its state budget", () => {
  it("completes with a disclosed bound instead of refusing the source", () => {
    const { ir, value } = analyze(
      `const shared = { x: 1 };
       const a = { v: shared, next: null };
       const b = { v: shared, next: a };
       a.next = b;
       let s = a;
       for (let i = 0; i < n; i++) { s = s.next; s.v.x = i; }
       return shared.x;`,
      tightPrecision,
    );
    expect(ir.coverage).toMatchObject({
      status: "partial",
      resourceLimits: expect.arrayContaining(["alias-selections"]),
    });
    expect(value?.status).not.toBe("literal");
  });

  it("escapes a value stored by a collapsed write", () => {
    const body = `const y = { v: 1 };
       const x = {};
       ${aliasChain("x", 12)}
       x12.a = y;
       unknown(x);
       return y.v;`;
    const collapsed = analyze(body, tightPrecision);
    expect(collapsed.ir.coverage.resourceLimits).toContain("alias-selections");
    expect(collapsed.value?.status).not.toBe("literal");
  });

  it("escapes a value stored into the receiver of a collapsed escape", () => {
    const body = `const y = { v: 1 };
       const x = {};
       x.a = y;
       ${aliasChain("x", 12)}
       unknown(x12);
       return y.v;`;
    const collapsed = analyze(body, tightPrecision);
    expect(collapsed.ir.coverage.resourceLimits).toContain("alias-selections");
    expect(collapsed.value?.status).not.toBe("literal");
  });

  it("covers a dense cluster once for every query that collapses into it", () => {
    const source = `export function result(unknown, n) {
      const shared = { x: 1 };
      const a = { v: shared, next: null };
      const b = { v: shared, next: a };
      const c = { v: shared, next: b };
      a.next = c;
      let s = a; let u = b; let w = c;
      for (let i = 0; i < n; i++) { s = s.next; u = s.next; w = u.next; s = w; }
      ${Array.from(
        { length: 100 },
        (_, index) => `unknown(${["s", "u", "w"][index % 3] ?? "s"}.next);`,
      ).join(" ")}
      return shared.x;
    }`;
    const ir = analyzeJavaScriptSemantics(source, tightPrecision, {
      aliasStates: 3_000,
      source: "request",
    });
    expect(ir.coverage.resourceLimits).toContain("alias-selections");
    expect(onlyCallable(ir, "result").returnSites[0]?.value?.status).not.toBe(
      "literal",
    );
  });

  it("expands the assignments of a dense cluster once for all escaping calls", () => {
    const variables = 40;
    const names = Array.from(
      { length: variables },
      (_, index) => `a${String(index)}`,
    );
    const source = `export function result(unknown, n) {
      const shared = { x: 1 };
      const root = { v: shared };
      ${names.map((name) => `let ${name} = root;`).join(" ")}
      while (n--) { ${names
        .map(
          (name, index) =>
            `${name} = n ? ${names[(index + 1) % variables]!} : (n, ${names[(index + 7) % variables]!});
             ${name} = n || ${names[(index + 3) % variables]!};`,
        )
        .join(" ")} }
      ${Array.from(
        { length: 200 },
        (_, index) => `unknown(${names[index % variables]!});`,
      ).join(" ")}
      return shared.x;
    }`;
    const ir = analyzeJavaScriptSemantics(source, tightPrecision, {
      aliasStates: 8_000,
      source: "request",
    });
    expect(ir.coverage.resourceLimits).toContain("alias-selections");
    expect(onlyCallable(ir, "result").returnSites[0]?.value?.status).not.toBe(
      "literal",
    );
  });

  it.each([
    ["an array rest copy", "const [...copy] = [y, y];"],
    ["an object rest copy", "const { ...copy } = { a: y };"],
    ["an iterated value", "let copy; for (const item of [y]) copy = item;"],
    ["a spread copy", "const copy = [...[y]];"],
  ])("escapes a value reached through %s", (_name, declaration) => {
    const { ir, value } = analyze(
      `const y = { v: 1 };
       ${declaration}
       ${aliasChain("copy", 12)}
       unknown(copy12);
       return y.v;`,
      tightPrecision,
    );
    expect(ir.coverage.resourceLimits).toContain("alias-selections");
    expect(value?.status).not.toBe("literal");
  });

  it("follows a long chain of projected aliases without nesting a walk per link", () => {
    const links = 1_500;
    const { ir, value } = analyze(
      `const b0 = { v: 1 };
       ${Array.from(
         { length: links },
         (_, index) =>
           `const a${String(index + 1)} = { p: b${String(index)} }; const b${String(index + 1)} = a${String(index + 1)}.p;`,
       ).join(" ")}
       unknown(b${String(links)});
       return b0.v;`,
      tightPrecision,
    );
    expect(ir.coverage.resourceLimits).toContain("alias-selections");
    expect(value?.status).not.toBe("literal");
  });

  it("leaves a query within its budget exact and undisclosed", () => {
    const { ir, value } = analyze(
      `const y = { v: 1 };
       const x = {};
       ${aliasChain("x", 3)}
       x3.a = y;
       return y.v;`,
    );
    expect(ir.coverage.resourceLimits ?? []).not.toContain("alias-selections");
    expect(value).toMatchObject({ status: "literal", value: 1 });
  });
});

describe("recursive calls in sources with dynamic imports", () => {
  it("closes a mutual return cycle and retains its non-recursive alternative", () => {
    const ir = analyzeJavaScriptSemantics(
      `const lazy = () => import("./page.js");
       export function result(n) {
         const shared = { x: 1 };
         function first(i) { return i ? second(i - 1) : shared; }
         function second(i) { return first(i); }
         second(n).x = 2;
         return shared.x;
       }`,
      undefined,
      { aliasStates: 256, source: "request" },
    );
    expect(ir.coverage.resourceLimits ?? []).not.toContain("alias-selections");
    expect(onlyCallable(ir, "result").returnSites[0]?.value).toMatchObject({
      status: "unknown",
    });
  });

  it.each([
    ["shared", { status: "unknown" }],
    ["{}", { status: "literal", value: 1 }],
  ] as const)(
    "collapses a growing call projection with %s at its base",
    (base, expected) => {
      const ir = analyzeJavaScriptSemantics(
        `const lazy = () => import("./page.js");
         export function result(n) {
           const shared = { x: 1 };
           function child(i) { return i ? child(i - 1).next : { next: ${base} }; }
           child(n).next.x = 2;
           return shared.x;
         }`,
        tightPrecision,
        { aliasStates: 256, source: "request" },
      );
      expect(ir.coverage.resourceLimits).toContain("alias-selections");
      expect(onlyCallable(ir, "result").returnSites[0]?.value).toMatchObject(
        expected,
      );
    },
  );
});
