import assert from "node:assert/strict";
import { test } from "node:test";

const searchGuides = async (t, lang, guides) => {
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
  const index = `/${lang}/guide-search.json`;
  const nodes = new Map([
    ['meta[name="guide-search"]', { content: index }],
    [".page-heading .breadcrumb", { after: (element) => (search = element) }],
  ]);
  globalThis.document = {
    baseURI: `https://rea.example/${lang}/get-started/`,
    documentElement: { lang },
    getElementById: () => null,
    querySelector: (selector) => nodes.get(selector) ?? null,
    querySelectorAll: () => [],
    createElement: makeElement,
  };
  t.after(() => delete globalThis.document);
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url.pathname, index);
    return { ok: true, json: async () => guides };
  });
  await import(`./public/assets/guide-search.js?${lang}`);
  const [input, , list] = search.children;
  return async (query) => {
    input.value = query;
    await input.events.input();
    return list.children.map((item) => item.children[0].href.hash);
  };
};

await test("Turkish guide search folds ASCII acronyms and preserves Turkish dotted i", async (t) => {
  const lookup = await searchGuides(t, "tr", [
    {
      title: "Kurulum kılavuzu",
      path: "/tr/guides/setup/",
      sections: [
        ["IDA kurulumu", "ida"],
        ["Bilgisayarınızı hazırlayın", "computer"],
      ],
    },
  ]);

  assert.deepEqual(await lookup("IDA kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup("ida kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup("BİLGİSAYARINIZI"), ["#computer"]);
  assert.deepEqual(await lookup("BILGISAYARINIZI"), []);
});

await test("Greek guide search matches a capital sigma at the end of a query term", async (t) => {
  const lookup = await searchGuides(t, "el", [
    {
      title: "Ρυθμίστε το REA.",
      path: "/el/get-started/",
      sections: [
        ["2. Επιλέξτε βοηθό προγραμματισμού", "choose-agent"],
        ["Χρησιμοποιήστε το REA από τερματικό", "terminal"],
      ],
    },
  ]);

  assert.deepEqual(await lookup("χρησ"), ["#terminal"]);
  assert.deepEqual(await lookup("ΧΡΗΣ"), ["#terminal"]);
  assert.deepEqual(await lookup("ΠΡΟΓΡΑΜΜΑΤΙΣΜΟΎ"), ["#choose-agent"]);
  assert.deepEqual(await lookup("ΠΡΟΓΡΑΜΜΑΤΙΣ"), ["#choose-agent"]);
});
