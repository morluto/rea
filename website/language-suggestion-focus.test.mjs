import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { chromium } from "playwright-core";

const source = await readFile(
  new URL("./public/assets/i18n.js", import.meta.url),
  "utf8",
);

const origin = "https://rea.tools";

const pageHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="alternate" hreflang="en" href="/">
<link rel="alternate" hreflang="de" href="/de/">
</head>
<body>
<header>
<details class="language-picker">
  <summary>English</summary>
  <nav>
    <a href="/" lang="en" data-language="en" aria-current="true">English</a>
    <a href="/de/" lang="de" data-language="de">Deutsch</a>
  </nav>
</details>
</header>
<script type="application/json" id="website-messages">{}</script>
<script type="module" src="/assets/i18n.js"></script>
</body>
</html>`;

const serve = async (browser) => {
  const page = await browser.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "languages", {
      get: () => ["de-DE", "en"],
    });
  });
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/") {
      return route.fulfill({ contentType: "text/html", body: pageHtml });
    }
    if (pathname === "/assets/i18n.js") {
      return route.fulfill({ contentType: "text/javascript", body: source });
    }
    return route.abort();
  });
  await page.goto(origin + "/");
  return page;
};

await test("dismissing the language suggestion with the keyboard keeps focus in the picker", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await serve(browser);

  const dismiss = page.locator(".language-suggestion button");
  assert.equal(
    await dismiss.count(),
    1,
    "the suggestion offers a Dismiss button",
  );

  await dismiss.focus();
  await page.keyboard.press("Enter");

  assert.deepEqual(
    await page.evaluate(() => ({
      suggestion: document.querySelector(".language-suggestion") !== null,
      active: document.activeElement?.tagName,
      stored: localStorage.getItem("rea-language"),
    })),
    { suggestion: false, active: "SUMMARY", stored: "en" },
  );
});

await test("dismissing the language suggestion with the pointer does not move focus to the header", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await serve(browser);

  await page.locator(".language-suggestion button").click();

  assert.deepEqual(
    await page.evaluate(() => ({
      suggestion: document.querySelector(".language-suggestion") !== null,
      active: document.activeElement?.tagName,
      stored: localStorage.getItem("rea-language"),
    })),
    { suggestion: false, active: "BODY", stored: "en" },
  );
});
