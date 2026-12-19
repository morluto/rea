import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const body = `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${["first", "second", "third"].map((id) => `<section class="article-section" id="${id}"><h2>${id}</h2>${"<p>Body text.</p>".repeat(40)}</section>`).join("")}</article></main></body></html>`;

await test("copying a section link updates the current contents entry", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  t.after(() => page.close());
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  await page.evaluate(() => {
    const heading = document.querySelector("#second h2");
    window.scrollTo(
      0,
      heading.getBoundingClientRect().top + window.scrollY - 320,
    );
  });
  await page.waitForFunction(() => {
    const current = document.querySelector(".toc a[aria-current]");
    const top = document
      .querySelector("#second h2")
      .getBoundingClientRect().top;
    return (
      Math.abs(top - 320) < 2 && current?.getAttribute("href") === "#first"
    );
  });
  await page
    .locator("#second .anchor-btn")
    .evaluate((button) => button.click());
  assert.equal(await page.evaluate(() => window.location.hash), "#second");
  await page.waitForFunction(
    () =>
      document.querySelector(".toc a[aria-current]")?.getAttribute("href") ===
      "#second",
    null,
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    const heading = document.querySelector("#second h2");
    window.scrollTo(
      0,
      heading.getBoundingClientRect().top + window.scrollY - 520,
    );
  });
  await page.waitForFunction(
    () => {
      const heading = document.querySelector("#second h2");
      const top = heading.getBoundingClientRect().top;
      const current = document.querySelector(".toc a[aria-current]");
      return (
        Math.abs(top - 520) < 2 && current?.getAttribute("href") === "#first"
      );
    },
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.evaluate(() => window.location.hash), "#second");
});
