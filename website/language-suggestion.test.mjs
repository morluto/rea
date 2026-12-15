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
  ["does not suggest the current edition", ["en-US"], undefined],
];

const fixtureElement = () => ({
  dataset: {},
  addEventListener() {},
  setAttribute() {},
  append(...children) {
    this.children = children;
  },
});

for (const [name, preferences, expected] of cases) {
  test(name, async (t) => {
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
