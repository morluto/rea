import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

async function openFragmentPage(browser, body, locale) {
  const page = await browser.newPage({ reducedMotion: "reduce", locale });
  await page.route("https://rea.tools/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body,
    }),
  );
  for (const file of ["main.js", "home.js", "i18n.js", "styles.css"]) {
    await page.route("https://rea.tools/" + file, (route) =>
      route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      }),
    );
  }
  await page.goto("https://rea.tools/");
  return page;
}

await test("modified fragment clicks leave the current page in place", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><head><link rel="stylesheet" href="styles.css"></head>
      <body id="top" style="height:3000px">
      <a class="brand" href="/">REA</a>
      <a href="#entry">Read</a>
      <details><summary>More</summary><p id="entry">Entry</p></details>
      <a class="back-to-top" href="#top">Top</a>
      <script src="main.js"></script>`,
  );
  const top = page.locator(".back-to-top");
  await top.waitFor({ state: "hidden" });
  await page.evaluate(() => window.scrollTo(0, 600));
  await top.waitFor();
  for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) {
    const canceled = await page.evaluate((modifier) => {
      const results = [];
      const listener = (event) => {
        results.push(event.defaultPrevented);
        event.preventDefault();
      };
      document.addEventListener("click", listener);
      for (const link of document.querySelectorAll('a[href^="#"]')) {
        link.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            [modifier]: true,
          }),
        );
      }
      document.removeEventListener("click", listener);
      return results;
    }, key);
    assert.deepEqual(canceled, [false, false], key);
    assert.equal(
      await page.locator("details").evaluate((node) => node.open),
      false,
    );
    assert.equal(await page.evaluate(() => window.scrollY), 600);
  }
  await top.focus();
  assert.equal(
    await page.evaluate(() => window.scrollY),
    600,
    "focusing the fixed Back to top link keeps the scroll position",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.scrollY === 0);
  assert.equal(
    await page
      .locator(".brand")
      .evaluate((link) => document.activeElement === link),
    true,
    "Enter on Back to top focuses the brand link",
  );
  assert.equal(new URL(page.url()).hash, "");
  await page.getByText("Read").click();
  await page.locator("#entry").waitFor();
});

await test("literal fragment targets take precedence over decoded targets", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <a href="#item%20one">Named fragment</a>
    <a href="#item%20two">Decoded fragment</a>
    <a href="#malformed%">Literal percent</a>
    <details id="wrong"><summary>Wrong target</summary><p id="item one">Wrong</p></details>
    <details id="named"><summary>Named target</summary><a name="item%20one">Named</a></details>
    <details id="decoded"><summary>Decoded target</summary><p id="item two">Decoded</p></details>
    <details id="percent"><summary>Percent target</summary><p id="malformed%">Percent</p></details>
    <script src="main.js"></script>`,
  );
  await page.getByRole("link", { name: "Named fragment" }).click();
  await page.waitForFunction(
    () =>
      document.querySelector(":target")?.getAttribute("name") === "item%20one",
  );
  const openDetails = () =>
    page
      .locator("details[open]")
      .evaluateAll((nodes) => nodes.map((node) => node.id));
  assert.deepEqual(await openDetails(), ["named"]);
  await page.evaluate(() => {
    document.addEventListener("click", (event) => event.preventDefault());
    for (const fragment of ["#item%20two", "#malformed%"]) {
      document.querySelector(`a[href="${fragment}"]`).click();
    }
  });
  assert.deepEqual(await openDetails(), ["named", "decoded", "percent"]);
});

await test("modified home navigation clicks keep the menu and focus in place", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.route("https://rea.tools/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<details data-home-nav open>
      <summary><span data-home-nav-current>Entry</span></summary><a href="#entry">Entry</a></details>
      <section id="entry"><h2>Entry</h2></section>
      <script defer src="/assets/main.js"></script><script type="module" src="/assets/home.js"></script>`,
    }),
  );
  for (const file of ["main.js", "home.js", "i18n.js"]) {
    await page.route("https://rea.tools/assets/" + file, (route) =>
      route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      }),
    );
  }
  await page.goto("https://rea.tools/");
  const outcomes = await page.evaluate(async () => {
    const menu = document.querySelector("[data-home-nav]");
    const heading = document.querySelector("#entry h2");
    const link = menu.querySelector('a[href="#entry"]');
    const summary = menu.querySelector("summary");
    const results = [];
    const settle = () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    const clicks = [
      ["metaKey", { metaKey: true }],
      ["ctrlKey", { ctrlKey: true }],
      ["shiftKey", { shiftKey: true }],
      ["altKey", { altKey: true }],
      ["canceled", {}],
      ["middle", { button: 1 }],
      ["secondary", { button: 2 }],
      ["plain", {}],
    ];
    for (const [kind, options] of clicks) {
      menu.open = true;
      summary.focus();
      if (kind === "canceled") {
        link.addEventListener("click", (event) => event.preventDefault(), {
          capture: true,
          once: true,
        });
      }
      link.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
      await settle();
      results.push({
        kind,
        open: menu.open,
        headingFocused: document.activeElement === heading,
      });
    }
    return results;
  });
  for (const outcome of outcomes) {
    assert.equal(outcome.open, outcome.kind !== "plain", outcome.kind);
    assert.equal(
      outcome.headingFocused,
      outcome.kind === "plain",
      outcome.kind,
    );
  }
});

await test("home navigation resolves fragment targets in browser order", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details data-home-nav open>
      <summary><span data-home-nav-current>Sections</span></summary>
      <a href="#entry">Entry</a>
      <a href="#item%20one">Decoded entry</a>
      <a href="#missing%">Missing entry</a>
      <a href="#item%20two">Literal entry</a>
      <a href="#item%20three:~:text=Directive">Directive entry</a>
    </details>
    <section id="entry" style="min-height: 600px"><h2>Entry</h2></section>
    <section id="item one" style="min-height: 600px"><h2>Decoded</h2></section>
    <section id="item%20two" style="min-height: 600px"><h2>Literal</h2></section>
    <section id="item two" style="min-height: 600px"><h2>Decoded decoy</h2></section>
    <section id="item three" style="min-height: 600px"><h2>Directive</h2></section>
    <footer style="min-height: 900px"></footer>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  const currentLink = page.locator('[data-home-nav] [aria-current="location"]');
  for (const [id, href, label] of [
    ["entry", "#entry", "Entry"],
    ["item one", "#item%20one", "Decoded entry"],
    ["item%20two", "#item%20two", "Literal entry"],
    ["item three", "#item%20three:~:text=Directive", "Directive entry"],
  ]) {
    await page.evaluate(
      (target) => document.getElementById(target).scrollIntoView(),
      id,
    );
    await page.waitForFunction(
      (expected) =>
        document.querySelector("[data-home-nav-current]").textContent ===
        expected,
      label,
      { timeout: 2000 },
    );
    assert.equal(await currentLink.getAttribute("href"), href);
  }
});

await test("home navigation follows encoded fragments at the bottom of the page", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details data-home-nav>
      <summary><span data-home-nav-current>Sections</span></summary>
      <a href="#try-rea">Try REA</a><a href="#analyze">Go deeper</a>
    </details>
    <div style="height:150vh"></div>
    <section id="try-rea">Try REA</section>
    <section id="analyze">Go deeper</section>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  const expectCurrent = async (href, label) => {
    await page
      .locator(`a[href="${href}"][aria-current="location"]`)
      .waitFor({ state: "attached", timeout: 2000 });
    assert.equal(
      await page.locator("[data-home-nav-current]").textContent(),
      label,
    );
  };
  const bottom = await page.evaluate(() => {
    const end = document.documentElement.scrollHeight - innerHeight;
    window.scrollTo(0, end);
    return end;
  });
  await expectCurrent("#analyze", "Go deeper");
  assert.equal(await page.evaluate(() => scrollY), bottom);
  await page.evaluate(() => {
    location.hash = "#try%2Drea";
  });
  assert.equal(await page.locator(":target").getAttribute("id"), "try-rea");
  await expectCurrent("#try-rea", "Try REA");
  assert.equal(await page.evaluate(() => scrollY), bottom);
});

await test("tabbing out closes the home navigation overlay but keeps the sidebar open", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><link rel="stylesheet" href="styles.css">
    <button>Before</button>
    <div style="height: 1800px"></div>
    <details class="home-page-nav" data-home-nav>
      <summary><span data-home-nav-current>Entry</span></summary>
      <nav class="home-nav-links"><a href="#entry">Entry</a></nav>
    </details>
    <section id="entry"><button>After</button></section>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  const menu = page.locator("[data-home-nav]");
  const summary = menu.locator("summary");
  const link = menu.getByRole("link");
  const isOpen = () => menu.evaluate((node) => node.open);
  await summary.press("Enter");
  await page.keyboard.press("Tab");
  assert.ok(await link.evaluate((node) => node === document.activeElement));
  assert.equal(await isOpen(), true);
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").textContent(), "After");
  assert.equal(await isOpen(), false);
  await summary.press("Enter");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.locator(":focus").textContent(), "Before");
  assert.equal(await isOpen(), false);

  await page.setViewportSize({ width: 1900, height: 900 });
  await link.waitFor();
  assert.equal(await page.locator(":focus").textContent(), "Before");
  await link.press("Tab");
  assert.equal(await page.locator(":focus").textContent(), "After");
  assert.equal(await isOpen(), true);

  await page.setViewportSize({ width: 1200, height: 900 });
  await menu.locator("a").waitFor({ state: "hidden", timeout: 3000 });
  assert.equal(await page.locator(":focus").textContent(), "After");

  await page.setViewportSize({ width: 1900, height: 900 });
  await link.focus({ timeout: 3000 });
  await page.evaluate(() => window.scrollTo(0, 600));
  await page.waitForFunction(() => window.scrollY === 600);
  await page.setViewportSize({ width: 1200, height: 900 });
  await menu.locator("a").waitFor({ state: "hidden", timeout: 3000 });
  assert.ok(await summary.evaluate((node) => node === document.activeElement));
  assert.equal(await page.evaluate(() => window.scrollY), 600);
});

await test("a focused home navigation summary hands focus to the current sidebar link", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><link rel="stylesheet" href="styles.css">
    <details class="home-page-nav" data-home-nav>
      <summary><span data-home-nav-current>Sections</span></summary>
      <nav class="home-nav-links">
        <a href="#start">Start</a><a href="#middle">Middle</a>
      </nav>
    </details>
    <section id="start" style="height: 900px">Start section</section>
    <section id="middle" style="height: 1800px">Middle section</section>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  const menu = page.locator("[data-home-nav]");
  const summary = menu.locator("summary");
  const currentLink = menu.locator('a[href="#middle"]');

  for (const initiallyOpen of [false, true]) {
    await t.test(initiallyOpen ? "open menu" : "closed menu", async () => {
      await page.setViewportSize({ width: 1200, height: 900 });
      await summary.waitFor();
      await currentLink.waitFor({ state: "hidden" });
      if (initiallyOpen) await summary.press("Enter");
      else await summary.focus();
      await page.evaluate(() => window.scrollTo(0, 1000));
      await menu
        .locator("[data-home-nav-current]")
        .filter({ hasText: "Middle" })
        .waitFor();
      assert.equal(await menu.evaluate((node) => node.open), initiallyOpen);
      assert.ok(
        await summary.evaluate((node) => node === document.activeElement),
      );

      await page.setViewportSize({ width: 1900, height: 900 });
      await currentLink.waitFor({ timeout: 3000 });
      await currentLink.and(page.locator(":focus")).waitFor({ timeout: 2000 });
      assert.equal(await currentLink.getAttribute("aria-current"), "location");
      assert.equal(await summary.isVisible(), false);
      assert.equal(await page.evaluate(() => window.scrollY), 1000);
    });
  }
});

await test("new-tab fragment links leave disclosures closed in the current tab", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <a class="back-to-top" href="#top">Top</a>
    <base target="_blank">
    <a href="#entry" target="_BLANK">Read elsewhere</a>
    <a href="#entry">Inherited target</a>
    <a href="#entry" target="docs">Named window</a>
    <a href="#entry" target="">Empty override</a>
    <a href="#entry" target="_self">Read here</a>
    <details><summary>More</summary><p id="entry">Entry</p></details>
    <script src="main.js"></script>`,
  );
  await page.context().route("https://rea.tools/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<p id="entry">Entry</p>',
    }),
  );
  await page.locator(".back-to-top[hidden]").waitFor({ state: "attached" });
  for (const name of [
    "Read elsewhere",
    "Inherited target",
    "Named window",
    "Empty override",
  ]) {
    const popup = page.waitForEvent("popup", { timeout: 5000 });
    await page.getByRole("link", { name }).click();
    const tab = await popup;
    assert.equal(new URL(tab.url()).hash, "#entry");
    await tab.close();
    assert.equal(
      await page.locator("details").evaluate((node) => node.open),
      false,
      name,
    );
  }
  await page.getByRole("link", { name: "Read here" }).click();
  await page.locator("#entry").waitFor({ timeout: 3000 });
});

await test("home navigation focuses the hero heading before the nested setup instructions", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details data-home-nav>
      <summary><span data-home-nav-current>Sections</span></summary>
      <a href="#setup">Set up REA</a>
    </details>
    <section id="setup">
      <h1>Reverse engineer anything.</h1>
      <a href="#install">Install</a>
      <div id="install" style="margin-top:120vh"><h2>Set up REA</h2></div>
    </section>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  await page.locator("summary").press("Enter");
  await page.locator('a[href="#setup"]').press("Enter");
  const heading = page.locator("#setup :focus");
  await heading.waitFor({ timeout: 3000 });
  assert.ok(
    await heading.evaluate(
      (node) => node.getBoundingClientRect().top < innerHeight,
    ),
  );
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").textContent(), "Install");
});

await test("home navigation preserves the tab order of focusable destinations", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details data-home-nav>
      <summary><span data-home-nav-current>Sections</span></summary>
      <a href="#entry">Entry</a>
    </details>
    <section id="entry"><h2 tabindex="0">Entry</h2></section>
    <button>After</button>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  await page.locator("summary").press("Enter");
  await page.getByRole("link").press("Enter");
  await page.locator("h2:focus").waitFor({ timeout: 3000 });
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").textContent(), "After");
  await page.keyboard.press("Shift+Tab");
  assert.ok(
    await page
      .locator("h2")
      .evaluate((node) => document.activeElement === node),
  );
});

for (const [kind, markup] of [
  ["explicit", '<a href="#entry" target="_blank">Entry</a>'],
  ["inherited", '<base target="_blank" /><a href="#entry">Entry</a>'],
]) {
  await test(`new-tab home navigation (${kind} target) keeps the overlay and focus in place`, async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.REA_BROWSER_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await openFragmentPage(
      browser,
      `<!doctype html><head>${kind === "inherited" ? '<base target="_blank" />' : ""}</head>
      <details data-home-nav><summary><span data-home-nav-current>Entry</span></summary>${markup}</details>
      <section id="entry"><h2>Entry</h2></section>
      <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
    );
    await page.context().route("https://rea.tools/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<p id="entry">Entry</p>',
      }),
    );
    const menu = page.locator("[data-home-nav]");
    await menu.locator("summary").click();
    assert.equal(await menu.evaluate((node) => node.open), true);
    const popup = page.waitForEvent("popup", { timeout: 5000 });
    await menu.locator("a").click();
    const tab = await popup;
    assert.equal(new URL(tab.url()).hash, "#entry");
    await tab.close();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(
      await menu.evaluate((node) => node.open),
      true,
      "the overlay stays open in the current tab",
    );
    assert.equal(
      await page
        .locator("#entry h2")
        .evaluate((node) => node === document.activeElement),
      false,
      "the current tab keeps its focus",
    );
  });
}

await test("language links honor cancellation and carry the fragment on a middle click", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details class="language-picker" open>
      <summary>Language</summary>
      <a href="/hi/" data-language="hi">Hindi</a>
    </details>
    <script type="module" src="i18n.js"></script>`,
  );
  await page.evaluate(() => {
    location.hash = "entry";
  });
  const link = page.getByRole("link");
  for (const button of ["left", "middle"]) {
    await page.evaluate(
      (eventType) => {
        document.addEventListener(
          eventType,
          (event) => event.preventDefault(),
          {
            capture: true,
            once: true,
          },
        );
      },
      button === "left" ? "click" : "auxclick",
    );
    await link.click({ button });
    assert.equal(
      await page.evaluate(() => localStorage.getItem("rea-language")),
      null,
    );
    assert.equal(await link.getAttribute("href"), "/hi/");
  }

  await link.click({ button: "right" });
  assert.equal(await link.getAttribute("href"), "https://rea.tools/hi/#entry");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-language")),
    null,
  );
  await page.evaluate(() => {
    history.replaceState(null, "", "/");
  });
  await link.click({ button: "right" });
  assert.equal(await link.getAttribute("href"), "https://rea.tools/hi/");
  await page.evaluate(() => {
    location.hash = "entry";
  });

  const choice = await link.evaluate((node) => {
    document.addEventListener("auxclick", (event) => event.preventDefault(), {
      once: true,
    });
    node.dispatchEvent(
      new MouseEvent("auxclick", {
        button: 1,
        bubbles: true,
        cancelable: true,
      }),
    );
    return { language: localStorage.getItem("rea-language"), href: node.href };
  });
  assert.deepEqual(choice, {
    language: "hi",
    href: "https://rea.tools/hi/#entry",
  });
});

for (const [kind, base, link] of [
  [
    "empty target inheriting a blank base",
    '<base target="_blank" />',
    '<a href="#entry" target="">Entry</a>',
  ],
  ["named base target", '<base target="docs" />', '<a href="#entry">Entry</a>'],
]) {
  await test(`home navigation stays put for ${kind}`, async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.REA_BROWSER_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await openFragmentPage(
      browser,
      `<!doctype html><head>${base}</head>
      <details data-home-nav open><summary><span data-home-nav-current>Entry</span></summary>${link}</details>
      <section id="entry"><h2>Entry</h2></section>
      <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
    );
    await page.context().route("https://rea.tools/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<p id="entry">Entry</p>',
      }),
    );
    const menu = page.locator("[data-home-nav]");
    await menu.locator("summary").click();
    assert.equal(await menu.evaluate((node) => node.open), true);
    const popup = page.waitForEvent("popup", { timeout: 5000 });
    await menu.locator("a").click();
    const tab = await popup;
    assert.equal(new URL(tab.url()).hash, "#entry");
    await tab.close();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(
      await menu.evaluate((node) => node.open),
      true,
      "the current tab keeps the navigation open",
    );
    assert.equal(
      await page
        .locator("#entry h2")
        .evaluate((node) => node === document.activeElement),
      false,
      "the current tab keeps focus",
    );
  });
}

await test("translated labels and manual language links work without Intl.Locale", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><html lang="fr"><meta charset="utf-8">
    <script type="application/json" id="website-messages">{"Copied":"Copié"}</script>
    <details class="language-picker" open>
      <summary>Langue</summary>
      <a href="/fr/" data-language="fr" aria-current="true">Français</a>
      <a href="/en/" data-language="en">English</a>
    </details></html>`,
  );
  const label = await page.evaluate(async (url) => {
    delete Intl.Locale;
    location.hash = "entry";
    const { t } = await import(url);
    return t("Copied");
  }, "https://rea.tools/i18n.js");
  assert.equal(label, "Copié");
  const link = page.getByRole("link", { name: "English" });
  await page.evaluate(() =>
    document.addEventListener("click", (event) => event.preventDefault()),
  );
  await link.click();
  assert.equal(await link.getAttribute("href"), "https://rea.tools/en/#entry");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-language")),
    "en",
  );
});

await test("home navigation tracks section reflow without scrolling", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><html style="overflow-anchor:none"><body>
      <details data-home-nav>
        <summary><span data-home-nav-current>Sections</span></summary>
        <a href="#first">First</a><a href="#second">Second</a>
      </details>
      <section id="first">
        <div style="height:300px"></div>
        <details id="more"><summary>More</summary><div style="height:500px"></div></details>
      </section>
      <section id="second" style="height:1500px">Second</section>
      <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  const expectSection = async (name) => {
    await page
      .locator(`a[href="#${name.toLowerCase()}"][aria-current="location"]`)
      .waitFor({ state: "attached", timeout: 2000 });
    assert.equal(
      await page.locator("[data-home-nav-current]").textContent(),
      name,
    );
    assert.equal(await page.evaluate(() => window.scrollY), 300);
  };
  await page.evaluate(() => window.scrollTo(0, 300));
  await expectSection("Second");
  await page.locator("#more summary").click();
  await expectSection("First");
  await page.locator("#more summary").click();
  await expectSection("Second");

  const height = await page.evaluate(() => {
    const before = document.documentElement.scrollHeight;
    document.getElementById("first").style.paddingBottom = "150px";
    document.getElementById("second").style.height = "1350px";
    return before;
  });
  await expectSection("First");
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollHeight),
    height,
  );
});

await test("removing a focused language suggestion preserves the reading position", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><base target="_blank"><link rel="alternate" hreflang="en" href="/en/">
     <style>body { min-height: 300vh } .language-suggestion { position: fixed; bottom: 0 }</style>
     <details class="language-picker">
       <summary>Language</summary>
       <a href="/" data-language="hi" aria-current="true">Hindi</a>
       <a href="/en/" data-language="en">English</a>
     </details>
     <script type="module" src="i18n.js"></script>`,
    "en-US",
  );
  await page
    .context()
    .route("https://rea.tools/en/", (route) =>
      route.fulfill({ body: "English" }),
    );
  const offer = page.locator(".language-suggestion");
  const checkRemoval = async (control, remove) => {
    await offer.locator(control).focus({ timeout: 3000 });
    const before = await page.evaluate(() => {
      window.scrollTo(0, window.innerHeight);
      return window.scrollY;
    });
    assert.ok(before > 0);
    assert.ok(
      await page
        .locator("summary")
        .evaluate((el) => el.getBoundingClientRect().bottom < 0),
    );
    await remove();
    await offer.waitFor({ state: "detached", timeout: 3000 });
    assert.equal(await page.evaluate(() => window.scrollY), before);
    assert.equal(
      await page.evaluate(() => document.activeElement.tagName),
      "SUMMARY",
    );
  };
  await checkRemoval("a", async () => {
    const [tab] = await Promise.all([
      page.waitForEvent("popup", { timeout: 3000 }),
      page.keyboard.press("Enter"),
    ]);
    assert.equal(tab.url(), "https://rea.tools/en/");
  });
  const reset = async () => {
    await page.evaluate(() => localStorage.removeItem("rea-language"));
    await page.reload();
  };
  await reset();
  await checkRemoval("button", () => page.keyboard.press("Enter"));
  await reset();
  await checkRemoval("a", async () => {
    const other = page
      .context()
      .pages()
      .find((tab) => tab !== page);
    await other.evaluate(() => localStorage.setItem("rea-language", "en"));
  });
});

await test("downloading a fragment link leaves the reading page in place", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details data-home-nav>
      <summary><span data-home-nav-current>Contents</span></summary>
      <a href="#entry" download="guide.html">Save</a>
    </details>
    <a href="#entry">Read</a>
    <div style="height: 200vh"></div>
    <details><summary>More</summary><p id="entry">Entry</p></details>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  await page.locator("[data-home-nav] summary").click();
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 3000 }),
    page.locator("a[download]").click(),
  ]);
  await download.cancel();
  assert.equal(download.suggestedFilename(), "guide.html");
  assert.equal(await page.locator("details[open]").count(), 1);
  assert.equal(
    await page.locator("[data-home-nav]").evaluate((menu) => menu.open),
    true,
  );
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.getByText("Read").press("Enter");
  await page.locator("#entry").waitFor({ timeout: 3000 });
});

await test("a short home page starts navigation at its first section", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
      <details data-home-nav>
        <summary><span data-home-nav-current>Setup</span></summary>
        <nav><a href="#setup" aria-current="location">Setup</a><a href="#deeper">Go deeper</a></nav>
      </details>
      <section id="setup"><h2>Setup</h2><p>Install REA.</p></section>
      <section id="deeper"><h2>Go deeper</h2><p>Read the guide.</p></section>
      <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollHeight <= innerHeight,
    ),
    "the page fits in the viewport",
  );
  assert.equal(
    await page.locator("[data-home-nav] a[aria-current]").getAttribute("href"),
    "#setup",
  );
  assert.equal(
    await page.locator("[data-home-nav-current]").textContent(),
    "Setup",
  );
  await page.locator("[data-home-nav] summary").click();
  await page.locator('[data-home-nav] a[href="#deeper"]').click();
  await page
    .locator('[data-home-nav] a[href="#deeper"][aria-current="location"]')
    .waitFor({ state: "attached" });
});

await test("navigation menus leave a canceled Escape to the active control", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html>
    <details class="language-picker">
      <summary>Language</summary><a href="/en/" data-language="en">English</a>
    </details>
    <details data-home-nav>
      <summary><span data-home-nav-current>Contents</span></summary>
      <a href="#entry">Entry</a>
    </details>
    <section id="entry">Entry</section>
    <script type="module" src="i18n.js"></script>
    <script defer src="main.js"></script><script type="module" src="home.js"></script>`,
  );
  for (const selector of [".language-picker", "[data-home-nav]"]) {
    await t.test(selector, async () => {
      const menu = page.locator(selector);
      const summary = menu.locator("summary");
      const link = menu.locator("a");
      await summary.press("Enter");
      await link.evaluate((node) => {
        node.addEventListener("keydown", (event) => event.preventDefault(), {
          once: true,
        });
      });
      await link.press("Escape");
      assert.ok(await menu.evaluate((el) => el.open));
      assert.ok(await link.evaluate((el) => el === document.activeElement));
      await page.keyboard.press("Escape");
      assert.equal(await menu.evaluate((el) => el.open), false);
      assert.ok(await summary.evaluate((el) => el === document.activeElement));
    });
  }
});

await test("back-to-top clears the old section before changing editions", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><link rel="stylesheet" href="styles.css">
     <body id="top">
     <details class="language-picker"><summary>Language</summary>
       <a href="/de/" data-language="de">Deutsch</a>
     </details>
     <section id="entry" style="margin-top:1200px">Entry</section>
     <a class="back-to-top" href="#top">Top</a>
     <script src="main.js"></script>`,
  );
  await page.route("https://rea.tools/de/", (route) =>
    route.fulfill({ body: "Deutsch" }),
  );
  const length = await page.evaluate(() => {
    history.replaceState({ preview: true }, "", "?preview=1#entry");
    document.getElementById("entry").scrollIntoView();
    return history.length;
  });
  await page.locator(".back-to-top").click({ timeout: 3000 });
  await page.waitForFunction(() => window.scrollY === 0);
  assert.deepEqual(
    await page.evaluate(() => [location.search, history.state, history.length]),
    ["?preview=1", { preview: true }, length],
  );
  await page.locator("summary").click();
  await page.getByText("Deutsch").click();
  assert.equal(page.url(), "https://rea.tools/de/");
});

await test("back-to-top follows a fragment resolved against another document", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><head><base href="/other/"></head>
      <body id="top" style="height:3000px">
      <a class="back-to-top" style="position:fixed" href="#top">Top</a>
      <script src="/main.js"></script>`,
  );
  await page.route("https://rea.tools/other/", (route) =>
    route.fulfill({ contentType: "text/html", body: '<p id="top">Other</p>' }),
  );
  const top = page.locator(".back-to-top");
  await top.waitFor({ state: "hidden" });
  await page.evaluate(() => window.scrollTo(0, 600));
  await top.waitFor();
  await top.click();
  assert.equal(page.url(), "https://rea.tools/other/#top");
});

await test("back-to-top preserves scroll for other windows and focuses the brand for self", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><head><base target="_blank"></head>
    <body id="top" style="height:3000px">
    <a class="brand" href="/">REA</a>
    <a class="back-to-top" style="position:fixed;bottom:1rem" href="#top">Top</a>
    <script src="main.js"></script>`,
  );
  await page
    .context()
    .route("https://rea.tools/**", (route) =>
      route.fulfill({ contentType: "text/html", body: '<p id="top">Top</p>' }),
    );
  const top = page.locator(".back-to-top");
  await top.waitFor({ state: "hidden" });
  await page.evaluate(() => window.scrollTo(0, 600));
  for (const target of ["docs", ""]) {
    await top.evaluate((link, value) => {
      link.target = value;
    }, target);
    const popup = page.waitForEvent("popup", { timeout: 5000 });
    await top.click();
    const tab = await popup;
    assert.equal(new URL(tab.url()).hash, "#top");
    await tab.close();
    assert.equal(await page.evaluate(() => window.scrollY), 600);
    assert.equal(page.url(), "https://rea.tools/");
  }
  await top.evaluate((link) => {
    link.target = "_self";
  });
  await top.click();
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  assert.ok(
    await page
      .locator(".brand")
      .evaluate((link) => link === document.activeElement),
  );
});

await test("home navigation ignores fragments resolved to another document", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openFragmentPage(
    browser,
    `<!doctype html><head><base href="/other/"></head>
      <body><details data-home-nav>
      <summary><span data-home-nav-current>Menu</span></summary>
      <a href="#entry">Other entry</a></details>
      <section id="entry"><h2>Local entry</h2></section>
      <script defer src="/main.js"></script><script type="module" src="/home.js"></script>`,
  );
  assert.equal(
    await page.locator("[data-home-nav-current]").textContent(),
    "Menu",
  );
  assert.equal(
    await page.locator("[data-home-nav] a").getAttribute("aria-current"),
    null,
  );
});
