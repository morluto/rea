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
            ["Ρύθμιση και ενημερώσεις", "greek-setup"],
            ["Χρησιμοποιήστε το REA από τερματικό", "terminal"],
            ["IDA kurulumu", "ida"],
            ["২. একটি কোডিং এজেন্ট বেছে নিন", "choose-agent"],
            ["2. CSV কোথায় লেখা হয় জিজ্ঞাসা করুন", "ask"],
            ["Where does “Export notes” go?", "english"],
            ["Einen Coding-Agenten auswählen", "de-agent"],
            ["Chrome mit Remote-Debugging öffnen", "de-chrome"],
            ["Antworten überprüfen", "de-check"],
            ["Überprüfen und speichern", "de-save"],
            ["Überprüfen", "de-exact"],
            ["Überprüfen und schließen", "de-close"],
            ["Wohin führt „Notizen exportieren“?", "german"],
            ["Où va « Exporter les notes de test » ?", "fr-test-notes"],
            ["Où va « Exporter les notes » ?", "french"],
            ["「Export notes」（匯出筆記）最終做了什麼？", "chinese"],
            ["检查 CSV 写入函数", "zh-writer"],
            ["在終端機中使用 REA", "zh-cli"],
            ["弄清楚 导出的笔记写到哪里。", "zh-notes"],
            ["點選之後， 會發生什麼？", "zh-click"],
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
            ["Configuración y actualizaciones", "es-config"],
            ["Año de publicación", "es-year"],
            ["Exécuter un aperçu", "fr-preview"],
            ["Pingüino", "es-penguin"],
            ["Configuração e atualizações", "pt-setup"],
            ["Solução de problemas", "pt-troubleshooting"],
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
    "#chinese",
    "#english",
    "#french",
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
  assert.deepEqual(await lookup("ρυθμιση"), []);
  document.documentElement.lang = "el";
  for (const query of [
    "ρυθμιση",
    "ρύθμιση",
    "ΡΥΘΜΙΣΗ",
    "ενημερωσεισ",
    "ενημερωσεις",
  ]) {
    assert.deepEqual(await lookup(query), ["#greek-setup"], query);
    assert.match(list.children[0].children[0].textContent, /^Ρύθμιση /);
  }
  assert.deepEqual(await lookup("ρυθμισεις"), []);
  assert.deepEqual(await lookup("ρυθμισεισ"), []);
  assert.deepEqual(await lookup("χρησ"), ["#terminal"]);
  assert.deepEqual(await lookup("ΧΡΗΣ"), ["#terminal"]);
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
  assert.deepEqual(await lookup("检查CSV写入函数"), []);
  document.documentElement.lang = "zh-CN";
  for (const query of [
    "检查 CSV 写入函数",
    "检查csv写入函数",
    "ＣＳＶ写入",
    "写入函数 检查",
  ]) {
    assert.deepEqual(await lookup(query), ["#zh-writer"], query);
    assert.match(
      list.children[0].children[0].textContent,
      /^检查 CSV 写入函数 · /,
    );
  }
  assert.deepEqual(await lookup("Exportnotes"), []);
  assert.deepEqual(await lookup("弄清楚导出的笔记"), ["#zh-notes"]);
  document.documentElement.lang = "zh-TW";
  assert.deepEqual(await lookup("在終端機中使用REA"), ["#zh-cli"]);
  assert.deepEqual(await lookup("點選之後，會發生什麼？"), ["#zh-click"]);
  document.documentElement.lang = "tr";
  assert.deepEqual(await lookup("BİLGİSAYARINIZI"), ["#computer"]);
  assert.deepEqual(await lookup("BILGISAYARINIZI"), []);

  assert.deepEqual(await lookup("پيكربندي"), []);
  document.documentElement.lang = "fa-IR";
  assert.deepEqual(await lookup("پيكربندي"), ["#setup"]);
  assert.deepEqual(await lookup("۳. REA"), ["#agent"]);
  assert.deepEqual(await lookup("۲. REA"), []);
  assert.deepEqual(await lookup("کتاب"), ["#book"]);
  assert.deepEqual(await lookup("auswaehlen"), []);
  document.documentElement.lang = "de-DE";
  assert.deepEqual(await lookup("auswaehlen"), ["#de-agent"]);
  assert.deepEqual(await lookup("OEFFNEN Chrome"), ["#de-chrome"]);
  for (const query of [
    "ueberpruefen",
    "überprüfen".normalize("NFD"),
    "Überpruefen",
  ]) {
    assert.deepEqual(
      await lookup(query),
      ["#de-exact", "#de-save", "#de-close", "#de-check"],
      query,
    );
    assert.ok(
      list.children[0].children[0].textContent.startsWith("Überprüfen · "),
    );
  }
  assert.deepEqual(await lookup("uberprufen"), []);
  assert.deepEqual(await lookup("kurulum antworten"), ["#de-check"]);
  assert.deepEqual(await lookup("kurulum"), ["", "#ida"]);
  document.documentElement.lang = "es-MX";
  assert.deepEqual(await lookup("CONFIGURACION"), ["#es-config"]);
  assert.deepEqual(await lookup("ano"), []);
  assert.deepEqual(await lookup("año"), ["#es-year"]);
  assert.deepEqual(await lookup("pinguino"), []);
  assert.deepEqual(await lookup("pingüino"), ["#es-penguin"]);
  assert.deepEqual(await lookup("executer apercu"), []);
  assert.deepEqual(await lookup("solucao"), []);
  document.documentElement.lang = "pt-BR";
  for (const query of [
    "CONFIGURACAO atualizacoes",
    "configuração".normalize("NFD"),
  ]) {
    assert.deepEqual(await lookup(query), ["#pt-setup"]);
    assert.ok(
      list.children[0].children[0].textContent.startsWith(
        "Configuração e atualizações",
      ),
    );
  }
  assert.deepEqual(await lookup("solucao problemas"), ["#pt-troubleshooting"]);
  document.documentElement.lang = "fr-CA";
  assert.deepEqual(await lookup("Où va « Exporter les notes » ?"), [
    "#french",
    "#fr-test-notes",
  ]);
  assert.deepEqual(await lookup("solucao"), []);
  for (const query of [
    "exécuter aperçu",
    "EXECUTER APERCU",
    "exécuter aperçu".normalize("NFD"),
  ]) {
    assert.deepEqual(await lookup(query), ["#fr-preview"]);
  }
  assert.deepEqual(await lookup("configuracion"), []);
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
