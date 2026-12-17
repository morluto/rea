import { describe, expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const worklets = (source: string) => {
  const analysis = analyzeJavaScriptStaticSource(source);
  expect(analysis.parse_error_count).toBe(0);
  return analysis.references
    .filter(({ kind }) => kind === "worklet")
    .map(({ specifier, expression }) => ({ specifier, expression }));
};

const moduleUrl = 'new URL("./processor.js?v=2", import.meta.url)';

describe("worklet module load identity", () => {
  it.each([
    [
      'CSS.paintWorklet.addModule("HTTPS://fixture-user:fixture-value@cdn.example:443/dots.js?v=1@home#paint")',
      'CSS.paintWorklet.addModule("HTTPS://cdn.example:443/dots.js?v=1@home#paint")',
    ],
    [
      'CSS.paintWorklet.addModule(new URL("https://" + "fixture-user:fixture-value" + "@cdn.example/dots.js", import.meta.url))',
      'CSS.paintWorklet.addModule(new URL("https://" + "" + "cdn.example/dots.js", import.meta.url))',
    ],
    [
      'new AudioContext().audioWorklet.addModule("./sounds@studio/processor.js?v=1@home")',
      'new AudioContext().audioWorklet.addModule("./sounds@studio/processor.js?v=1@home")',
    ],
  ])(
    "excludes transport credentials from unresolved expression %s",
    (source, expression) => {
      expect(worklets(source)).toEqual([{ specifier: null, expression }]);
    },
  );

  it("excludes userinfo from an extracted URL specifier", () => {
    expect(
      worklets(
        'CSS.paintWorklet.addModule(new URL("https://fixture-user:fixture-value@cdn.example/dots.js?v=1@home", import.meta.url));',
      ),
    ).toEqual([
      {
        specifier: "https://cdn.example/dots.js?v=1@home",
        expression: null,
      },
    ]);
  });

  it.each([
    ["", "CSS.paintWorklet.addModule"],
    ["", "window.CSS.layoutWorklet.addModule"],
    ["", "globalThis.CSS.animationWorklet.addModule"],
    ["", "CSS?.paintWorklet?.addModule"],
    ["", 'CSS["paintWorklet"]["addModule"]'],
    ["", "new AudioContext().audioWorklet.addModule"],
    [
      "",
      "new window.AudioContext({ sampleRate: 48000 }).audioWorklet.addModule",
    ],
    ["const context = new AudioContext(); ", "context.audioWorklet.addModule"],
    [
      "const context = new OfflineAudioContext(1, 128, 44100); ",
      "context?.audioWorklet.addModule",
    ],
    [
      "const context = new AudioContext(); const alias = context; context.unrelated = 1; ",
      "alias.audioWorklet.addModule",
    ],
  ])("resolves a module-relative URL for %s%s", (prefix, callee) => {
    expect(worklets(`${prefix}${callee}(${moduleUrl});`)).toEqual([
      { specifier: "./processor.js?v=2", expression: null },
    ]);
  });

  it.each([
    'const CSS = vendor; CSS.paintWorklet.addModule("./p.js");',
    'import CSS from "vendor"; CSS.paintWorklet.addModule("./p.js");',
    'vendor.paintWorklet.addModule("./p.js");',
    'CSS.otherWorklet.addModule("./p.js");',
    'CSS.paintWorklet[method]("./p.js");',
    'CSS.paintWorklet.addModule = load; CSS.paintWorklet.addModule("./p.js");',
    'CSS.paintWorklet = vendor; CSS.paintWorklet.addModule("./p.js");',
    'function load(context) { return context.audioWorklet.addModule("./p.js"); }',
    'class Player { load() { return this.context.audioWorklet.addModule("./p.js"); } }',
    'const context = new Vendor(); context.audioWorklet.addModule("./p.js");',
    'const AudioContext = Vendor; new AudioContext().audioWorklet.addModule("./p.js");',
    'import { AudioContext } from "vendor"; new AudioContext().audioWorklet.addModule("./p.js");',
    'let context = new AudioContext(); context = vendor; context.audioWorklet.addModule("./p.js");',
    'const context = new AudioContext(); context.audioWorklet = vendor; context.audioWorklet.addModule("./p.js");',
    'const context = new AudioContext(); context.audioWorklet.addModule = load; context.audioWorklet.addModule("./p.js");',
    'const context = new AudioContext(); Object.assign(context.audioWorklet, { addModule: load }); context.audioWorklet.addModule("./p.js");',
    'const context = new AudioContext(); patch(context); context.audioWorklet.addModule("./p.js");',
    'const context = new AudioContext(); context.audioWorklet.__proto__.addModule = load; context.audioWorklet.addModule("./p.js");',
    'const context = new AudioContext(); context.audioWorklet.__proto__ = { addModule: load }; context.audioWorklet.addModule("./p.js");',
    'CSS.paintWorklet.__proto__.addModule = load; CSS.paintWorklet.addModule("./p.js");',
    'CSS.paintWorklet.__proto__ = { addModule: load }; CSS.paintWorklet.addModule("./p.js");',
    'AudioWorklet.prototype.addModule = load; new AudioContext().audioWorklet.addModule("./p.js");',
    'AudioContext.prototype.audioWorklet = vendor; new AudioContext().audioWorklet.addModule("./p.js");',
  ])("does not attribute a replaced or unproven API: %s", (source) => {
    expect(worklets(source)).toEqual([]);
  });

  describe.each([
    "CSS.paintWorklet",
    "CSS.layoutWorklet",
    "CSS.animationWorklet",
    "new AudioContext().audioWorklet",
    "const context = new AudioContext(); context.audioWorklet",
  ])("inherited addModule of %s", (receiver) => {
    const load = `${receiver}.addModule(${moduleUrl});`;

    it("resolves after a write to an unrelated shared member", () => {
      expect(worklets(`Worklet.prototype.unrelated = load; ${load}`)).toEqual([
        { specifier: "./processor.js?v=2", expression: null },
      ]);
    });

    it.each([
      "Worklet.prototype.addModule = load;",
      "Object.assign(Worklet.prototype, { addModule: load });",
      "patch(Worklet.prototype);",
      "eval(code);",
    ])("is not attributed after %s", (change) => {
      expect(worklets(`${change} ${load}`)).toEqual([]);
    });
  });

  it.each([
    "CSS.paintWorklet.addModule",
    "new AudioContext().audioWorklet.addModule",
  ])(
    "retains the expression when the module-relative URL is unknown: %s",
    (callee) => {
      for (const argument of [
        '"./processor.js"',
        'new URL("./processor.js", document.baseURI)',
        'new URL("/processor.js", import.meta.url)',
        "URL.createObjectURL(blob)",
      ]) {
        const expression = `${callee}(${argument})`;
        expect(worklets(`${expression};`)).toEqual([
          { specifier: null, expression },
        ]);
      }
    },
  );
});
