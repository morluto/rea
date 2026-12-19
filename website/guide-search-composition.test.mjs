import assert from "node:assert/strict";
import { test } from "node:test";

const makeElement = () => ({
  children: [],
  events: {},
  textContent: "",
  setAttribute() {},
  focus() {},
  addEventListener(event, handler) {
    this.events[event] = handler;
  },
  append(...elements) {
    this.children.push(...elements);
  },
  replaceChildren() {
    this.children.length = 0;
  },
  get childElementCount() {
    return this.children.length;
  },
});

await test("Escape during IME composition stays available to the input", async (t) => {
  let search;
  const nodes = new Map([
    ['meta[name="guide-search" i]', { content: "/index.json" }],
    [".page-heading .breadcrumb", { after: (element) => (search = element) }],
  ]);
  globalThis.document = {
    baseURI: "https://rea.example/",
    documentElement: { lang: "en" },
    getElementById: () => null,
    querySelector: (selector) => nodes.get(selector) ?? null,
    querySelectorAll: () => [],
    createElement: makeElement,
  };
  t.after(() => delete globalThis.document);
  await import("./public/assets/guide-search.js");

  const [input] = search.children;
  input.value = "query";
  let prevented = false;
  const composing = {
    key: "Escape",
    isComposing: true,
    preventDefault() {
      prevented = true;
    },
  };
  search.events.keydown(composing);
  assert.equal(
    prevented,
    false,
    "composition cancellation keeps its default action",
  );
  assert.equal(input.value, "query");

  const finished = {
    key: "Escape",
    isComposing: false,
    preventDefault() {
      prevented = true;
    },
  };
  search.events.keydown(finished);
  assert.equal(prevented, true);
  assert.equal(input.value, "");
});
