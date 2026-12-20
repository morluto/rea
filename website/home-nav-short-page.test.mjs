import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";

await test("a short home page starts navigation at its first section", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body:
          '<!doctype html><html lang="en"><body>' +
          "<details data-home-nav><summary><span data-home-nav-current>Setup</span></summary>" +
          '<nav><a href="#setup" aria-current="location">Setup</a><a href="#deeper">Go deeper</a></nav></details>' +
          '<section id="setup"><h2>Setup</h2><p>Install REA.</p></section>' +
          '<section id="deeper"><h2>Go deeper</h2><p>Read the guide.</p></section>' +
          '<script type="module" src="/assets/home.js"></script></body></html>',
      });
    }
    if (url.pathname === "/assets/home.js") {
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/home.js", import.meta.url)),
      });
    }
    return route.abort();
  });
  await page.goto(`${origin}/`);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollHeight <= innerHeight,
    ),
    "the page fits in the viewport",
  );
  const current = page.locator("[data-home-nav] a[aria-current]");
  assert.equal(await current.getAttribute("href"), "#setup");
  assert.equal(
    await page.locator("[data-home-nav-current]").textContent(),
    "Setup",
  );
  await page.locator("[data-home-nav] summary").click();
  await page.locator('[data-home-nav] a[href="#deeper"]').click();
  await page
    .locator('[data-home-nav] a[href="#deeper"][aria-current="location"]')
    .waitFor({ state: "attached", timeout: 3000 });
});
