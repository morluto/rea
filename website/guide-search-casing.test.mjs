import assert from "node:assert/strict";
import { test } from "node:test";

await test("Guide search preserves locale casing, folds width, and reconciles restored input", async (t) => {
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
  const view = makeElement();
  globalThis.document = {
    defaultView: view,
    baseURI: "https://rea.example/tr/get-started/",
    documentElement: { lang: "tr" },
    getElementById: () => null,
    querySelector: (selector) => nodes.get(selector) ?? null,
    querySelectorAll: () => [],
    createElement: makeElement,
  };
  t.after(() => delete globalThis.document);
  const numberedSteps = ["ar", "fa"].flatMap((lang) => {
    const step = lang === "ar" ? "الخطوة" : "گام";
    const format = new Intl.NumberFormat(lang === "ar" ? "ar-EG" : "fa-IR");
    return Array.from({ length: 10 }, (_, digit) => ({
      lang,
      heading: `${step} ${format.format(digit)}`,
      query: `${step} ${digit}`,
      id: `${lang}-${digit}`,
    }));
  });
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (++attempts <= 2) return { ok: false, statusText: "Offline" };
    assert.equal(url.pathname, "/tr/guide-search.json");
    return {
      ok: true,
      json: async () => [
        {
          title: "Kurulum kılavuzu",
          path: "/tr/guides/setup/",
          sections: [
            ["Расчёт стереопанорамы звука", "example"],
            ["IDA kurulumu", "ida"],
            ["২. একটি কোডিং এজেন্ট বেছে নিন", "choose-agent"],
            ["2. CSV কোথায় লেখা হয় জিজ্ঞাসা করুন", "ask"],
            ["Where does “Export notes” go?", "english"],
            ["Wohin führt „Notizen exportieren“?", "german"],
            ["Où va « Exporter les notes » ?", "french"],
            ["「Export notes」（匯出筆記）最終做了什麼？", "chinese"],
            ["Ｇｈｉｄｒａのセットアップ", "ja-ghidra"],
            ["ഡെസ്\u200cക്\u200cടോപ്പ് ആപ്പിനായി ഒരു പരിസ്ഥിതി നിർമ്മിക്കുക", "desktop"],
            ["ماذا يحدث عندما تنقر Export؟", "browser-ar"],
            [
              "Que se passe-t-il quand vous cliquez sur Exporter ?",
              "browser-fr",
            ],
            ...numberedSteps.map(({ heading, id }) => [heading, id]),
            ["3. REA را متصل کنید", "agent"],
            ["2. اسأل أين يُكتب ملف CSV", "csv-ar"],
            ["پیکربندی", "setup"],
            ["كتاب", "book"],
            ["الإعداد والتحديثات", "arabic-setup"],
            ["الأسئلة الشائعة عن REA.", "arabic-faq"],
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

  assert.deepEqual(await lookup("IDA kurulumu"), []);
  assert.equal(search.children[1].textContent, "Guide search unavailable");
  input.value = "";
  await view.events.pageshow();
  assert.equal(search.children[1].textContent, "");
  assert.equal(attempts, 1);

  assert.deepEqual(await lookup("IDA kurulumu"), []);
  assert.equal(search.children[1].textContent, "Guide search unavailable");
  view.events.pageshow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 3);
  assert.equal(list.childElementCount, 1);
  assert.equal(list.children[0].children[0].href.hash, "#ida");
  assert.deepEqual(await lookup("IDA kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup("ida kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup("ｉｄａ kurulumu"), ["#ida"]);
  assert.deepEqual(await lookup('"Export notes"'), [
    "#english",
    "#french",
    "#chinese",
  ]);
  assert.deepEqual(await lookup('"Notizen exportieren"'), ["#german"]);
  assert.deepEqual(await lookup('"Exporter les notes"'), ["#french"]);
  assert.deepEqual(await lookup("'Export notes'"), []);
  assert.deepEqual(await lookup("расчет"), []);
  document.documentElement.lang = "ru";
  for (const query of ["расчет", "РАСЧЁТ", "расчёт".normalize("NFD")]) {
    assert.deepEqual(await lookup(query), ["#example"]);
    assert.match(list.children[0].children[0].textContent, /^Расчёт /);
  }
  assert.deepEqual(await lookup("расчеты"), []);
  document.documentElement.lang = "bn";
  for (const step of ["2.", "২.", "２."]) {
    assert.deepEqual(await lookup(step), ["#choose-agent", "#ask", "#csv-ar"]);
  }
  assert.deepEqual(await lookup("2. কোডিং"), ["#choose-agent"]);
  assert.deepEqual(await lookup("২. CSV"), ["#ask", "#csv-ar"]);
  assert.deepEqual(await lookup("৩. CSV"), []);
  for (const { lang, heading, query, id } of numberedSteps) {
    document.documentElement.lang = lang;
    assert.deepEqual(await lookup(query), ["#" + id]);
    assert.ok(list.children[0].children[0].textContent.startsWith(heading));
  }
  document.documentElement.lang = "ml";
  assert.deepEqual(await lookup("ഡെസ്ക്ടോപ്പ്"), ["#desktop"]);
  assert.deepEqual(await lookup("ഡെസ്\u200cക്\u200cടോപ്പ്"), ["#desktop"]);
  assert.deepEqual(await lookup("\u200c"), []);
  document.documentElement.lang = "ja";
  assert.deepEqual(await lookup("Ｇｈｉｄｒａ セットアップ"), ["#ja-ghidra"]);
  assert.deepEqual(await lookup("Ghidra セットアップ"), ["#ja-ghidra"]);
  assert.deepEqual(await lookup("Ghidra ｾｯﾄｱｯﾌﾟ"), ["#ja-ghidra"]);
  document.documentElement.lang = "tr";
  assert.deepEqual(await lookup("BİLGİSAYARINIZI"), ["#computer"]);
  assert.deepEqual(await lookup("BILGISAYARINIZI"), []);

  assert.deepEqual(await lookup("پيكربندي"), []);
  document.documentElement.lang = "fa-IR";
  assert.deepEqual(await lookup("پيكربندي"), ["#setup"]);
  assert.deepEqual(await lookup("۳. REA"), ["#agent"]);
  assert.deepEqual(await lookup("۲. REA"), []);
  assert.deepEqual(await lookup("کتاب"), ["#book"]);
  document.documentElement.lang = "fr";
  assert.deepEqual(await lookup("Exporter?"), ["#browser-fr"]);
  assert.deepEqual(await lookup("Exporter ?"), ["#browser-fr"]);
  document.documentElement.lang = "ar";
  assert.deepEqual(await lookup("٢. ملف"), ["#csv-ar"]);
  assert.deepEqual(await lookup("٣. ملف"), []);
  assert.deepEqual(await lookup("Export?"), ["#browser-ar"]);
  assert.deepEqual(await lookup("Export؟"), ["#browser-ar"]);
  assert.deepEqual(await lookup("Export!"), []);
  assert.deepEqual(await lookup("کتاب"), []);
  for (const query of ["الاعداد", "الإعداد", "الإعداد".normalize("NFD")]) {
    assert.deepEqual(await lookup(query), ["#arabic-setup"]);
  }
  for (const query of [
    "الاسئلة الشائعة",
    "الأسئلة الشائعة",
    "الأسئلة الشائعة".normalize("NFD"),
  ]) {
    assert.deepEqual(await lookup(query), ["#arabic-faq"]);
  }
  assert.deepEqual(await lookup("الاعدادات"), []);
  document.documentElement.lang = "tr";

  input.value = "ida";
  await view.events.pageshow();
  assert.equal(list.childElementCount, 1);
  assert.equal(list.children[0].children[0].href.hash, "#ida");
  const result = list.children[0];
  await view.events.pageshow();
  assert.equal(list.children[0], result);
  input.value = "";
  await view.events.pageshow();
  assert.equal(list.childElementCount, 0);
  assert.equal(search.children[1].textContent, "");
});
