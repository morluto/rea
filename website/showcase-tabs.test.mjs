import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

await test("showcase arrow keys move visually left and right in each edition", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  for (const [route, right, left] of [
    ["/", "aegis", "hero"],
    ["/ar/", "hero", "aegis"],
    ["/fa/", "hero", "aegis"],
  ]) {
    await t.test(route, async (t) => {
      const page = await browser.newPage({
        reducedMotion: "reduce",
        viewport: { width: 1440, height: 900 },
      });
      t.after(() => page.close());
      const files = new Map([
        [route, route.slice(1) + "index.html"],
        ["/assets/home.js", "assets/home.js"],
        ["/assets/i18n.js", "assets/i18n.js"],
        ["/assets/styles.css", "assets/styles.css"],
      ]);
      await page.route("**/*", (request) => {
        const url = new URL(request.request().url());
        const file = url.origin === origin && files.get(url.pathname);
        return file
          ? request.fulfill({
              path: fileURLToPath(new URL(`_site/${file}`, import.meta.url)),
            })
          : request.abort();
      });
      await page.goto(origin + route);
      const tab = (id) => page.locator("#showcase-tab-" + id);
      const start = tab("dino");
      await start.click();
      const startBox = await start.boundingBox();
      for (const [key, neighbor, direction] of [
        ["ArrowRight", right, 1],
        ["ArrowLeft", left, -1],
      ]) {
        const expected = tab(neighbor);
        const expectedBox = await expected.boundingBox();
        assert.equal(startBox.y, expectedBox.y, "tabs share a row");
        assert.ok((expectedBox.x - startBox.x) * direction > 0);
        await start.press(key);
        assert.equal(await expected.getAttribute("aria-selected"), "true", key);
        assert.ok(
          await expected.evaluate((el) => el === document.activeElement),
        );
        assert.ok(
          await page.locator("#showcase-panel-" + neighbor).isVisible(),
        );
        await start.click();
      }
    });
  }
});
