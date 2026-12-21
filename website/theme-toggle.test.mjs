import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const openThemePage = async (t, translations, body = null) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body:
          body ??
          '<!doctype html><html lang="en"><head><meta name="theme-color" content="#0b0e11" /><script defer src="/assets/theme.js"></script><script type="application/json" id="website-messages">{"Switch to dark mode":"Passer au mode sombre"}</script></head><body><button type="button" data-theme-toggle>Theme</button></body></html>',
      });
    }
    if (url.pathname === "/assets/theme.js") {
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/theme.js", import.meta.url)),
      });
    }
    if (url.pathname === "/assets/i18n.js") {
      return translations(route);
    }
    return route.abort();
  });
  return page;
};

await test("the theme switch works before its translated labels load", async (t) => {
  let releaseTranslations;
  const translationsMayLoad = new Promise((resolve) => {
    releaseTranslations = resolve;
  });
  let translationsRequested;
  const requestStarted = new Promise((resolve) => {
    translationsRequested = resolve;
  });
  t.after(() => releaseTranslations());
  const page = await openThemePage(t, async (route) => {
    translationsRequested();
    await translationsMayLoad;
    return route.fulfill({
      contentType: "text/javascript",
      path: fileURLToPath(new URL("public/assets/i18n.js", import.meta.url)),
    });
  });
  await page.goto(`${origin}/`);
  await requestStarted;
  const toggle = page.locator("[data-theme-toggle]");
  assert.equal(
    await toggle.getAttribute("aria-label"),
    "Switch to light mode",
    "the visible switch has an accessible name while translations load",
  );
  await toggle.click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "light",
    "an early click still changes the theme",
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-theme")),
    "light",
  );
  releaseTranslations();
  await page.getByRole("button", { name: "Passer au mode sombre" }).waitFor({
    timeout: 5000,
  });
});

await test("the theme switch stays usable when translated labels fail to load", async (t) => {
  const page = await openThemePage(t, (route) => route.abort());
  const failureHandled = page.waitForEvent("console", {
    predicate: (message) =>
      message.type() === "error" && /^Theme .* failed/u.test(message.text()),
    timeout: 5000,
  });
  await page.goto(`${origin}/`);
  await failureHandled;
  const toggle = page.locator("[data-theme-toggle]");
  assert.equal(
    await toggle.isVisible(),
    true,
    "a translation failure keeps the theme switch visible",
  );
  assert.equal(await toggle.getAttribute("aria-label"), "Switch to light mode");
  await toggle.click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "light",
    "a translation failure keeps the theme switch functional",
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-theme")),
    "light",
  );
});

await test("the theme switch works without theme-color metadata", async (t) => {
  const template = await readFile(
    new URL("templates/theme.html.tmpl", import.meta.url),
    "utf8",
  );
  const bootstrap = template
    .replace(/<meta name="theme-color"[^>]*>/u, "")
    .replace("${base}", "/");
  const page = await openThemePage(
    t,
    (route) => route.abort(),
    `<!doctype html><html lang="en"><head>${bootstrap}</head><body><button type="button" data-theme-toggle>Theme</button></body></html>`,
  );
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/`);
  const toggle = page.locator("[data-theme-toggle]");
  assert.equal(
    await toggle.getAttribute("aria-label"),
    "Switch to light mode",
    "the switch has an accessible name without a theme-color tag",
  );
  await toggle.click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "light",
    "a click still changes the theme without a theme-color tag",
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-theme")),
    "light",
  );
  assert.deepEqual(errors, []);
});

await test("mixed-case theme-color metadata follows the saved choice and toggle", async (t) => {
  const template = await readFile(
    new URL("templates/theme.html.tmpl", import.meta.url),
    "utf8",
  );
  const bootstrap = template
    .replace('<meta name="theme-color"', '<meta name="Theme-Color"')
    .replace("${base}", "/");
  const page = await openThemePage(
    t,
    (route) => route.abort(),
    `<!doctype html><html lang="en"><head>${bootstrap}
    <script>window.initialColor = document.querySelector("meta").content;</script>
    </head><body><button data-theme-toggle>Theme</button></body></html>`,
  );
  await page.addInitScript(() => localStorage.setItem("rea-theme", "light"));
  await page.goto(origin + "/");
  assert.equal(await page.evaluate(() => window.initialColor), "#ffffff");
  await page.locator("[data-theme-toggle]").click();
  assert.equal(await page.locator("meta").getAttribute("content"), "#0b0e11");
});

await test("the theme switch initializes when the script loads after DOMContentLoaded", async (t) => {
  const page = await openThemePage(
    t,
    (route) => route.abort(),
    '<!doctype html><html lang="en"><body><button data-theme-toggle>Theme</button></body></html>',
  );
  await page.goto(origin + "/");
  await page.addScriptTag({ url: "/assets/theme.js" });
  const toggle = page.locator("[data-theme-toggle]");
  assert.equal(await toggle.getAttribute("aria-label"), "Switch to light mode");
  await toggle.press("Enter");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  assert.equal(await toggle.getAttribute("aria-label"), "Switch to dark mode");
});

await test("dark-theme homepage content stays readable when printed", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="en" data-theme="dark"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<main class="home-page"><section class="home-intro"><div class="home-art"></div>' +
    '<h1>REA</h1><p class="lede">Read the guide.</p>' +
    '<div class="community-links"><a href="/community">Community</a></div></section>' +
    '<div class="home-announcement"><a href="/news">News</a></div>' +
    '<div class="home-setup">Install</div>' +
    '<div class="showcase-tablist"><button aria-selected="true">Game</button></div>' +
    "</main></body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  const styles = await page.evaluate(() => {
    const read = (selector, ...properties) => {
      const style = getComputedStyle(document.querySelector(selector));
      return properties.map((property) => style[property]);
    };
    const color = (selector) =>
      read(selector, "color", "backgroundColor", "borderColor", "textShadow");
    return {
      art: read(".home-art", "display")[0],
      lede: read(".home-intro .lede", "color", "textShadow"),
      community: color(".home-intro .community-links a"),
      announcement: color(".home-announcement a"),
      setup: read(".home-setup", "backgroundColor")[0],
      tabs: read(".showcase-tablist", "backgroundColor")[0],
      selected: read(
        ".showcase-tablist button[aria-selected]",
        "backgroundColor",
        "color",
      ),
    };
  });
  const black = [
    "rgb(0, 0, 0)",
    "rgba(0, 0, 0, 0)",
    "rgb(204, 204, 204)",
    "none",
  ];
  assert.deepEqual(styles, {
    art: "none",
    lede: ["rgb(0, 0, 0)", "none"],
    community: black,
    announcement: black,
    setup: "rgb(247, 249, 251)",
    tabs: "rgb(247, 249, 251)",
    selected: ["rgb(224, 239, 248)", "rgb(0, 0, 0)"],
  });
});

await test("a cached page picks up theme changes missed while frozen", async (t) => {
  const page = await openThemePage(t, (route) => route.abort());
  await page.goto(origin + "/");
  const restore = (choice) =>
    page.evaluate((value) => {
      if (value === null) localStorage.removeItem("rea-theme");
      else localStorage.setItem("rea-theme", value);
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true }),
      );
      return [
        document.documentElement.dataset.theme,
        document.querySelector('meta[name="theme-color"]').content,
        document
          .querySelector("[data-theme-toggle]")
          .getAttribute("aria-label"),
      ];
    }, choice);
  assert.deepEqual(await restore("light"), [
    "light",
    "#ffffff",
    "Switch to dark mode",
  ]);
  assert.deepEqual(await restore(null), [
    "dark",
    "#0b0e11",
    "Switch to light mode",
  ]);
});

await test("restoring the same stored choice keeps a page-only theme", async (t) => {
  const page = await openThemePage(t, (route) => route.abort());
  await page.goto(origin + "/");
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error("Storage full");
    };
  });
  await page.locator("[data-theme-toggle]").click();
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    ),
  );
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
});

await test("the home page navigation is omitted from printed output", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="en"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<main class="home-page"><details class="home-page-nav" data-home-nav open>' +
    '<summary>On this page</summary><nav><a href="#setup">Set up REA</a></nav>' +
    '</details><section class="section" id="setup"><h2>Set up REA</h2>' +
    "<p>Install REA.</p></section></main></body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  const navigation = page.locator(".home-page-nav");
  const display = () =>
    navigation.evaluate((element) => getComputedStyle(element).display);
  assert.equal(await display(), "none");
  assert.equal(
    await page
      .locator("#setup")
      .evaluate((element) => getComputedStyle(element).display),
    "block",
    "page content remains printable",
  );
  await page.emulateMedia({ media: "screen" });
  assert.notEqual(
    await display(),
    "none",
    "on-screen navigation stays available",
  );
});

await test("the contributor search is omitted from printed output", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="en"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<div class="contributors-toolbar"><h2 id="contributors-title">Contributors</h2>' +
    '<div class="contributors-search"><label for="contributor-search">Find a contributor</label>' +
    '<input id="contributor-search" type="search" placeholder="GitHub username" /></div></div>' +
    '<ul class="contributors-grid"><li><a class="contributor-card" href="/person">@person</a></li></ul>' +
    "</body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  const search = page.locator(".contributors-search");
  const display = () =>
    search.evaluate((element) => getComputedStyle(element).display);
  assert.equal(await display(), "none");
  assert.equal(
    await page
      .locator(".contributors-grid")
      .evaluate((element) => getComputedStyle(element).display),
    "grid",
    "the contributor directory remains printable",
  );
  await page.emulateMedia({ media: "screen" });
  assert.equal(
    await display(),
    "grid",
    "on-screen contributor search stays available",
  );
});

await test("the dinosaur demo controls are omitted from printed output", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="en"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<figure class="dino-demo" data-dino-demo><div class="dino-stage">' +
    '<canvas width="600" height="180"></canvas></div>' +
    '<div class="dino-controls"><div class="dino-buttons">' +
    '<button class="button" type="button">Play</button>' +
    '<button type="button">Jump</button>' +
    '<button type="button">Restart</button></div>' +
    '<label class="dino-speed-label">Speed <output>6.0</output>' +
    '<input type="range" /></label>' +
    '<label class="dino-auto-label"><input type="checkbox" /> Use the rule</label>' +
    '</div><p class="dino-status" role="status">Original rule: 6 → 13.</p>' +
    "</figure></body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  const controls = page.locator(".dino-controls");
  const display = () =>
    controls.evaluate((element) => getComputedStyle(element).display);
  assert.equal(await display(), "none");
  assert.notEqual(
    await page
      .locator(".dino-stage")
      .evaluate((element) => getComputedStyle(element).display),
    "none",
    "the dinosaur scene remains printable",
  );
  assert.notEqual(
    await page
      .locator(".dino-status")
      .evaluate((element) => getComputedStyle(element).display),
    "none",
    "the speed rule text remains printable",
  );
  await page.emulateMedia({ media: "screen" });
  assert.equal(
    await display(),
    "grid",
    "on-screen demo controls stay available",
  );
});

await test("printing Aegis keeps the calculation and captions without the interactive controls", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== origin ||
      !["/showcase/aegis/index.html", "/assets/styles.css"].includes(
        url.pathname,
      )
    )
      return route.abort();
    return route.fulfill({
      path: fileURLToPath(new URL("public" + url.pathname, import.meta.url)),
    });
  });
  await page.goto(origin + "/showcase/aegis/index.html");
  const controls = page.locator(
    ".aegis-clock-controls label, #aegis-clock, .aegis-clock-scale, [data-aegis-time], [data-aegis-check]",
  );
  await page.emulateMedia({ media: "print" });
  assert.equal(await controls.filter({ visible: true }).count(), 0);
  for (const selector of [
    "[data-aegis-code]",
    ".aegis-clock-controls .caption:first-of-type",
    "[data-aegis-check-result]",
    'a[href$="/aegis-otp.js"]',
  ])
    assert.ok(await page.locator(selector).isVisible(), selector);
  await page.emulateMedia({ media: "screen" });
  assert.equal(await controls.filter({ visible: true }).count(), 6);
});

await test("printing omits interactive buttons and keeps the home demo result", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="en"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<main class="home-page">' +
    '<div class="showcase-tabs" data-showcase-tabs>' +
    '<div class="showcase-tablist" role="tablist">' +
    '<button type="button" role="tab" aria-selected="true">Hopper</button>' +
    '<button type="button" role="tab" aria-selected="false" tabindex="-1">Aegis</button>' +
    "</div></div>" +
    '<figure class="percent-figure" data-percent-demo>' +
    '<div class="percent-operation" role="group">' +
    '<button type="button">200 + 10%</button>' +
    '<button type="button">200 × 10%</button></div>' +
    '<div class="percent-display">' +
    '<span class="percent-expression">200 + 20 =</span>' +
    "<strong data-percent-display>220</strong></div>" +
    '<div class="percent-controls">' +
    '<button type="button" class="percent-key">%</button>' +
    '<button type="button" class="percent-key">=</button>' +
    '<button type="button" class="percent-reset">Reset</button></div>' +
    '<p class="percent-status" data-percent-status>' +
    "10% of 200 is 20. Press = to add it.</p>" +
    "</figure>" +
    '<div class="step-selector">' +
    '<button type="button" aria-pressed="true">Decode branches</button>' +
    '<button type="button">Trace calls</button></div>' +
    "</main></body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  assert.equal(await page.locator("button:visible").count(), 0);
  assert.equal(await page.locator(".showcase-tablist").isVisible(), false);
  assert.equal(await page.locator(".percent-display").isVisible(), true);
  assert.equal(await page.locator(".percent-status").isVisible(), true);
  await page.emulateMedia({ media: "screen" });
  assert.equal(await page.locator("button:visible").count(), 9);
  assert.equal(await page.locator(".showcase-tablist").isVisible(), true);
});

await test("canceling a theme switch leaves the page and saved choice intact", async (t) => {
  const page = await openThemePage(t, (route) => route.abort());
  await page.goto(origin);
  const toggle = page.locator("[data-theme-toggle]");
  await toggle.click();
  await page.evaluate(() => {
    document.addEventListener("click", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await toggle.press("Enter");
  assert.equal(await toggle.getAttribute("aria-label"), "Switch to dark mode");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-theme")),
    "light",
  );
  await toggle.click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
});

await test("RTL homepages keep the expert rule equation in reading order", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="ar" dir="rtl"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<div class="expert-rule"><span>200 × 10 / 100</span>' +
    "<strong>20</strong></div></body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.goto(origin + "/");
  const positions = await page
    .locator(".expert-rule span")
    .evaluate((element) => {
      const text = element.firstChild;
      const range = document.createRange();
      const left = (offset) => {
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
        return range.getBoundingClientRect().left;
      };
      return [left(0), left(text.length - 1)];
    });
  assert.ok(
    positions[0] < positions[1],
    `First digit at ${positions[0]}, final digit at ${positions[1]}`,
  );
});

await test("RTL homepages keep the home percent rule equation in reading order", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body =
    '<!doctype html><html lang="ar" dir="rtl"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<div class="agent-percent-rule"><code>10% of 200 = 20</code>' +
    "<strong>200 + 20 = 220</strong></div></body></html>";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css") {
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    }
    return route.abort();
  });
  await page.goto(origin + "/");
  const characters = await page
    .locator(".agent-percent-rule strong")
    .evaluate((element) => {
      const text = element.firstChild;
      const range = document.createRange();
      return [...text.textContent].flatMap((character, offset) => {
        if (character.trim() === "") return [];
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
        return [{ character, left: range.getBoundingClientRect().left }];
      });
    });
  for (let index = 1; index < characters.length; index += 1) {
    const previous = characters[index - 1];
    const current = characters[index];
    assert.ok(
      previous.left < current.left,
      `"${previous.character}" and "${current.character}" are out of reading order: ${JSON.stringify(characters)}`,
    );
  }
});

await test("a missing theme script leaves space for the switch without exposing an inert button", async (t) => {
  const page = await openThemePage(
    t,
    (route) => route.abort(),
    '<!doctype html><html data-theme="dark"><body><button class="theme-toggle" data-theme-toggle></button><a href="/">Next</a></body></html>',
  );
  await page.goto(origin);
  await page.addStyleTag({
    path: fileURLToPath(new URL("public/assets/styles.css", import.meta.url)),
  });
  const toggle = page.locator("[data-theme-toggle]");
  const next = page.getByRole("link");
  const before = await next.boundingBox();
  assert.equal(await toggle.isVisible(), false);
  await page.keyboard.press("Tab");
  assert.ok(await next.evaluate((link) => link === document.activeElement));
  await page.addScriptTag({ url: "/assets/theme.js" });
  assert.equal(await toggle.isVisible(), true);
  assert.deepEqual(await next.boundingBox(), before);
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-label"), "Switch to dark mode");
});
