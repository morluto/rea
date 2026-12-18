import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";

async function openRtlHome(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const files = new Map([
    ["/ar/", "ar/index.html"],
    ["/assets/styles.css", "assets/styles.css"],
  ]);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    return file
      ? route.fulfill({
          path: fileURLToPath(new URL(`_site/${file}`, import.meta.url)),
        })
      : route.abort();
  });
  await page.goto(origin + "/ar/", { waitUntil: "domcontentloaded" });
  return page;
}

const thoughtTail = (page, pseudo) =>
  page
    .locator(".expert-thought")
    .first()
    .evaluate(
      (element, pseudo) => {
        const style = getComputedStyle(element, pseudo);
        return { left: style.left, right: style.right };
      },
      pseudo,
    );

await test("narrow RTL pages point the reasoning tails at the illustration", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());

  const page = await openRtlHome(browser, 390);
  const thought = await page.locator(".expert-thought").first().boundingBox();
  const illustration = await page.locator(".expert-illustration").boundingBox();
  assert.ok(
    illustration.x + illustration.width <= thought.x,
    "the illustration sits to the left of the reasoning",
  );
  assert.equal((await thoughtTail(page, "::before")).left, "-18px");
  assert.equal((await thoughtTail(page, "::after")).left, "-30px");

  const wide = await openRtlHome(browser, 1440);
  assert.equal((await thoughtTail(wide, "::before")).right, "38px");
  assert.equal((await thoughtTail(wide, "::after")).right, "47px");
});
