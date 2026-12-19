import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

await test("modified fragment clicks leave the current page in place", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: "reduce" });
  await page.route("https://rea.tools/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><head><link rel="stylesheet" href="styles.css"></head>
      <body id="top" style="height:3000px">
      <a class="brand" href="/">REA</a>
      <a href="#entry">Read</a>
      <details><summary>More</summary><p id="entry">Entry</p></details>
      <a class="back-to-top" href="#top">Top</a>
      <script src="main.js"></script>`,
    }),
  );
  for (const file of ["main.js", "i18n.js", "styles.css"]) {
    await page.route("https://rea.tools/" + file, (route) =>
      route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      }),
    );
  }
  await page.goto("https://rea.tools/");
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
