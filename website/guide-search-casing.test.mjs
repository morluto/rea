import assert from "node:assert/strict";
import { test } from "node:test";

await test("Turkish guide search folds ASCII acronyms and preserves Turkish dotted i", async (t) => {
  const makeElement = () => ({
    children: [],
    events: {},
    setAttribute() {},
    addEventListener(event, fn) {
      this.events[event] = fn;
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
  let search;
  const nodes = new Map([
    ['meta[name="guide-search" i]', { content: "/tr/guide-search.json" }],
    [".page-heading .breadcrumb", { after: (element) => (search = element) }],
  ]);
  globalThis.document = {
    baseURI: "https://rea.example/tr/get-started/",
    documentElement: { lang: "tr" },
    getElementById: () => null,
    querySelector: (selector) => nodes.get(selector) ?? null,
    querySelectorAll: () => [],
    createElement: makeElement,
  };
  t.after(() => delete globalThis.document);
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url.pathname, "/tr/guide-search.json");
    return {
      ok: true,
      json: async () => [
        {
          title: "Kurulum kılavuzu",
          path: "/tr/guides/setup/",
          sections: [
            ["IDA kurulumu", "ida"],
            ["Bilgisayarınızı hazırlayın", "computer"],
          ],
        },
      ],
    };
  });
  await import("./public/assets/guide-search.js");
  const [input, , list] = search.children;
  const lookup = async (query) => {
    input.value = query;
    await input.events.input();
    return list.children.map((item) => item.children[0].href.hash);
  };

  assert.deepEqual(await lookup("IDA kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup("ida kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup("BİLGİSAYARINIZI"), ["#computer"]);
  assert.deepEqual(await lookup("BILGISAYARINIZI"), []);
});
