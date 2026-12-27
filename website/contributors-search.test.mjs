import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const body =
  '<!doctype html><html lang="en"><head><script type="module" src="/assets/contributors.js"></script>' +
  '<script type="application/json" id="website-messages">{"Contributors: {count}":"[{count}]"}</script></head><body>' +
  '<div data-contributors-search hidden><input id="contributor-search" type="search"></div>' +
  '<p data-contributors-status role="status"></p>' +
  '<ul><li data-contributor="alice">alice</li><li data-contributor="bob">bob</li></ul>' +
  "<p data-contributors-empty hidden>No matching contributors.</p></body></html>";

async function contributorsPage(t, translations, locale, timezoneId) {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale, timezoneId });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/contributors.js") {
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(
          new URL("public/assets/contributors.js", import.meta.url),
        ),
      });
    }
    if (url.pathname === "/assets/i18n.js") return translations(route);
    return route.abort();
  });
  return page;
}

await test("the snapshot date uses the page language without shifting days", async (t) => {
  const page = await contributorsPage(
    t,
    (route) => route.abort(),
    "en-US",
    "America/Los_Angeles",
  );
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: body
        .replace('lang="en"', 'lang="fr"')
        .replace(
          "</body>",
          '<time data-contributors-updated datetime="2026-12-14">2026-12-14</time></body>',
        ),
    }),
  );
  await page.goto(origin + "/");
  const updated = page.locator("time[data-contributors-updated]");
  assert.equal(await updated.getAttribute("datetime"), "2026-12-14");
  assert.equal(await updated.textContent(), "14 déc. 2026");
});

await test("contributors search stays usable when translations fail", async (t) => {
  const page = await contributorsPage(t, (route) => route.abort());
  const failureHandled = page.waitForEvent("console", {
    predicate: (message) =>
      message.type() === "error" &&
      message.text().startsWith("Contributor label translation failed"),
    timeout: 5000,
  });
  await page.goto(`${origin}/`);
  await failureHandled;

  const search = page.locator("[data-contributors-search]");
  const input = page.locator("#contributor-search");
  const status = page.getByRole("status");
  await search.waitFor({ state: "visible", timeout: 5000 });
  await input.fill("ali");
  assert.equal(
    await page.locator('[data-contributor="alice"]').isVisible(),
    true,
  );
  assert.equal(
    await page.locator('[data-contributor="bob"]').isVisible(),
    false,
  );
  assert.equal(await status.textContent(), "Contributors: 1");
  for (const handle of [
    "@Alice",
    "＠Alice",
    "＠Ａｌｉｃｅ",
    "@ALİCE",
    "ALI\u0307CE",
    "alıce",
  ]) {
    await input.fill(handle);
    assert.equal(await input.inputValue(), handle);
    assert.deepEqual(
      await page.locator("[data-contributor]:visible").allTextContents(),
      ["alice"],
      handle,
    );
    assert.equal(await status.textContent(), "Contributors: 1");
  }
  await input.fill("nobody");
  assert.equal(
    await page.locator("[data-contributors-empty]").isVisible(),
    true,
  );
  assert.equal(await status.textContent(), "Contributors: 0");
});

await test("translations refresh the displayed count after loading", async (t) => {
  const { promise: translationsMayLoad, resolve: releaseTranslations } =
    Promise.withResolvers();
  const page = await contributorsPage(t, async (route) => {
    await translationsMayLoad;
    return route.fulfill({
      contentType: "text/javascript",
      path: fileURLToPath(new URL("public/assets/i18n.js", import.meta.url)),
    });
  });
  t.after(() => releaseTranslations());
  await page.goto(`${origin}/`);

  const status = page.getByRole("status");
  await page.locator("#contributor-search").fill("bob", { timeout: 5000 });
  assert.equal(await status.textContent(), "Contributors: 1");
  releaseTranslations();
  await status.filter({ hasText: "[1]" }).waitFor({ timeout: 5000 });
  assert.equal(await status.textContent(), "[1]");
});

await test("Escape cancels contributor search composition without clearing the committed query", async (t) => {
  const page = await contributorsPage(t, (route) => route.abort());
  await page.goto(`${origin}/`);
  const input = page.locator("#contributor-search");
  await input.fill("ali");
  const session = await page.context().newCDPSession(page);
  await session.send("Input.imeSetComposition", {
    text: "ce",
    selectionStart: 2,
    selectionEnd: 2,
  });
  assert.equal(await input.inputValue(), "alice");
  await input.press("Escape");
  await session.send("Input.imeSetComposition", {
    text: "",
    selectionStart: 0,
    selectionEnd: 0,
  });
  await session.detach();
  assert.equal(await input.inputValue(), "ali");
  assert.equal(await page.locator("[data-contributor]:visible").count(), 1);
  await input.press("Escape");
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.locator("[data-contributor]:visible").count(), 2);
});

await test("contributors match the query restored on history navigation", async (t) => {
  const page = await contributorsPage(t, (route) => route.abort());
  await page.route(origin + "/other", (route) =>
    route.fulfill({ contentType: "text/html", body: "<p>Other page</p>" }),
  );
  await page.goto(origin + "/");
  const input = page.locator("#contributor-search");
  await input.fill("ali");
  await page.goto(origin + "/other");
  await page.goBack();
  assert.equal(await input.inputValue(), "ali");
  assert.equal(await page.locator("[data-contributor]:visible").count(), 1);
  assert.equal(await page.getByRole("status").textContent(), "Contributors: 1");
});

await test("contributors can be filtered when the document language is unknown", async (t) => {
  const page = await contributorsPage(t, (route) => route.abort(), "ar-EG");
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: body.replace('lang="en"', 'lang=""'),
    }),
  );
  await page.goto(origin + "/");
  const input = page.locator("#contributor-search");
  assert.ok(await input.isVisible());
  await input.fill("@bob");
  assert.equal(await page.locator("[data-contributor]:visible").count(), 1);
  const status = page.getByRole("status");
  assert.equal(await status.textContent(), "Contributors: ١");

  await page.evaluate(() => {
    document.documentElement.lang = "en";
  });
  await input.fill("@alice");
  assert.equal(await status.textContent(), "Contributors: 1");
});

await test("typed GitHub handles keep their leading at sign in RTL editions", async (t) => {
  const page = await contributorsPage(t, (route) => route.abort());
  await page.goto(origin + "/");
  await page.addStyleTag({
    path: fileURLToPath(new URL("public/assets/styles.css", import.meta.url)),
  });
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
    document.querySelector("[data-contributors-search]").className =
      "contributors-search";
    document.querySelector("#contributor-search").placeholder =
      "اسم المستخدم على GitHub";
  });
  const input = page.getByRole("searchbox");
  const direction = () =>
    input.evaluate((node) => getComputedStyle(node).direction);
  assert.equal(await direction(), "rtl");
  await input.fill("@alice");
  assert.equal(await direction(), "ltr");
  await input.fill("");
  assert.equal(await direction(), "rtl");
});

await test("a contributor link starts filtered without making the query sticky", async (t) => {
  const page = await contributorsPage(t, (route) => route.abort());
  await page.goto(origin + "/?contributor=%40ALICE&ref=guide");
  const input = page.locator("#contributor-search");
  await input.waitFor({ state: "visible" });
  assert.equal(await input.inputValue(), "@ALICE");
  assert.deepEqual(
    await page.locator("[data-contributor]:visible").allTextContents(),
    ["alice"],
  );
  assert.equal(await page.getByRole("status").textContent(), "Contributors: 1");

  await input.fill("");
  assert.deepEqual(
    await page.locator("[data-contributor]:visible").allTextContents(),
    ["alice", "bob"],
  );
  assert.equal(new URL(page.url()).search, "?contributor=%40ALICE&ref=guide");
});

await test("changing contributor editions preserves a shared filter", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const source = "/rea/contributors/";
  const destination = "/rea/es/contributors/";
  const sourceBody = body
    .replace(
      "</head>",
      '<link rel="alternate" hreflang="es" href="' + destination + '"></head>',
    )
    .replace(
      "<body>",
      `<body><details class="language-picker" open>
      <summary>Language</summary>
      <a href="${source}" data-language="en" aria-current="true">English</a>
      <a href="${destination}?edition=es" data-language="es">Español</a>
      </details>`,
    );
  for (const method of ["picker", "suggestion"]) {
    await t.test(method, async () => {
      const page = await browser.newPage({ locale: "es-ES" });
      try {
        await page.route("**/*", (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== origin) return route.abort();
          if (url.pathname === source || url.pathname === destination)
            return route.fulfill({
              contentType: "text/html",
              body:
                url.pathname === source
                  ? sourceBody
                  : body.replace('lang="en"', 'lang="es"'),
            });
          if (
            ["/assets/contributors.js", "/assets/i18n.js"].includes(
              url.pathname,
            )
          )
            return route.fulfill({
              contentType: "text/javascript",
              path: fileURLToPath(
                new URL("public" + url.pathname, import.meta.url),
              ),
            });
          return route.abort();
        });
        await page.goto(
          origin + source + "?contributor=%40ALICE&ref=guide#people",
        );
        const link = page.locator(
          method === "picker"
            ? '.language-picker a[data-language="es"]'
            : ".language-suggestion a",
        );
        await link.click();
        await page.waitForURL(
          origin + destination + "?edition=es&contributor=%40ALICE#people",
          { timeout: 3000 },
        );
        const input = page.getByRole("searchbox");
        await input.waitFor();
        assert.equal(await input.inputValue(), "@ALICE");
        assert.deepEqual(
          await page.locator("[data-contributor]:visible").allTextContents(),
          ["alice"],
        );
      } finally {
        await page.close();
      }
    });
  }
});
