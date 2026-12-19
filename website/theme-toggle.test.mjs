import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

await test("the theme switch works before its translated labels load", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  let releaseTranslations;
  const translationsMayLoad = new Promise((resolve) => {
    releaseTranslations = resolve;
  });
  let translationsRequested;
  const requestStarted = new Promise((resolve) => {
    translationsRequested = resolve;
  });
  const page = await browser.newPage();
  t.after(() => {
    releaseTranslations();
    return page.close();
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><head><meta name="theme-color" content="#0b0e11" /><script defer src="/assets/theme.js"></script></head><body><button type="button" data-theme-toggle>Theme</button></body></html>',
      });
    }
    if (url.pathname === "/assets/theme.js") {
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/theme.js", import.meta.url)),
      });
    }
    if (url.pathname === "/assets/i18n.js") {
      translationsRequested();
      await translationsMayLoad;
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/i18n.js", import.meta.url)),
      });
    }
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await requestStarted;
  const toggle = page.locator("[data-theme-toggle]");
  assert.equal(
    await toggle.getAttribute("aria-label"),
    "Switch to light mode",
    "the visible switch has an accessible name while translations load",
  );
  await toggle.click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "light",
    "an early click still changes the theme",
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-theme")),
    "light",
  );
});

await test("the theme switch stays usable when translated labels fail to load", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/") {
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><head><meta name="theme-color" content="#0b0e11" /><script defer src="/assets/theme.js"></script></head><body><button type="button" data-theme-toggle>Theme</button></body></html>',
      });
    }
    if (url.pathname === "/assets/theme.js") {
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/theme.js", import.meta.url)),
      });
    }
    return route.abort();
  });
  const translationsFailed = page.waitForEvent("requestfailed", {
    predicate: (request) => request.url().endsWith("/assets/i18n.js"),
  });
  await page.goto(`${origin}/`);
  await translationsFailed;
  await page.waitForTimeout(100);
  const toggle = page.locator("[data-theme-toggle]");
  assert.equal(
    await toggle.isVisible(),
    true,
    "a translation failure keeps the theme switch visible",
  );
  assert.equal(await toggle.getAttribute("aria-label"), "Switch to light mode");
  await toggle.click();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.theme),
    "light",
    "a translation failure keeps the theme switch functional",
  );
  assert.equal(
    await page.evaluate(() => localStorage.getItem("rea-theme")),
    "light",
  );
});
