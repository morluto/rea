import { describe, expect, it } from "vitest";

import { analyzeCommonJsStaticFixture } from "../../../tests/fixtures/javascriptCommonJsAnalysis.js";

const SET_PROPERTY =
  "function set(object,path,value){for(let i=0;i<path.length;i++){const key=path[i];" +
  "if(i===path.length-1)object[key]=value;else if(!isObject(object[key]))object[key]={};object=object[key]}}" +
  "function isObject(value){return typeof value==='object'}exports.set=set;";
const WINDOW =
  'const {BrowserWindow}=require("electron");new BrowserWindow({});';

const analyze = (source: string) =>
  analyzeCommonJsStaticFixture(`${SET_PROPERTY}${source}${WINDOW}`, {
    alias_selections: 64,
  });

describe("a path setter whose receiver walk runs out of alias selections", () => {
  it.each([
    ["nothing else", ""],
    ["a factory parameter named module", "(module=>set(module,q,1))({});"],
    ["a local named require", "function load(require){set(require,q,1)}"],
    ["module.exports", "module.exports.set=set;"],
    ["a CommonJS check", "if(typeof module==='object')exports.host=1;"],
    ["named process members", "set({},[process.platform],1);"],
    ["the process module", 'set(require("node:process"),["title"],1);'],
    ["constructed code", "new Function('self',code)(set);"],
    ["a relative chunk", 'require("./"+chunk);'],
    ["a function's own arguments", "function f(){set(arguments[2],q,1)}"],
  ])("keeps Electron identity beside %s", (_name, source) => {
    const analysis = analyze(source);
    expect(analysis.parse_error_count).toBe(0);
    expect(
      analysis.analysis_coverage.examination.semantic_resource_limits,
    ).toContain("alias-selections");
    expect(analysis.electron.browser_windows).toHaveLength(1);
    expect(analysis.electron.browser_windows[0]).not.toHaveProperty(
      "loader_authority",
    );
  });

  it.each([
    ["the module object", "set(module,q,1);"],
    ["an aliased module object", "const m=module;set(m,q,1);"],
    ["a returned module object", "const get=()=>module;set(get(),q,1);"],
    ["the wrapper arguments", "set(arguments[2],q,1);"],
    [
      "the wrapper arguments in an arrow",
      "const get=()=>arguments[2];set(get(),q,1);",
    ],
    ["the main module", "set(process.mainModule,q,1);"],
    [
      "the main module by path",
      'set(process,"mainModule.require".split("."),1);',
    ],
    ["a computed process member", "set(process[key],q,1);"],
    ["require.main", "set(require.main,q,1);"],
    ["the require cache", "set(require.cache[id],q,1);"],
    ["an aliased require", "const load=require;set(load.main,q,1);"],
    ["the module constructor", 'set(require("module")._cache,q,1);'],
    ["a computed module load", "set(require(name)._cache,q,1);"],
    ["a dynamic import", "import(name).then(m=>set(m,q,1));"],
    ["created loaders", 'set(process.getBuiltinModule("os"),q,1);'],
    ["direct eval", 'set(eval("module"),q,1);'],
    ["indirect eval", "(0,eval)(code);"],
  ])("leaves Electron unproven when code can reach %s", (_name, source) => {
    const analysis = analyze(source);
    expect(analysis.parse_error_count).toBe(0);
    expect(
      analysis.electron.browser_windows.filter(
        ({ loader_authority: authority }) => authority !== "candidate",
      ),
    ).toEqual([]);
  });

  it.each([
    ["a call result", "let node=load(id);", 1],
    [
      "a call result or a new object",
      "let node=load(id);if(node===null)node={};",
      1,
    ],
    [
      "a call that returns the module object",
      "const own=()=>module;let node=own();",
      0,
    ],
    [
      "a call beside a module mention",
      "exports.host=module;let node=load(id);",
      0,
    ],
  ] as const)("follows %s", (_name, setup, expected) => {
    const analysis = analyzeCommonJsStaticFixture(
      `function load(id){return JSON.parse(id)}${setup}for(const key of q){node[key]=1;node=node[key]}${WINDOW}`,
    );
    expect(analysis.electron.browser_windows).toHaveLength(expected);
  });

  it("keeps the stricter answer for a receiver that starts at a local object", () => {
    const loop = "for(const key of q){local[key]=1;local=local[key]}";
    const identity = (setup: string) =>
      analyzeCommonJsStaticFixture(`let local={};${setup}${loop}${WINDOW}`)
        .electron.browser_windows.length;
    expect(identity("")).toBe(1);
    expect(identity("Function(code)();")).toBe(0);
    expect(identity("Object.prototype.host=process.mainModule;")).toBe(0);
  });
});
