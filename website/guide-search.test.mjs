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
  await input.fill("AGENT  ");
  const session = await page.context().newCDPSession(page);
  await session.send("Input.imeSetComposition", {
    text: "choose",
    selectionStart: 6,
    selectionEnd: 6,
  });
  assert.equal(await input.inputValue(), "AGENT  choose");
  await page.keyboard.press("Escape");
  await session.send("Input.imeSetComposition", {
    text: "",
    selectionStart: 0,
    selectionEnd: 0,
  });
  assert.equal(await input.inputValue(), "AGENT  ");
  await session.detach();
  await input.fill("AGENT  choose");
  await links.filter({ hasText: "Choose a coding agent" }).waitFor();
  assert.equal(await status.textContent(), "Results (1)");
  await input.press("Tab");
  await links.first().evaluate((link) => {
    link.addEventListener("keydown", (event) => event.preventDefault(), {
      once: true,
    });
  });
  await page.keyboard.press("Escape");
  assert.equal(await input.inputValue(), "AGENT  choose");
  assert.equal(await status.textContent(), "Results (1)");
  assert.ok(
    await links.first().evaluate((el) => document.activeElement === el),
  );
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

  await t.test(
    "search remains usable when translations fail to load",
    async () => {
      await page.route("**/assets/i18n.js", (route) => route.abort());
      await page.reload();
      await input.fill("choose agent", { timeout: 3000 });
      await links
        .filter({ hasText: "Choose a coding agent" })
        .waitFor({ timeout: 3000 });
      assert.equal(await status.textContent(), "Results (1)");
      await input.fill("no-such-guide");
      await status
        .filter({ hasText: "No matching guides" })
        .waitFor({ timeout: 3000 });
    },
  );
});

await test("Turkish guide search finds lowercase tool names and keeps Turkish casing", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  const page = await browser.newPage({ locale: "tr" });
  const translations = Promise.withResolvers();
  t.after(translations.resolve);
  let indexRequests = 0;
  const files = new Map([
    ["/tr/get-started/", "tr/get-started/index.html"],
    ["/tr/guide-search.json", "tr/guide-search.json"],
    ["/assets/guide-search.js", "assets/guide-search.js"],
    ["/assets/i18n.js", "assets/i18n.js"],
    ["/assets/styles.css", "assets/styles.css"],
  ]);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    if (file === "assets/i18n.js") await translations.promise;
    if (file === "tr/guide-search.json") indexRequests += 1;
    return file
      ? route.fulfill({
          path: fileURLToPath(new URL(`_site/${file}`, import.meta.url)),
        })
      : route.abort();
  });
  await page.goto(origin + "/tr/get-started/");
  const englishInput = page.getByRole("searchbox", { name: "Search guides" });
  await englishInput.fill("ida kurulumu", { timeout: 3000 });
  const status = page.locator(".guide-search [role=status]");
  const before = page.getByRole("link", { name: /^IDA kurulumu · / });
  await before.waitFor({ timeout: 3000 });
  const count = await page.locator(".guide-search a").count();
  const expectedFallback = `Results (${count})`;
  assert.equal(await status.textContent(), expectedFallback);
  const translatedStatus = await page.evaluate((count) => {
    const messages = JSON.parse(
      document.getElementById("website-messages").textContent,
    );
    return messages["Results ({count})"].replace(
      "{count}",
      count.toLocaleString("tr"),
    );
  }, count);
  assert.notEqual(translatedStatus, expectedFallback);
  translations.resolve();
  const input = page.getByRole("searchbox", { name: "Kılavuzlarda ara" });
  await status.filter({ hasText: translatedStatus }).waitFor({ timeout: 3000 });
  assert.equal(await input.inputValue(), "ida kurulumu");
  assert.equal(await page.locator(".guide-search a").count(), count);
  assert.equal(indexRequests, 1);
  const ida = page.getByRole("link", { name: /^IDA kurulumu · / });
  const computer = page.getByRole("link", {
    name: /^1\. Bilgisayarınızı hazırlayın · /,
  });
  for (const query of ["IDA kurulumu", "ida kurulumu"]) {
    await input.fill(query);
    await status.filter({ hasText: /\S/ }).waitFor({ timeout: 5_000 });
    assert.equal(await ida.count(), 1, `search for "${query}"`);
    assert.equal(
      await ida.getAttribute("href"),
      origin + "/tr/guides/ghidra-ida-ai-agent/#ida",
    );
  }
  const guide = page.getByRole("link", { name: /^Ghidra veya IDA’yı / });
  for (const query of ["IDA’yı", "ida’yı", "ida'yı"]) {
    await input.fill(query);
    await status.filter({ hasText: /\S/ }).waitFor({ timeout: 5000 });
    assert.equal(await guide.count(), 1, `search for "${query}"`);
    assert.equal(
      await guide.getAttribute("href"),
      origin + "/tr/guides/ghidra-ida-ai-agent/",
    );
  }
  const csv = page.getByRole("link", { name: /^2\. CSV’nin nerede / });
  for (const query of ["csv'nin", "csv’nin"]) {
    await input.fill(query);
    await status.filter({ hasText: /\S/ }).waitFor({ timeout: 5000 });
    assert.equal(await csv.count(), 1, `search for "${query}"`);
    assert.equal(
      await csv.getAttribute("href"),
      origin + "/tr/first-investigation/#ask",
    );
  }
  await input.fill("BİLGİSAYARINIZI");
  await computer.waitFor({ timeout: 5_000 });
  await input.fill("BILGISAYARINIZI");
  await status.filter({ hasText: /\S/ }).waitFor({ timeout: 5_000 });
  assert.equal(await computer.count(), 0);
});

await test("Spanish guide search matches unaccented vowels", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "es-ES" });
  const origin = "https://rea.tools";
  const files = new Map([
    ["/es/faq/", "_site/es/faq/index.html"],
    ["/es/guide-search.json", "_site/es/guide-search.json"],
    ["/assets/guide-search.js", "public/assets/guide-search.js"],
    ["/assets/i18n.js", "_site/assets/i18n.js"],
  ]);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    return file
      ? route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
      : route.abort();
  });
  await page.goto(origin + "/es/faq/");
  const input = page.getByRole("searchbox");
  const result = page.locator('.guide-search a[href$="/es/faq/#setup"]');
  for (const query of [
    "Configuración",
    "CONFIGURACION",
    "configuración".normalize("NFD"),
  ]) {
    await input.fill(query);
    await result.waitFor({ timeout: 3000 });
    assert.match(
      await result.textContent(),
      /^Configuración y actualizaciones/,
    );
  }
});

await test("French guide search matches unaccented queries", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "fr-FR" });
  const origin = "https://rea.tools";
  const files = new Map([
    ["/fr/get-started/", "_site/fr/get-started/index.html"],
    ["/fr/guide-search.json", "_site/fr/guide-search.json"],
    ["/assets/guide-search.js", "public/assets/guide-search.js"],
    ["/assets/i18n.js", "_site/assets/i18n.js"],
  ]);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    return file
      ? route.fulfill({ path: fileURLToPath(new URL(file, import.meta.url)) })
      : route.abort();
  });
  await page.goto(origin + "/fr/get-started/");
  const input = page.getByRole("searchbox");
  const result = page.locator(
    '.guide-search a[href$="/fr/guides/rl-environments/#run"]',
  );
  for (const query of ["Exécuter", "EXECUTER", "Exécuter".normalize("NFD")]) {
    await input.fill(query);
    await result.waitFor({ timeout: 3000 });
    assert.match(await result.textContent(), /^Exécuter l'environnement/);
  }
});

await test("guide search displays results for a restored query", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "ar-EG" });
  const origin = "https://rea.tools";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><meta name="Guide-Search" content="/index.json"><div class="page-heading"><p class="breadcrumb"></p></div><script src="/guide-search.js"></script></html>',
      });
    if (url.pathname === "/guide-search.js")
      return route.fulfill({
        path: fileURLToPath(
          new URL("public/assets/guide-search.js", import.meta.url),
        ),
      });
    if (url.pathname === "/index.json")
      return route.fulfill({
        json: [{ title: "Setup", path: "/setup/", sections: [] }],
      });
    if (url.pathname === "/setup/")
      return route.fulfill({ contentType: "text/html", body: "<p>Setup</p>" });
    return route.abort();
  });
  await page.goto(origin + "/");
  const input = page.getByRole("searchbox");
  await t.test(
    "a malformed index leaves no partial results before retry",
    async () => {
      await page.route(
        origin + "/index.json",
        (route) =>
          route.fulfill({
            json: [{ title: "Setup", path: "/setup/", sections: [] }, null],
          }),
        { times: 1 },
      );
      await input.fill("set", { timeout: 3000 });
      await page
        .getByText("Guide search unavailable")
        .waitFor({ timeout: 3000 });
      assert.equal(await page.getByRole("link").count(), 0);
    },
  );
  await input.fill("setup", { timeout: 3000 });
  await page.getByRole("link", { name: "Setup" }).click({ timeout: 3000 });
  await page.goBack();
  assert.equal(await input.inputValue(), "setup");
  await page.getByRole("link", { name: "Setup" }).waitFor({ timeout: 3000 });
  const status = page.getByRole("status");
  assert.equal(await status.textContent(), "Results (1)");

  await t.test(
    "search falls back to the browser locale without a page language",
    async () => {
      await page.evaluate(() =>
        document.documentElement.removeAttribute("lang"),
      );
      await input.fill("SETUP");
      await status.filter({ hasText: /\S/ }).waitFor({ timeout: 3000 });
      assert.equal(await status.textContent(), "Results (١)");
      assert.equal(await page.getByRole("link", { name: "Setup" }).count(), 1);
    },
  );
});

await test("guide labels are normalized once per locale across searches", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://rea.tools";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="guide-search" content="/index.json"><div class="page-heading"><p class="breadcrumb"></p></div><script src="/guide-search.js"></script></html>',
      });
    if (url.pathname === "/guide-search.js")
      return route.fulfill({
        path: fileURLToPath(
          new URL("public/assets/guide-search.js", import.meta.url),
        ),
      });
    if (url.pathname === "/index.json")
      return route.fulfill({
        json: [
          { title: "Istanbul", path: "guide/", sections: [["Tools", "tools"]] },
        ],
      });
    return route.abort();
  });
  await page.goto(origin);
  await page.evaluate(() => {
    const normalize = String.prototype.normalize;
    window.titleReads = 0;
    String.prototype.normalize = function (form) {
      if (String(this) === "Istanbul") window.titleReads++;
      return normalize.call(this, form);
    };
  });
  const input = page.getByRole("searchbox");
  const links = page.getByRole("link");
  await input.fill("ist");
  await links.first().waitFor({ timeout: 3000 });
  await input.fill("tools ist");
  await page
    .getByRole("link", { name: "Tools · Istanbul" })
    .waitFor({ timeout: 3000 });
  assert.equal(await page.evaluate(() => window.titleReads), 1);
  await page.evaluate(() => {
    document.documentElement.lang = "tr";
  });
  await input.fill("istanbul");
  await page.getByText("No matching guides").waitFor({ timeout: 3000 });
  await input.fill("ıstanbul");
  await links.first().waitFor({ timeout: 3000 });
  assert.equal(await page.evaluate(() => window.titleReads), 2);
});

await test("typed straight quotes match an opening single quotation mark", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://rea.tools";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><html lang="nl"><meta charset="utf-8"><meta name="guide-search" content="/index.json"><div class="page-heading"><p class="breadcrumb"></p></div><script src="/guide-search.js"></script></html>',
      });
    if (url.pathname === "/guide-search.js")
      return route.fulfill({
        path: fileURLToPath(
          new URL("public/assets/guide-search.js", import.meta.url),
        ),
      });
    if (url.pathname === "/i18n.js")
      return route.fulfill({
        path: fileURLToPath(new URL("public/assets/i18n.js", import.meta.url)),
      });
    if (url.pathname === "/index.json")
      return route.fulfill({
        json: [
          {
            title: "Waar gaat ‘Export notes’ naartoe?",
            path: "/export-notes/",
            sections: [],
          },
        ],
      });
    return route.abort();
  });
  await page.goto(origin);
  await page.getByRole("searchbox").fill("'Export notes'");
  await page
    .getByRole("link", { name: "Waar gaat ‘Export notes’ naartoe?" })
    .waitFor({ timeout: 3000 });
});

await test("Arabic guide search matches headings with optional vowel marks", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://rea.tools";
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html lang="ar"><meta name="guide-search" content="/index.json"><div class="page-heading"><p class="breadcrumb"></p></div>',
    }),
  );
  await page.route(origin + "/i18n.js", (route) => route.abort());
  await page.route(origin + "/index.json", (route) =>
    route.fulfill({
      json: [
        {
          title: "Electron",
          path: "/ar/guides/javascript/",
          sections: [["تتبّع كود التصدير", "follow"]],
        },
      ],
    }),
  );
  await page.goto(origin + "/");
  await page.addScriptTag({
    path: fileURLToPath(
      new URL("public/assets/guide-search.js", import.meta.url),
    ),
  });
  const input = page.getByRole("searchbox");
  const link = page.getByRole("link");
  for (const query of ["تتبع كود", "تَتَبَّع كود", "تتبّع كود"]) {
    await input.fill(query);
    await page
      .getByRole("status")
      .filter({ hasText: /\S/ })
      .waitFor({ timeout: 3000 });
    assert.equal(await link.count(), 1, query);
    assert.equal(await link.textContent(), "تتبّع كود التصدير · Electron");
    assert.equal(
      await link.getAttribute("href"),
      origin + "/ar/guides/javascript/#follow",
    );
  }
  await input.fill("\u064e");
  await page.getByText("No matching guides").waitFor({ timeout: 3000 });
  assert.equal(await link.count(), 0);
});

await test("Persian guide search finds headings without typing a half-space", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://rea.tools";
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    if (
      ![
        "/fa/get-started/",
        "/fa/guide-search.json",
        "/assets/guide-search.js",
      ].includes(pathname)
    )
      return route.abort();
    const file = pathname.endsWith("/") ? pathname + "index.html" : pathname;
    return route.fulfill({
      path: fileURLToPath(new URL("_site" + file, import.meta.url)),
    });
  });
  await page.goto(origin + "/fa/get-started/");
  const input = page.getByRole("searchbox");
  const link = page.locator(
    '.guide-search a[href$="/fa/guides/ghidra-ida-ai-agent/#ida"]',
  );
  for (const query of [
    "راهاندازی IDA",
    "راه\u200cاندازی IDA",
    "راه اندازی IDA",
  ]) {
    await input.fill(query);
    await page
      .locator(".guide-search [role=status]")
      .filter({ hasText: /\S/ })
      .waitFor({ timeout: 3000 });
    assert.equal(await link.count(), 1, query);
    assert.ok((await link.textContent()).startsWith("راه\u200cاندازی IDA"));
    assert.equal(
      await link.getAttribute("href"),
      origin + "/fa/guides/ghidra-ida-ai-agent/#ida",
    );
  }
  await input.fill("\u200c");
  await page.getByText("No matching guides").waitFor({ timeout: 3000 });
  assert.equal(await page.locator(".guide-search a").count(), 0);
});

await test("the beginner guide keeps the last contents link reachable on short screens", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1024, height: 320 },
    reducedMotion: "reduce",
  });
  const guide = "guides/new-to-ai-agents/";
  const url = "https://rea.tools/" + guide;
  await page.route("**/*", (route) => {
    const request = route.request().url();
    const file = request === url ? guide + "index.html" : "assets/styles.css";
    if (request !== url && request !== "https://rea.tools/assets/styles.css")
      return route.abort();
    return route.fulfill({
      path: fileURLToPath(new URL(`_site/${file}`, import.meta.url)),
    });
  });
  await page.goto(url);
  await page
    .locator(".article-layout")
    .evaluate((article) => article.scrollIntoView());
  const entries = page.locator(".contents a");
  await entries.first().focus();
  const count = await entries.count();
  for (let index = 1; index < count; index++) await page.keyboard.press("Tab");
  const last = entries.last();
  assert.ok(await last.evaluate((link) => document.activeElement === link));
  const box = await last.boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height);
  await page.keyboard.press("Enter");
  await page.waitForURL(url + "#next", { timeout: 3000 });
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
