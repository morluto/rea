import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

await test("guide search retries, reuses its index and opens the matching heading", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  const page = await browser.newPage();
  const files = new Map([
    ["/get-started/", "get-started/index.html"],
    ["/assets/guide-search.js", "assets/guide-search.js"],
    ["/guide-search.json", "guide-search.json"],
    ["/assets/i18n.js", "assets/i18n.js"],
    ["/assets/styles.css", "assets/styles.css"],
  ]);
  let requests = 0;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    if (file === "guide-search.json" && ++requests === 1) {
      return route.fulfill({ status: 503 });
    }
    return file
      ? route.fulfill({
          path: fileURLToPath(new URL(`_site/${file}`, import.meta.url)),
        })
      : route.abort();
  });
  await page.goto(origin + "/get-started/");
  const input = page.getByRole("searchbox", { name: "Search guides" });
  const status = page.locator(".guide-search [role=status]");
  const links = page.locator(".guide-search a");
  assert.equal(requests, 0);
  await input.fill("agent");
  await status.filter({ hasText: "Guide search unavailable" }).waitFor();
  await input.fill("no-such-guide");
  await status.filter({ hasText: "No matching guides" }).waitFor();
  await input.fill("AGENT  choose");
  await links.filter({ hasText: "Choose a coding agent" }).waitFor();
  assert.equal(await status.textContent(), "Results (1)");
  await input.press("Tab");
  await page.keyboard.press("Escape");
  assert.equal(await input.inputValue(), "");
  assert.equal(await links.count(), 0);
  assert.equal(await status.textContent(), "");
  assert.ok(await input.evaluate((el) => document.activeElement === el));
  await input.fill("choose agent");
  await links.first().waitFor();
  assert.equal(requests, 2);
  await input.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForURL(origin + "/get-started/#choose-agent");
});

await test("Turkish guide search finds lowercase tool names and keeps Turkish casing", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  const page = await browser.newPage({ locale: "tr" });
  const files = new Map([
    ["/tr/get-started/", "tr/get-started/index.html"],
    ["/tr/guide-search.json", "tr/guide-search.json"],
    ["/assets/guide-search.js", "assets/guide-search.js"],
    ["/assets/i18n.js", "assets/i18n.js"],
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
  await page.goto(origin + "/tr/get-started/");
  const input = page.getByRole("searchbox", { name: "Kılavuzlarda ara" });
  const ida = page.getByRole("link", { name: /^IDA kurulumu · / });
  const computer = page.getByRole("link", {
    name: /^1\. Bilgisayarınızı hazırlayın · /,
  });
  const status = page.locator(".guide-search [role=status]");
  for (const query of ["IDA kurulumu", "ida kurulumu"]) {
    await input.fill(query);
    await status.filter({ hasText: /\S/ }).waitFor({ timeout: 5_000 });
    assert.equal(await ida.count(), 1, `search for "${query}"`);
    assert.equal(
      await ida.getAttribute("href"),
      origin + "/tr/guides/ghidra-ida-ai-agent/#ida",
    );
  }
  await input.fill("BİLGİSAYARINIZI");
  await computer.waitFor({ timeout: 5_000 });
  await input.fill("BILGISAYARINIZI");
  await status.filter({ hasText: /\S/ }).waitFor({ timeout: 5_000 });
  assert.equal(await computer.count(), 0);
});
await test("guide search opens matching setup and FAQ disclosures", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  for (const [locale, prefix, edition, setupQuery, privacyQuery] of [
    ["en", "", "", "working folder", "upload my app"],
    ["tr", "/rea", "/tr", "çalışma klasörü", "uygulamamı bir yere"],
  ]) {
    await t.test(locale, async () => {
      const page = await browser.newPage({ locale });
      try {
        const files = new Map([
          [`${edition}/get-started/`, `${edition}/get-started/index.html`],
          [`${edition}/faq/`, `${edition}/faq/index.html`],
          [`${edition}/guide-search.json`, `${edition}/guide-search.json`],
          ...["guide-search.js", "i18n.js", "main.js", "styles.css"].map(
            (name) => [`/assets/${name}`, `/assets/${name}`],
          ),
        ]);
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          const file =
            url.origin === origin &&
            url.pathname.startsWith(prefix + "/") &&
            files.get(url.pathname.slice(prefix.length));
          return file
            ? route.fulfill({
                path: fileURLToPath(new URL(`_site${file}`, import.meta.url)),
              })
            : route.abort();
        });

        const base = origin + prefix + edition;
        await page.goto(base + "/get-started/");
        const input = page.getByRole("searchbox");
        for (const [query, target, fragment] of [
          [setupQuery, "get-started", "working-folder"],
          [privacyQuery, "faq", "privacy"],
        ]) {
          const targetUrl = `${base}/${target}/#${fragment}`;
          await input.fill(query);
          const result = page.locator(`.guide-search a[href="${targetUrl}"]`);
          await result.waitFor({ timeout: 5_000 });
          await result.focus();
          await page.keyboard.press("Enter");
          await page.waitForURL(targetUrl);
          await page.locator(`details#${fragment}[open]`).waitFor();
          if (target === "get-started") {
            await page.locator(`details#${fragment} > summary`).click();
            assert.equal(
              await page.locator(`details#${fragment}[open]`).count(),
              0,
            );
            await result.press("Enter");
            await page.locator(`details#${fragment}[open]`).waitFor();
          }
        }
      } finally {
        await page.close();
      }
    });
  }
});
