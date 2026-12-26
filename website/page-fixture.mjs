import { fileURLToPath } from "node:url";

export const origin = "https://rea.tools";

export const articlePage = (sections) =>
  `<!doctype html><html lang="en"><head><script type="module" src="/assets/page.js"></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`;

export async function openPage(page, body) {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (["/assets/page.js", "/assets/heading-text.js"].includes(url.pathname))
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public" + url.pathname, import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(origin + "/");
}
