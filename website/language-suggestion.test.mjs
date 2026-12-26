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
  addEventListener(name, handler) {
    this[name] = handler;
  },
  setAttribute() {},
  append(...children) {
    this.children = children;
  },
});

function setupLanguageTest(t, preferences) {
  const links = editions.map((code) => ({
    ...fixtureElement(),
    dataset: { language: code },
    href: `https://rea.example/${code}/`,
    lang: code,
    getAttribute: () => (code === "en" ? "true" : null),
  }));
  const resource = {
    ...fixtureElement(),
    dataset: { language: "python" },
    href: "https://rea.example/demo.py#download",
  };
  const focusPicker = t.mock.fn();
  const remember = t.mock.fn();
  const picker = {
    querySelector: () => ({ focus: focusPicker }),
    addEventListener() {},
    querySelectorAll: () => links,
  };
  const notices = [];
  const document = {
    getElementById: () => null,
    querySelector: (selector) =>
      selector === ".language-picker" ? picker : (notices[0] ?? null),
    querySelectorAll: (selector) =>
      selector === "details.language-picker a[data-language]"
        ? links
        : selector === "[data-language]"
          ? [...links, resource]
          : editions.map((code) => ({ rel: "alternate", hreflang: code })),
    addEventListener() {},
    createElement: () => ({
      ...fixtureElement(),
      contains(element) {
        return this.children?.includes(element) ?? false;
      },
      remove() {
        notices.splice(notices.indexOf(this), 1);
      },
    }),
    body: { append: (notice) => notices.push(notice) },
  };

  t.mock.getter(globalThis, "navigator", () => ({ languages: preferences }));
  Object.assign(globalThis, {
    document,
    window: Object.assign(new EventTarget(), {
      location: { hash: "#source" },
    }),
    localStorage: { getItem: () => null, setItem: remember },
  });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.localStorage;
  });
  return { notices, focusPicker, remember, links, resource };
}

await test("missing messages fall back to labels that name inherited properties", async (t) => {
  setupLanguageTest(t, ["en"]);
  document.getElementById = (id) =>
    id === "website-messages"
      ? { textContent: '{"constructor":"Constructeur"}' }
      : null;
  const { t: translate } = await import("./public/assets/i18n.js?own-labels");
  assert.equal(translate("toString"), "toString");
  assert.equal(translate("__proto__"), "__proto__");
  assert.equal(translate("constructor"), "Constructeur");
});

for (const [name, preferences, expected] of cases) {
  await test(name, async (t) => {
    const { notices } = setupLanguageTest(t, preferences);
    await import(`./public/assets/i18n.js?${preferences[0]}`);
    assert.equal(notices[0]?.children[0].dataset.language, expected);
  });
}

await test("language offers honor alternate tokens and tag casing", async (t) => {
  const { notices } = setupLanguageTest(t, ["zh-HK", "hi"]);
  const select = document.querySelectorAll;
  document.querySelectorAll = (selector) => {
    if (selector !== "link[hreflang]") return select(selector);
    return [
      { rel: "canonical", hreflang: "zh-TW" },
      { rel: "external AlterNate", hreflang: "HI" },
    ];
  };
  await import("./public/assets/i18n.js?alternate-tokens");
  assert.equal(notices[0]?.children[0].dataset.language, "hi");
});

for (const [suffix, rel] of [
  ["nbsp", "external\u00a0AlterNate"],
  ["em-space", "external\u2003AlterNate"],
  ["ideographic-space", "external\u3000AlterNate"],
]) {
  await test(`a relation separated by ${suffix} is not an alternate token`, async (t) => {
    const { notices } = setupLanguageTest(t, ["zh-HK", "hi"]);
    const select = document.querySelectorAll;
    document.querySelectorAll = (selector) => {
      if (selector !== "link[hreflang]") return select(selector);
      return [{ rel, hreflang: "HI" }];
    };
    await import(`./public/assets/i18n.js?relation-${suffix}`);
    assert.equal(notices[0], undefined);
  });
}

for (const [suffix, rel] of [
  ["tab", "external\tAlterNate"],
  ["newline", "external\nAlterNate"],
  ["form-feed", "external\fAlterNate"],
]) {
  await test(`a relation separated by ASCII ${suffix} still carries alternate`, async (t) => {
    const { notices } = setupLanguageTest(t, ["hi"]);
    const select = document.querySelectorAll;
    document.querySelectorAll = (selector) => {
      if (selector !== "link[hreflang]") return select(selector);
      return [{ rel, hreflang: "HI" }];
    };
    await import(`./public/assets/i18n.js?relation-${suffix}`);
    assert.equal(notices[0]?.children[0].dataset.language, "hi");
  });
}

await test("only picker choices save a language and carry the current fragment", async (t) => {
  const { links, resource, remember } = setupLanguageTest(t, ["en"]);
  await import("./public/assets/i18n.js?language-tagged-download");
  resource.click?.();
  assert.equal(resource.href, "https://rea.example/demo.py#download");
  assert.equal(remember.mock.callCount(), 0);

  const hindi = links.find((link) => link.dataset.language === "hi");
  hindi.click(new Event("click"));
  assert.equal(hindi.href, "https://rea.example/hi/#source");
  assert.deepEqual(remember.mock.calls[0].arguments, ["rea-language", "hi"]);
});

for (const detail of [0, 1]) {
  await test(`dismissing the language suggestion with click detail ${detail}`, async (t) => {
    const { notices, focusPicker, remember } = setupLanguageTest(t, ["hi"]);
    await import(`./public/assets/i18n.js?dismiss-${detail}`);
    notices[0].children[1].click({ detail });
    assert.equal(notices.length, 0);
    assert.deepEqual(remember.mock.calls[0].arguments, ["rea-language", "en"]);
    assert.equal(focusPicker.mock.callCount(), detail === 0 ? 1 : 0);
  });
}

await test("a canceled suggestion dismissal keeps the offer and its language", async (t) => {
  const { notices, focusPicker, remember } = setupLanguageTest(t, ["hi"]);
  await import("./public/assets/i18n.js?dismiss-canceled");
  const click = Object.assign(new Event("click", { cancelable: true }), {
    detail: 0,
  });
  click.preventDefault();
  notices[0].children[1].click(click);
  assert.equal(notices.length, 1);
  assert.equal(remember.mock.callCount(), 0);
  assert.equal(focusPicker.mock.callCount(), 0);
});

for (const focusInside of [true, false]) {
  await test(`a language choice in another tab dismisses the offer with focus ${focusInside ? "inside" : "outside"}`, async (t) => {
    const { notices, focusPicker, remember } = setupLanguageTest(t, ["hi"]);
    await import(`./public/assets/i18n.js?other-tab-${focusInside}`);
    const initialFocus = focusInside ? notices[0].children[0] : {};
    document.activeElement = initialFocus;
    const change = (storageArea, key, newValue) =>
      window.dispatchEvent(
        Object.assign(new Event("storage"), { storageArea, key, newValue }),
      );
    change({}, "rea-language", "hi");
    change(localStorage, "rea-theme", "dark");
    change(localStorage, "rea-language", null);
    assert.equal(notices.length, 1);
    change(localStorage, "rea-language", "hi");
    assert.equal(notices.length, 0);
    assert.equal(remember.mock.callCount(), 0);
    assert.equal(focusPicker.mock.callCount(), focusInside ? 1 : 0);
    if (!focusInside) assert.equal(document.activeElement, initialFocus);
  });
}

await test("restored pages honor saved choices", async (t) => {
  const { notices, focusPicker, remember } = setupLanguageTest(t, ["hi"]);
  await import("./public/assets/i18n.js?restored");
  const restore = () => {
    const event = new Event("pageshow");
    window.dispatchEvent(Object.assign(event, { persisted: true }));
  };
  restore();
  assert.equal(notices.length, 1);
  document.activeElement = notices[0].children[0];
  localStorage.getItem = (key) => (key === "rea-language" ? "en" : null);
  restore();
  assert.equal(notices.length, 0);
  assert.equal(focusPicker.mock.callCount(), 1);
  assert.equal(remember.mock.callCount(), 0);
});
