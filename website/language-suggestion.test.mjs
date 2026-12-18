import assert from "node:assert/strict";
import { test } from "node:test";

const editions = ["en", "hi", "ur-Latn", "zh-CN", "zh-TW"];
const cases = [
  [
    "tries the next preference when Urdu is requested in Arabic script",
    ["ur-Arab-PK", "hi-IN", "en"],
    "hi",
  ],
  [
    "offers Roman Urdu for a Latin-script Urdu preference",
    ["ur-Latn-PK", "en"],
    "ur-Latn",
  ],
  [
    "falls back by language when no script is specified",
    ["ur-PK", "en"],
    "ur-Latn",
  ],
  [
    "keeps the existing Traditional Chinese match",
    ["zh-Hant-HK", "en"],
    "zh-TW",
  ],
  [
    "continues to the next preference when an unsupported script has a Unicode extension",
    ["ur-Arab-PK-u-nu-arab", "hi-IN", "en"],
    "hi",
  ],
  [
    "follows an explicit Simplified Chinese script over the Hong Kong region",
    ["zh-Hans-HK", "en"],
    "zh-CN",
  ],
  [
    "tries the next preference when Chinese is explicitly requested in Latin script",
    ["zh-Latn-CN", "hi-IN", "en"],
    "hi",
  ],
  [
    "uses the Hong Kong region without an explicit script",
    ["zh-HK", "en"],
    "zh-TW",
  ],
  [
    "ignores an invalid locale rather than matching its valid-looking prefix",
    ["ur-Latn-u", "en"],
    undefined,
  ],
  ["does not suggest the current edition", ["en-US"], undefined],
];

await test("the language picker closes when focus moves outside it", async (t) => {
  const link = {};
  const picker = {
    open: true,
    contains: (target) => target === link,
    addEventListener() {},
  };
  const events = {};
  globalThis.document = {
    getElementById: () => null,
    querySelector: () => picker,
    querySelectorAll: () => [],
    addEventListener(type, handler) {
      events[type] = handler;
    },
  };
  globalThis.localStorage = { getItem: () => "en" };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.localStorage;
  });

  await import("./public/assets/i18n.js?picker");
  events.focusin?.({ target: link });
  assert.equal(picker.open, true);
  events.focusin?.({ target: {} });
  assert.equal(picker.open, false);

  picker.open = true;
  events.click({ target: {} });
  assert.equal(picker.open, false);
});

const fixtureElement = () => ({
  dataset: {},
  addEventListener() {},
  setAttribute() {},
  append(...children) {
    this.children = children;
  },
});

for (const [name, preferences, expected] of cases) {
  await test(name, async (t) => {
    const links = editions.map((code) => ({
      ...fixtureElement(),
      dataset: { language: code },
      href: `https://rea.example/${code}/`,
      lang: code,
      getAttribute: () => (code === "en" ? "true" : null),
    }));
    const picker = {
      addEventListener() {},
      querySelectorAll: () => links,
    };
    const notices = [];
    const document = {
      getElementById: () => null,
      querySelector: () => picker,
      querySelectorAll: (selector) =>
        selector === "[data-language]"
          ? links
          : editions.map((code) => ({ hreflang: code })),
      addEventListener() {},
      createElement: fixtureElement,
      body: { append: (notice) => notices.push(notice) },
    };

    t.mock.getter(globalThis, "navigator", () => ({ languages: preferences }));
    Object.assign(globalThis, {
      document,
      localStorage: { getItem: () => null },
    });
    t.after(() => {
      delete globalThis.document;
      delete globalThis.localStorage;
    });

    await import(`./public/assets/i18n.js?${preferences[0]}`);
    assert.equal(notices[0]?.children[0].dataset.language, expected);
  });
}
