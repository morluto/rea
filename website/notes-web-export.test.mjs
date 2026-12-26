import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const example = new URL("public/examples/notes-web/", import.meta.url);
const body =
  '<!doctype html><html lang="en"><head><script defer src="/export.js"></script></head><body>' +
  '<button type="button" id="export">Export notes</button>' +
  '<p id="status" role="status" aria-live="polite">Ready to export.</p></body></html>';

async function openExportPage(t) {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.addInitScript(() => {
    window.exportRequests = 0;
    window.createdBlobs = [];
    const fetchNotes = window.fetch;
    window.fetch = (...args) => {
      window.exportRequests += 1;
      return fetchNotes(...args);
    };
    const createObjectURL = URL.createObjectURL;
    URL.createObjectURL = (blob) => {
      window.createdBlobs.push(blob);
      return createObjectURL.call(URL, blob);
    };
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    const name = { "/export.js": "export.js", "/notes.json": "notes.json" }[
      url.pathname
    ];
    return name
      ? route.fulfill({
          contentType: name.endsWith(".js")
            ? "text/javascript"
            : "application/json",
          path: fileURLToPath(new URL(name, example)),
        })
      : route.abort();
  });
  await page.goto(`${origin}/`);
  return page;
}

await test("a canceled Export notes click leaves the browser example unchanged", async (t) => {
  const page = await openExportPage(t);
  const button = page.locator("#export");
  await page.evaluate(() => {
    document.addEventListener("click", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await button.click();
  assert.equal(await page.evaluate(() => window.exportRequests), 0);
  assert.equal(await page.evaluate(() => window.createdBlobs.length), 0);
  assert.equal(await page.locator("#status").textContent(), "Ready to export.");
  await button.click();
  await page
    .locator("#status")
    .filter({ hasText: "Exported 2 notes to notes.csv." })
    .waitFor({ timeout: 5000 });
  assert.equal(
    await page.evaluate(() => window.createdBlobs[0].text()),
    'id,title\n1,"First note"\n2,"Follow the export"\n',
  );
});

await test("a pending Notes export ignores repeat activations and allows a retry after failure", async (t) => {
  const page = await openExportPage(t);
  const button = page.locator("#export");
  const response = Promise.withResolvers();
  await page.route(
    "**/notes.json",
    async (route) => {
      await response.promise;
      await route.fulfill({ status: 503 });
    },
    { times: 1 },
  );
  await button.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => window.exportRequests), 1);
  assert.ok(await button.evaluate((el) => el === document.activeElement));
  assert.ok(await button.isDisabled());

  response.resolve();
  await page.getByText("Notes request failed: 503").waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.createdBlobs.length), 0);
  await page.keyboard.press("Enter");
  await page
    .getByText("Exported 2 notes to notes.csv.")
    .waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(() => window.exportRequests), 2);
  assert.equal(await page.evaluate(() => window.createdBlobs.length), 1);
  assert.equal(await button.isEnabled(), true);
});
