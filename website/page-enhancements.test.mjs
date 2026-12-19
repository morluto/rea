import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const element = (tag, onAppend) => ({
  tag,
  className: "",
  children: [],
  attributes: {},
  style: {},
  textContent: "",
  classList: { add() {} },
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  },
  appendChild(child) {
    this.children.push(child);
    onAppend?.();
    return child;
  },
  addEventListener() {},
});

await test(
  "reading helpers keep English labels when translations fail",
  { timeout: 5000 },
  async (t) => {
    const titles = ["Alpha", "Beta"];
    const anchorAppends = titles.map(() => Promise.withResolvers());
    const headings = titles.map((text, index) => {
      const heading = element("h2", anchorAppends[index].resolve);
      heading.textContent = text;
      heading.section = {
        id: text.toLowerCase(),
        querySelector: (selector) => (selector === "h2" ? heading : null),
        getBoundingClientRect: () => ({ top: 0 }),
      };
      return heading;
    });
    const body = element("body");
    const document = {
      body,
      documentElement: { scrollHeight: 1000, clientHeight: 500 },
      createElement: element,
      getElementById: (id) =>
        id === "website-messages" ? { textContent: "{" } : null,
      querySelector: () => null,
      querySelectorAll: (selector) =>
        selector === ".article-section[id]"
          ? headings.map((heading) => heading.section)
          : [],
    };
    const window = {
      addEventListener() {},
      clearTimeout() {},
      setTimeout: () => 0,
      requestAnimationFrame: (callback) => callback(),
      scrollY: 0,
      innerHeight: 800,
      location: { hash: "" },
      history: { replaceState() {} },
    };
    const saved = { document: globalThis.document, window: globalThis.window };
    globalThis.document = document;
    globalThis.window = window;
    const errors = [];
    const log = console.error;
    console.error = (...args) => errors.push(args);
    t.after(() => {
      globalThis.document = saved.document;
      globalThis.window = saved.window;
      console.error = log;
    });

    await import("./public/assets/page.js");
    await Promise.all(anchorAppends.map(({ promise }) => promise));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.ok(
      body.children.some((child) => child.className === "scroll-progress"),
    );
    assert.deepEqual(
      headings.map((heading) => heading.children[0]?.attributes["aria-label"]),
      ["Copy link to section: Alpha", "Copy link to section: Beta"],
    );
    assert.ok(errors.some((args) => String(args[0]).includes("translation")));
  },
);

await test("helpers start before translations", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rea-page-"));
  const source = new URL("./public/assets/page.js", import.meta.url);
  cpSync(source, join(directory, "page.js"));
  const fake = 'await gate;\nexport const t = () => "translated";\n';
  writeFileSync(join(directory, "i18n.js"), fake);
  const { promise: gate, resolve: release } = Promise.withResolvers();
  globalThis.gate = gate;
  const heads = ["A", "B"].map((text) => {
    const heading = Object.assign(element("h2"), { textContent: text });
    heading.section = { id: text, querySelector: () => heading };
    return heading;
  });
  const sections = heads.map((heading) => heading.section);
  const body = element("body");
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = {
    body,
    documentElement: { scrollHeight: 500, clientHeight: 500 },
    createElement: element,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: (selector) =>
      selector === ".article-section[id]" ? sections : [],
  };
  globalThis.window = { addEventListener() {} };
  t.after(() => {
    release();
    Object.assign(globalThis, saved);
    delete globalThis.gate;
    rmSync(directory, { recursive: true, force: true });
  });

  await import(join(directory, "page.js"));
  const labels = () =>
    heads.map((h) => h.children[0]?.attributes["aria-label"]);
  const label = (text) => `Copy link to section: ${text}`;
  assert.equal(body.children[0].className, "scroll-progress");
  assert.deepEqual(labels(), [label("A"), label("B")]);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(labels(), ["translated", "translated"]);
});
