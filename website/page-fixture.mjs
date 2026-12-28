import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

export const origin = "https://rea.tools";

export const launchBrowser = () =>
  chromium.launch({ executablePath: process.env.REA_BROWSER_EXECUTABLE });

export const closePagesAfter = (t, browser) =>
  t.after(() =>
    Promise.all(browser.contexts().map((context) => context.close())),
  );

export const articlePage = (sections) =>
  `<!doctype html><html lang="en"><head><script type="module" src="/assets/page.js"></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`;

export async function openPage(page, body) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname.startsWith("/assets/"))
      return route.fulfill({
        path: fileURLToPath(new URL("public" + url.pathname, import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(origin + "/");
}
