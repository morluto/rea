import { expect, it } from "vitest";

import { analyzeJavaScriptSemantics } from "./javascriptSemanticAnalysis.js";

it.each(["execute", "{execute}", "...execute", "execute = () => 'DEFAULT'"])(
  "lets %s parameters shadow a named function expression",
  (parameter) => {
    const ir = analyzeJavaScriptSemantics(
      `const task = function execute(${parameter}) { return execute(); };`,
    );
    const call = ir.callSites[0];
    expect(call?.calleeCallableIds).toEqual([]);
    expect(call?.resolution).toBe("unresolved");
    const bindings = ir.bindings.filter(({ name }) => name === "execute");
    expect(bindings).toHaveLength(2);
    expect(bindings.map(({ kind }) => kind).sort()).toEqual([
      "function",
      "parameter",
    ]);
  },
);

it.each(["var", "let", "const"])(
  "lets body %s declarations shadow a named function expression",
  (kind) => {
    const ir = analyzeJavaScriptSemantics(`const task = function execute() {
    ${kind} execute = () => 'LOCAL';
    return execute();
  };`);
    const local = ir.callables.find(
      ({ location }) => location.start.line === 2,
    );
    expect(ir.callSites[0]?.calleeCallableIds).toEqual([local?.callableId]);
    expect(ir.callSites[0]?.resolution).toBe("exact");
  },
);

it("preserves recursive function-name resolution without leaking the name", () => {
  const ir = analyzeJavaScriptSemantics(`const task = function execute(depth) {
    return depth === 0 ? 'DONE' : execute(depth - 1);
  };
  execute();`);
  const own = ir.callables.find(({ name }) => name === "execute");
  expect(ir.callSites[0]?.calleeCallableIds).toEqual([own?.callableId]);
  expect(ir.callSites[1]?.calleeCallableIds).toEqual([]);
});

it("retains an unshadowed function name in parameter defaults", () => {
  const ir = analyzeJavaScriptSemantics(
    `const task = function execute(value = execute()) { return value; };`,
  );
  const own = ir.callables.find(({ name }) => name === "execute");
  expect(ir.callSites[0]?.calleeCallableIds).toEqual([own?.callableId]);
});

it("names callables assigned to prototype, member, object, and class properties while leaving computed keys unnamed", () => {
  const ir = analyzeJavaScriptSemantics(`
    function plain() {}
    const fromVar = function () {};
    Foo.prototype.memberFn = function () {};
    Foo.prototype.memberArrow = () => {};
    obj.plainProp = function () {};
    obj["literalMember"] = () => {};
    obj[dynamicKey] = () => {};
    const objLit = {
      propFn: function () {},
      propArrow: () => {},
      ["literalProp"]: () => {},
      [dynamicProp]: () => {},
      methodShort() {},
    };
    class Holder {
      fieldArrow = () => {};
      #privateArrow = () => {};
    }
    export default function () {}
  `);

  expect(ir.callables.map(({ kind, name }) => ({ kind, name }))).toEqual([
    { kind: "function", name: "plain" },
    { kind: "function", name: "fromVar" },
    { kind: "function", name: "memberFn" },
    { kind: "arrow", name: "memberArrow" },
    { kind: "function", name: "plainProp" },
    { kind: "arrow", name: "literalMember" },
    { kind: "arrow", name: null },
    { kind: "function", name: "propFn" },
    { kind: "arrow", name: "propArrow" },
    { kind: "arrow", name: "literalProp" },
    { kind: "arrow", name: null },
    { kind: "method", name: "methodShort" },
    { kind: "class", name: "Holder" },
    { kind: "arrow", name: "fieldArrow" },
    { kind: "arrow", name: "#privateArrow" },
    { kind: "function", name: null },
  ]);
});
