import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

const emitterAtLine = (
  operations: ReturnType<typeof analyzeJavaScriptSemantics>["eventOperations"],
  line: number,
) => {
  const matches = operations.filter(
    (entry) => entry.location.start.line === line,
  );
  expect(matches).toHaveLength(1);
  const operation = matches[0];
  if (operation === undefined)
    throw new Error(`Missing event operation on line ${line}`);
  expect(operation.resolution).toBe("partial");
  return operation.emitterKey;
};

const emitters = (source: string) => {
  const ir = analyzeJavaScriptSemantics(source);
  expect(ir.coverage.status).toBe("complete");
  const groups = new Map<string, string[]>();
  for (const { emitterKey, method, resolution } of ir.eventOperations)
    groups.set(emitterKey, [
      ...(groups.get(emitterKey) ?? []),
      `${method}:${resolution}`,
    ]);
  return [...groups.values()];
};

it("shares each class receiver side across members without joining static and instance fields", () => {
  expect(
    emitters(`class E {
      field = this.on('ready', handler);
      constructor() { this.emit('ready'); }
      get value() { return this.emit('ready'); }
      #remove() { this.off('ready', handler); }
      run() { (() => this.emit('ready'))(); }
      static field = this.on('ready', handler);
      static { this.emit('ready'); }
      static run() { this.off('ready', handler); }
    }`),
  ).toEqual([
    [
      "on:partial",
      "emit:partial",
      "emit:partial",
      "off:partial",
      "emit:partial",
    ],
    ["on:partial", "emit:partial", "off:partial"],
  ]);
});

it("retains separate static and instance candidate families across local inheritance", () => {
  const ir = analyzeJavaScriptSemantics(
    [
      "class Base {",
      "  run() { this.on('ready', handler); }",
      "  static run() { this.on('ready', handler); }",
      "}",
      "class Child extends Base {",
      "  run() { this.emit('ready'); }",
      "  static run() { this.emit('ready'); }",
      "}",
      "class Other { run() { this.emit('ready'); } }",
    ].join("\n"),
  );
  expect(ir.coverage.status).toBe("complete");
  const emitterAt = (line: number) => emitterAtLine(ir.eventOperations, line);
  expect(ir.eventOperations).toHaveLength(5);
  expect(emitterAt(2)).toBe(emitterAt(6));
  expect(emitterAt(3)).toBe(emitterAt(7));
  expect(emitterAt(2)).not.toBe(emitterAt(3));
  expect(emitterAt(9)).not.toBe(emitterAt(2));
  expect(emitterAt(9)).not.toBe(emitterAt(3));
});

it.each([
  "flag ? Base : Other",
  "Base || Other",
  "flag ? Base : external",
  "(0, Base)",
])("retains possible local base event links for %s", (base) => {
  const groups = emitters(`
    class Base { run() { this.on('ready', handler); } }
    class Other { run() { this.off('ready', handler); } }
    class Child extends (${base}) { run() { this.emit('ready'); } }
  `);
  expect(groups[0]).toContain("on:partial");
  expect(groups[0]).toContain("emit:partial");
  expect(groups.flat()).toHaveLength(3);
  expect(groups).toHaveLength(base.includes("Other") ? 1 : 2);
});

it("does not join classes merely because they name the same unknown external base", () => {
  expect(
    emitters(`
      class A extends external { field = this.on(name, handler); }
      class B extends external { field = this.emit('ready'); }
    `),
  ).toEqual([["on:unresolved"], ["emit:partial"]]);
});

it("keeps nested ordinary functions separate while member arrows inherit their class side", () => {
  expect(
    emitters(`class E {
      field = () => this.on('ready', handler);
      run() {
        (() => this.emit('ready'))();
        function inner() { this.emit('ready'); }
      }
      static field = () => this.on('ready', handler);
      static run() { (() => this.emit('ready'))(); }
    }`),
  ).toEqual([
    ["on:partial", "emit:partial"],
    ["emit:partial"],
    ["on:partial", "emit:partial"],
  ]);
});

it("keeps class definition expressions outside member receiver families", () => {
  const ir = analyzeJavaScriptSemantics(`function install() {
      this.on('ready', handler);
      @decorate(this.emit('ready'))
      class E extends (this.emit('ready'), Base) {
        @decorate(this.emit('ready'))
        run() { this.on('ready', handler); }
        [this.emit('ready')]() {
          this.emit('ready');
        }
        [this.emit('ready')] =
          this.emit('ready');
      }
    }`);
  expect(ir.coverage.status).toBe("complete");
  expect(ir.eventOperations).toHaveLength(9);
  const emitterAt = (line: number) => emitterAtLine(ir.eventOperations, line);
  const outer = emitterAt(2);
  for (const line of [3, 4, 5, 7, 10]) expect(emitterAt(line)).toBe(outer);
  const member = emitterAt(6);
  expect(member).not.toBe(outer);
  for (const line of [8, 11]) expect(emitterAt(line)).toBe(member);
});

it("evaluates computed object-method keys in the enclosing receiver", () => {
  const ir = analyzeJavaScriptSemantics(`function install() {
      this.on('ready', handler);
      return {
        [this.emit('ready')]() {
          this.emit('ready');
        }
      };
    }`);
  expect(ir.coverage.status).toBe("complete");
  expect(ir.eventOperations).toHaveLength(3);
  const outer = emitterAtLine(ir.eventOperations, 2);
  expect(emitterAtLine(ir.eventOperations, 4)).toBe(outer);
  expect(emitterAtLine(ir.eventOperations, 5)).not.toBe(outer);
});

it("terminates cyclic class candidates with partial event links", () => {
  expect(
    emitters(`
      class A extends B { run() { this.on('ready', handler); } }
      class B extends A { run() { this.emit('ready'); } }
    `),
  ).toEqual([["on:partial", "emit:partial"]]);
});

it("retains candidate links through a long local class chain", () => {
  const classes = ["class C0 { run() { this.on('ready', handler); } }"];
  for (let index = 1; index <= 500; index++)
    classes.push(`class C${index} extends C${index - 1} {}`);
  classes.push("class Child extends C500 { run() { this.emit('ready'); } }");
  expect(emitters(classes.join("\n"))).toEqual([
    ["on:partial", "emit:partial"],
  ]);
});
