import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const pageBody = (sections) =>
  `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`;

await test("contents ignore mixed-case aria-hidden headings and text", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const sections =
    ["first", "second", "third"]
      .map(
        (id) =>
          `<section class="article-section" id="${id}"><h2>${id}</h2></section>`,
      )
      .join("") +
    '<section class="article-section" id="decorative"><div aria-hidden="TRUE"><h2>Decorative</h2></div><h2>Visible</h2></section>' +
    '<section class="article-section" id="ornament"><h2><span aria-hidden="True">Ornament</span> Readable</h2></section>';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({
        contentType: "text/html",
        body: pageBody(sections),
      });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  assert.deepEqual(await page.locator(".toc a").allTextContents(), [
    "first",
    "second",
    "third",
    "Visible",
    "Readable",
  ]);
  assert.deepEqual(
    await page
      .locator("#decorative .anchor-btn")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.parentElement.textContent),
      ),
    ["Visible#"],
  );
  assert.equal(
    await page.locator("#ornament h2").getAttribute("aria-label"),
    "Readable",
  );
});
