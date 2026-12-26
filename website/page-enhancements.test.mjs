import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const element = (tag, onAttribute) => ({
  tag,
  className: "",
  children: [],
  attributes: {},
  style: {},
  textContent: "",
  classList: { add() {} },
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    onAttribute?.(name, value);
  },
  removeAttribute(name) {
    delete this.attributes[name];
  },
  hasAttribute(name) {
    return Object.hasOwn(this.attributes, name);
  },
  appendChild(child) {
    this.children.push(child);
    return child;
  },
  closest(selector) {
    return selector === ".article-section[id]" ? this.section : null;
  },
  addEventListener(name, handler) {
    this[name] = handler;
  },
});

await test(
  "reading helpers keep English labels when translations fail",
  { timeout: 5000 },
  async (t) => {
    const titles = ["Alpha", "Beta"];
    const headings = titles.map((text) => {
      const heading = element("h2");
      heading.textContent = text;
      heading.section = {
        id: text.toLowerCase(),
        querySelector: (selector) => (selector === "h2" ? heading : null),
        querySelectorAll: (selector) => (selector === "h2" ? [heading] : []),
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
      location: { hash: "", href: "https://rea.tools/guide/" },
      history: { replaceState: t.mock.fn() },
    };
    const saved = { document: globalThis.document, window: globalThis.window };
    globalThis.document = document;
    globalThis.window = window;
    const { promise: translationFailure, resolve: reportFailure } =
      Promise.withResolvers();
    t.mock.method(console, "error", (message, cause) =>
      reportFailure({ message, cause }),
    );
    t.after(() => {
      globalThis.document = saved.document;
      globalThis.window = saved.window;
    });

    await import("./public/assets/page.js");
    const { message, cause } = await translationFailure;

    assert.ok(
      body.children.some((child) => child.className === "scroll-progress"),
    );
    assert.deepEqual(
      headings.map((heading) => heading.children[0]?.attributes["aria-label"]),
      ["Copy link to section: Alpha", "Copy link to section: Beta"],
    );
    assert.equal(message, "Page label translation failed");
    assert.ok(cause instanceof SyntaxError);

    const denied = () => {
      throw new DOMException("Access denied", "NotAllowedError");
    };
    const toast = body.children.find((child) => child.className === "toast");
    t.mock.getter(globalThis, "navigator", () => ({
      clipboard: { writeText: denied },
    }));
    headings[0].children[0].click({ defaultPrevented: false });
    assert.equal(toast.textContent, "Link added to address bar");
    assert.equal(
      window.history.replaceState.mock.calls[0].arguments[2],
      "https://rea.tools/guide/#alpha",
    );
  },
);

await test(
  "helpers start before translations",
  { timeout: 5000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "rea-page-"));
    const source = new URL("./public/assets/page.js", import.meta.url);
    cpSync(source, join(directory, "page.js"));
    cpSync(
      new URL("heading-text.js", source),
      join(directory, "heading-text.js"),
    );
    const fake = 'await gate;\nexport const t = () => "translated";\n';
    const translationModule = pathToFileURL(join(directory, "i18n.js"));
    writeFileSync(translationModule, fake);
    const { promise: labelsUpdated, resolve: recordLabelUpdate } =
      Promise.withResolvers();
    const { promise: gate, resolve: release } = Promise.withResolvers();
    globalThis.gate = gate;
    const positions = [-200, 100, 700];
    const heads = ["A", "B", "C"].map((text, index) => {
      const heading = Object.assign(element("h2"), { textContent: text });
      heading.section = {
        id: text,
        getBoundingClientRect: () => ({ top: positions[index] }),
        querySelector: () => heading,
        querySelectorAll: () => [heading],
      };
      return heading;
    });
    const sections = heads.map((heading) => heading.section);
    const body = element("body");
    const saved = { document: globalThis.document, window: globalThis.window };
    const observers = new Map();
    const article = { after: (nav) => (article.nav = nav) };
    const main = { ...element("main"), querySelector: () => null };
    globalThis.document = {
      body,
      documentElement: { scrollHeight: 2000, clientHeight: 500 },
      createElement: (tag) =>
        element(tag, (name, value) => {
          if (name === "aria-label" && value === "translated")
            recordLabelUpdate();
        }),
      getElementById: (id) => (id === "main" ? main : null),
      querySelector: (selector) => (selector === ".article" ? article : null),
      addEventListener() {},
      querySelectorAll: (selector) =>
        selector === ".article-section[id]" ? sections : [],
    };
    const previous = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback) {
        this.observe = (node) => observers.set(node, callback);
      }
    };
    globalThis.window = {
      addEventListener() {},
      innerHeight: 800,
      scrollY: 200,
      ResizeObserver: globalThis.ResizeObserver,
      requestAnimationFrame: (callback) => callback(),
    };
    t.after(async () => {
      release();
      try {
        await import(translationModule.href);
      } finally {
        if (previous === undefined) delete globalThis.ResizeObserver;
        else globalThis.ResizeObserver = previous;
        Object.assign(globalThis, saved);
        delete globalThis.gate;
        rmSync(directory, { recursive: true, force: true });
      }
    });

    await import(pathToFileURL(join(directory, "page.js")).href);
    const labels = () =>
      heads.map((h) => h.children[0]?.attributes["aria-label"]);
    const label = (text) => `Copy link to section: ${text}`;
    assert.equal(body.children[0].className, "scroll-progress");
    assert.deepEqual(labels(), [label("A"), label("B"), label("C")]);
    const current = () =>
      article.nav.children[1].children.findIndex(
        (item) => item.children[0].attributes["aria-current"] === "true",
      );
    assert.equal(current(), 1);
    positions[1] = 400;
    observers.get(article)?.();
    assert.equal(current(), 0);
    release();
    await labelsUpdated;
    assert.deepEqual(labels(), ["translated", "translated", "translated"]);
  },
);
