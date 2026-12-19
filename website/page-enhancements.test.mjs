import assert from "node:assert/strict";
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
