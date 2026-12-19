import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const body =
  '<!doctype html><html lang="en"><head><script type="module" src="/assets/contributors.js"></script></head><body>' +
  '<div data-contributors-search hidden><input id="contributor-search"></div>' +
  '<p data-contributors-status role="status"></p>' +
  '<ul><li data-contributor="alice">alice</li><li data-contributor="bob">bob</li></ul>' +
  '<p data-contributors-empty hidden>No matching contributors.</p></body></html>';

async function openContributors(browser, translations) {
  const page = await browser.newPage();
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/contributors.js") {
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/contributors.js", import.meta.url)),
      });
    }
    if (url.pathname === "/assets/i18n.js") return translations(route);
    return route.abort();
  });
  await page.goto(`${origin}/`);
  return page;
}

await test("contributors search works before and without translated labels", async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.REA_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await openContributors(browser, (route) => route.abort());
  const search = page.locator("[data-contributors-search]");
  await search.waitFor({ state: "visible", timeout: 5000 });
  await page.locator("#contributor-search").fill("ali");
  assert.equal(await page.locator('[data-contributor="alice"]').isVisible(), true);
  assert.equal(await page.locator('[data-contributor="bob"]').isVisible(), false);
  assert.equal(await page.locator("[data-contributors-status]").textContent(), "Contributors: 1");
  await page.locator("#contributor-search").fill("nobody");
  assert.equal(await page.locator("[data-contributors-empty]").isVisible(), true);
  assert.equal(await page.locator("[data-contributors-status]").textContent(), "Contributors: 0");

  const translated = await openContributors(browser, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "export const t = (message, values) => `[${values.count}]`;",
    }),
  );
  await translated.locator("#contributor-search").fill("bob");
  await translated.waitForFunction(
    () => document.querySelector("[data-contributors-status]").textContent === "[1]",
  );
});
