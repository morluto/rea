import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const example = new URL("public/examples/notes-web/", import.meta.url);
await test("a canceled click leaves Notes unchanged and the next click downloads the CSV", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.exportRequests = 0;
    window.createdBlobs = 0;
    const fetchNotes = window.fetch;
    window.fetch = (...args) => {
      window.exportRequests += 1;
      return fetchNotes(...args);
    };
    const createObjectURL = URL.createObjectURL;
    URL.createObjectURL = (blob) => {
      window.createdBlobs++;
      return createObjectURL.call(URL, blob);
    };
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const name = {
      "/": "index.html",
      "/export.js": "export.js",
      "/notes.json": "notes.json",
    }[url.pathname];
    return name
      ? route.fulfill({ path: fileURLToPath(new URL(name, example)) })
      : route.abort();
  });
  await page.goto(origin + "/");
  const button = page.locator("#export");
  await page.evaluate(() => {
    document.addEventListener("click", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await button.click();
  assert.equal(await page.evaluate(() => window.exportRequests), 0);
  assert.equal(await page.evaluate(() => window.createdBlobs), 0);
  assert.equal(await page.getByRole("status").innerText(), "Ready to export.");
  const [csv] = await Promise.all([
    page.waitForEvent("download", { timeout: 5000 }),
    button.click(),
  ]);
  await page
    .locator("#status")
    .filter({ hasText: "Exported 2 notes to notes.csv." })
    .waitFor({ timeout: 5000 });
  assert.equal(csv.suggestedFilename(), "notes.csv");
  assert.equal(
    await readFile(await csv.path(), "utf8"),
    'id,title\n1,"First note"\n2,"Follow the export"\n',
  );
});
