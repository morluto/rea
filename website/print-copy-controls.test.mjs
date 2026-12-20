import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

await test("copy buttons are omitted from printed pages", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const origin = "https://rea.tools";
  const body =
    '<!doctype html><html lang="en" data-theme="dark"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<main class="home-page"><div class="agent-terminal">' +
    '<div class="terminal-header"><button class="copy-button" type="button">Copy</button></div>' +
    '<p class="terminal-prompt"><span>Install REA</span></p></div>' +
    '<div class="code-block code-inline"><code>npx rea</code>' +
    '<button class="copy-button" type="button">Copy</button></div></main></body></html>';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css")
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  const displays = await page
    .locator(".copy-button")
    .evaluateAll((buttons) =>
      buttons.map((button) => getComputedStyle(button).display),
    );
  assert.deepEqual(displays, ["none", "none"]);
  assert.notEqual(
    await page
      .locator(".code-inline code")
      .evaluate((element) => getComputedStyle(element).display),
    "none",
    "the command remains printable",
  );
  await page.emulateMedia({ media: "screen" });
  assert.equal(await page.locator(".copy-button").first().isVisible(), true);
});
