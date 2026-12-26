import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

await test("copy one guide section and recover from a denied clipboard write", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools";
  const page = await browser.newPage();
  const files = new Map([
    ["/get-started/", "get-started/index.html"],
    ["/assets/main.js", "assets/main.js"],
    ["/assets/heading-text.js", "assets/heading-text.js"],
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
  await page
    .context()
    .grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.goto(`${origin}/get-started/?preview=1#choose-agent`);
  const button = page.locator("#choose-agent .section-copy");
  await page
    .locator("#choose-agent .section-copy[aria-label]")
    .waitFor({ timeout: 3000 });
  const namedAction = (name) => page.getByRole("button", { name, exact: true });
  assert.equal(
    await namedAction(
      "Copy section as Markdown: 2. Choose a coding agent",
    ).count(),
    1,
  );
  assert.equal(
    await namedAction(
      "Copy section as Markdown: 1. Prepare your computer",
    ).count(),
    1,
  );
  const codex = page.locator("#client-codex");
  await codex.locator("summary").first().click();
  for (const platform of ["Windows PowerShell", "macOS / Linux", "Terminal"]) {
    assert.equal(
      await codex
        .getByRole("button", { name: `Copy command: ${platform}`, exact: true })
        .count(),
      1,
    );
  }
  await codex.locator("summary").first().click();
  await button.press("Enter");
  await page.locator("#choose-agent .section-copy:text-is('Copied')").waitFor();
  assert.equal(
    await namedAction("Copied: 2. Choose a coding agent").count(),
    1,
  );
  const text = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(text, /^## 2\. Choose a coding agent/);
  assert.doesNotMatch(text, /## 3\. Connect REA/);
  assert.ok(text.endsWith(`${origin}/get-started/#choose-agent`));

  await t.test(
    "section copy works when translation loading fails",
    async () => {
      await page.evaluate(() => {
        localStorage.setItem(
          "rea-github-stars",
          JSON.stringify({ stars: 1234, time: Date.now() }),
        );
      });
      await page.route("**/assets/i18n.js", (route) => route.abort());
      await page.reload();
      const github = page.getByRole("link", {
        name: "REA on GitHub (1,234)",
        exact: true,
      });
      await github.waitFor({ timeout: 5000 });
      assert.equal(await github.getAttribute("title"), "REA on GitHub (1,234)");
      await button.waitFor();
      await page.evaluate(() => navigator.clipboard.writeText(""));
      await button.press("Enter");
      await page
        .locator("#choose-agent .section-copy:text-is('Copied')")
        .waitFor();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        text,
      );
    },
  );

  await page.context().clearPermissions();
  const session = await page.context().newCDPSession(page);
  await session.send("Browser.setPermission", {
    permission: { name: "clipboard-write" },
    setting: "denied",
    origin,
    browserContextId: (await session.send("Target.getTargetInfo")).targetInfo
      .browserContextId,
  });
  await button.press("Enter");
  const field = page.getByRole("textbox", { name: "Copy manually" });
  await field.waitFor({ timeout: 5000 });
  await field.evaluate((el) => {
    el.addEventListener("keydown", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await field.press("Escape");
  assert.equal(await field.count(), 1);
  assert.ok(await field.evaluate((el) => document.activeElement === el));
  assert.equal(await field.inputValue(), text);
  assert.ok(
    await field.evaluate(
      (el) =>
        el.readOnly &&
        el.selectionStart === 0 &&
        el.selectionEnd === el.value.length,
    ),
  );
  await field.press("Escape");
  assert.equal(await field.count(), 0);
  assert.ok(await button.evaluate((el) => document.activeElement === el));

  await t.test(
    "a late denial cannot steal another section's manual selection",
    async () => {
      await page.evaluate(() => {
        const first = Promise.withResolvers();
        window.denyFirstWrite = () => first.reject(new Error("Denied"));
        let writes = 0;
        navigator.clipboard.writeText = () =>
          ++writes === 1 ? first.promise : Promise.reject(new Error("Denied"));
      });
      await page.locator("#computer .section-copy").press("Enter");
      await button.press("Enter");
      await field.waitFor({ timeout: 5000 });
      await page.evaluate(() => window.denyFirstWrite());
      assert.equal(await field.inputValue(), text);
      assert.ok(await field.evaluate((el) => document.activeElement === el));
      await field.press("Escape");
    },
  );

  await t.test(
    "a late denial cannot replace a newer successful copy",
    async () => {
      await page.evaluate(() => {
        const first = Promise.withResolvers();
        window.denyFirstWrite = () => first.reject(new Error("Denied"));
        let writes = 0;
        navigator.clipboard.writeText = () =>
          ++writes === 1 ? first.promise : Promise.resolve();
      });
      await button.press("Enter");
      await button.press("Enter");
      await page.evaluate(() => window.denyFirstWrite());
      assert.equal(await field.count(), 0);
      assert.equal(await button.textContent(), "Copied");
      assert.ok(await button.evaluate((el) => document.activeElement === el));
    },
  );

  await t.test(
    "a late success cannot replace the retry's manual copy prompt",
    async () => {
      await page.evaluate(() => {
        const first = Promise.withResolvers();
        window.finishFirstWrite = first.resolve;
        let writes = 0;
        navigator.clipboard.writeText = () =>
          ++writes === 1 ? first.promise : Promise.reject(new Error("Denied"));
      });
      await button.press("Enter");
      await button.press("Enter");
      await field.waitFor({ timeout: 5000 });
      await page.evaluate(() => window.finishFirstWrite());
      assert.equal(await button.textContent(), "Copy section as Markdown");
      assert.equal(await field.inputValue(), text);
      assert.ok(await field.evaluate((el) => document.activeElement === el));
      await field.press("Escape");
    },
  );
});

await test("code and section copy work while translations are still loading", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://rea.tools";
  const translationRequested = Promise.withResolvers();
  const releaseTranslation = Promise.withResolvers();
  t.after(releaseTranslation.resolve);
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="de"><meta charset="utf-8">
        <button data-copy="command">Befehl kopieren</button>
        <code id="command">rea doctor</code>
        <button data-copy="help">Hilfe kopieren</button>
        <code id="help">rea --help</code>
        <p id="copy-status" role="status"></p>
        <section id="start"><h2>Set<span hidden>Draft</span><span aria-hidden="TRUE">★</span>up<br><img alt="Guide"><button class="anchor-btn">#</button></h2></section>
        <section id="more"><h2>Hilfe</h2></section>
        <script type="application/json" id="section-markdown">{"start":"## Setup","more":"## Hilfe"}</script>
        <script type="application/json" id="website-messages">{"Copy section as Markdown":"Abschnitt kopieren","Copied":"Kopiert","Selected":"Ausgewählt","Copy manually":"Manuell kopieren","Code selected. Use your keyboard to copy it.":"Code ausgewählt."}</script>
        <script src="/main.js" defer></script>`,
    }),
  );
  for (const file of ["main.js", "heading-text.js"])
    await page.route(origin + "/" + file, (route) =>
      route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      }),
    );
  await page.route(origin + "/i18n.js", async (route) => {
    translationRequested.resolve();
    await releaseTranslation.promise;
    await route.fulfill({
      path: fileURLToPath(new URL("public/assets/i18n.js", import.meta.url)),
    });
  });
  await page.addInitScript(() => {
    window.copied = [];
    navigator.clipboard.writeText = async (text) => {
      if (text === "rea --help" || text === "## Hilfe")
        throw new Error("Denied");
      window.copied.push(text);
    };
  });
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  await translationRequested.promise;
  const command = page.locator('[data-copy="command"]');
  await command.press("Enter");
  const section = page.locator("#start .section-copy");
  assert.deepEqual(
    {
      copied: await page.evaluate(() => window.copied),
      sectionButton: await section.count(),
    },
    { copied: ["rea doctor"], sectionButton: 1 },
  );

  await page
    .getByRole("button", {
      name: "Copy section as Markdown: Setup Guide",
      exact: true,
    })
    .waitFor({ timeout: 3000 });
  await section.press("Enter", { timeout: 3000 });
  assert.deepEqual(await page.evaluate(() => window.copied), [
    "rea doctor",
    "## Setup",
  ]);
  const help = page.locator('[data-copy="help"]');
  await help.press("Enter");
  await page.locator("#more .section-copy").press("Enter");
  const field = page.getByRole("textbox", { name: "Copy manually" });
  await field.waitFor({ timeout: 3000 });
  await page.clock.runFor(1500);
  releaseTranslation.resolve();
  await section.and(page.getByRole("button", { name: "Kopiert" })).waitFor();
  assert.equal(await command.textContent(), "Kopiert");
  assert.equal(await help.textContent(), "Ausgewählt");
  assert.equal(
    await page.getByRole("status").textContent(),
    "Code ausgewählt.",
  );
  const translatedField = page.getByRole("textbox", {
    name: "Manuell kopieren",
  });
  assert.deepEqual(
    await translatedField.evaluate((field) => [
      field === document.activeElement,
      field.value,
      field.selectionStart,
      field.selectionEnd,
    ]),
    [true, "## Hilfe", 0, "## Hilfe".length],
  );
  await page.clock.runFor(500);
  assert.equal(
    await section.getAttribute("aria-label"),
    "Abschnitt kopieren: Setup Guide",
  );
  assert.equal(await section.textContent(), "Abschnitt kopieren");
  assert.equal(await command.textContent(), "Befehl kopieren");
  assert.equal(await help.textContent(), "Hilfe kopieren");

  await t.test("one unreadable heading leaves copy usable", async () => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(origin + "/heading-text.js", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `export function headingText(heading) {
          if (heading.parentElement.id === "start") throw new Error("Unreadable heading");
          return heading.textContent;
        }`,
      }),
    );
    await page.reload();
    await page
      .getByRole("button", { name: "Abschnitt kopieren: Hilfe", exact: true })
      .waitFor({ timeout: 3000 });
    await section
      .and(
        page.getByRole("button", { name: "Abschnitt kopieren", exact: true }),
      )
      .press("Enter", { timeout: 3000 });
    assert.deepEqual(await page.evaluate(() => window.copied), ["## Setup"]);
    assert.deepEqual(errors, []);
  });
});

await test("a stale code copy cannot replace another button's announcement or selection", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const origin = "https://rea.tools/";
  const page = await browser.newPage();
  await page.route(origin, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        <section id="guide"><h2>Guide</h2></section>
        <script type="application/json" id="section-markdown">{"guide":"# Guide"}</script>
        <button data-copy="first">First</button><code id="first">one</code>
        <button data-copy="second">Second</button><code id="second">two</code>
        <p id="copy-status" role="status"></p>
        <script src="main.js"></script>`,
    }),
  );
  for (const file of ["main.js", "heading-text.js", "i18n.js"]) {
    await page.route(new URL(file, origin).href, (route) =>
      route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      }),
    );
  }
  await page.goto(origin);
  await page.evaluate(async (moduleUrl) => {
    await import(moduleUrl);
    const first = Promise.withResolvers();
    window.finishFirst = () => first.reject(new Error("Denied"));
    navigator.clipboard.writeText = (text) =>
      text === "one" ? first.promise : Promise.resolve();
  }, new URL("i18n.js", origin).href);
  const first = page.locator('[data-copy="first"]');
  const second = page.locator('[data-copy="second"]');
  await first.press("Enter");
  await second.press("Enter");
  await page.evaluate(() => window.finishFirst());
  assert.equal(
    await page.getByRole("status").textContent(),
    "Code copied to clipboard.",
  );
  assert.equal(await page.evaluate(() => getSelection().toString()), "");
  assert.equal(await first.textContent(), "First");
  assert.equal(await second.textContent(), "Copied");

  await page.evaluate(() => {
    const first = Promise.withResolvers();
    window.finishFirst = first.resolve;
    navigator.clipboard.writeText = (text) =>
      text === "one" ? first.promise : Promise.reject(new Error("Denied"));
  });
  await first.press("Enter");
  await second.press("Enter");
  await page.evaluate(() => window.finishFirst());
  assert.equal(
    await page.getByRole("status").textContent(),
    "Code selected. Use your keyboard to copy it.",
  );
  assert.equal(await page.evaluate(() => getSelection().toString()), "two");
  assert.equal(await first.textContent(), "First");
  assert.equal(await second.textContent(), "Selected");

  const section = page.locator(".section-copy");
  for (const [control, shortcut, focused] of [
    [first, "Tab", second],
    [section, "Tab", first],
    [first, "ControlOrMeta+a", first],
    [section, "ControlOrMeta+a", section],
  ]) {
    await page.evaluate(() => {
      getSelection().removeAllRanges();
      const pending = Promise.withResolvers();
      window.finishFirst = () => pending.reject(new Error("Denied"));
      navigator.clipboard.writeText = () => pending.promise;
    });
    await control.press("Enter");
    await page.keyboard.press(shortcut);
    const selected = await page.evaluate(() => getSelection().toString());
    if (shortcut !== "Tab") assert.match(selected, /one[\s\S]*two/);
    assert.ok(
      await focused.evaluate((node) => document.activeElement === node),
    );
    await page.evaluate(() => window.finishFirst());
    assert.ok(
      await focused.evaluate((node) => document.activeElement === node),
    );
    assert.equal(await page.locator(".section-selection").count(), 0);
    assert.equal(
      await page.evaluate(() => getSelection().toString()),
      selected,
    );
  }
  for (const [older, newer] of [
    [section, first],
    [first, section],
  ]) {
    await page.evaluate(() => {
      getSelection().removeAllRanges();
      const pending = Promise.withResolvers();
      window.finishFirst = () => pending.reject(new Error("Denied"));
      navigator.clipboard.writeText = () => {
        navigator.clipboard.writeText = () => Promise.resolve();
        return pending.promise;
      };
    });
    await older.press("Enter");
    await newer.press("Enter");
    await page.evaluate(() => window.finishFirst());
    assert.equal(await newer.textContent(), "Copied");
    assert.equal(await page.locator(".section-selection").count(), 0);
    assert.equal(await page.evaluate(() => getSelection().toString()), "");
  }
});

await test("GitHub stars appear while translations are pending and the label updates afterward", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = "https://rea.tools";
  const ready = Promise.withResolvers();
  t.after(ready.resolve);
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="de"><a class="nav-github" href="/">
        <span class="nav-github-count" hidden></span></a>
        <script type="application/json" id="website-messages">{"REA on GitHub ({count})":"REA auf GitHub ({count})"}</script>
        <script src="/main.js"></script>`,
    }),
  );
  for (const file of ["main.js", "i18n.js"]) {
    await page.route(origin + "/" + file, async (route) => {
      if (file === "i18n.js") await ready.promise;
      await route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      });
    });
  }
  await page.route("https://api.github.com/repos/morluto/rea", (route) =>
    route.fulfill({
      headers: { "Access-Control-Allow-Origin": origin },
      json: { stargazers_count: 42 },
    }),
  );
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  const count = page.locator(".nav-github-count");
  await count.waitFor({ timeout: 3000 });
  assert.equal(await count.textContent(), "42");
  assert.equal(
    await page.getByRole("link").getAttribute("aria-label"),
    "REA on GitHub (42)",
  );
  ready.resolve();
  const link = page.getByRole("link", { name: "REA auf GitHub (42)" });
  await link.waitFor({ timeout: 3000 });
  assert.equal(await link.getAttribute("title"), "REA auf GitHub (42)");
});

await test("a future GitHub star timestamp cannot suppress cache refresh", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "ar-EG" });
  const origin = "https://rea.tools";
  let requests = 0;
  let language = "en";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.href === "https://api.github.com/repos/morluto/rea") {
      requests++;
      return route.fulfill({
        headers: { "Access-Control-Allow-Origin": origin },
        json: { stargazers_count: 42 },
      });
    }
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="${language}"><a class="nav-github" href="/">
          <span class="nav-github-count" hidden></span></a>
          <script src="/main.js"></script></html>`,
      });
    if (url.pathname === "/main.js")
      return route.fulfill({
        path: fileURLToPath(new URL("public/assets/main.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.addInitScript(() => {
    delete AbortSignal.timeout;
    if (!localStorage.getItem("rea-github-stars"))
      localStorage.setItem(
        "rea-github-stars",
        JSON.stringify({ stars: 10, time: Date.now() + 86_400_000 }),
      );
  });
  await page.goto(origin);
  const link = page.getByRole("link", { name: "REA on GitHub (42)" });
  await link.waitFor({ timeout: 3000 });
  await page.reload();
  await link.waitFor({ timeout: 3000 });
  assert.equal(requests, 1);

  await t.test(
    "cached stars use the browser locale when the page language is empty",
    async () => {
      language = "";
      await page.reload();
      await page
        .getByRole("link", { name: "REA on GitHub (٤٢)" })
        .waitFor({ timeout: 3000 });
      assert.equal(await page.locator(".nav-github-count").textContent(), "٤٢");
      assert.equal(requests, 1);
    },
  );
  await t.test(
    "the shared header shows cached stars before main.js runs",
    async () => {
      const header = await readFile(
        new URL("./templates/header.html.tmpl", import.meta.url),
        "utf8",
      );
      await page.route(origin + "/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><html lang=""><body>${header}</body></html>`,
        }),
      );
      await page.reload();
      const count = page.locator(".nav-github-count");
      assert.ok(await count.isVisible());
      assert.equal(await count.textContent(), "٤٢");
      assert.equal(requests, 1);
    },
  );
});

await test("GitHub star refresh bounds the request and body without AbortSignal.timeout", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  for (const scenario of [
    "stalled fetch",
    "stalled body",
    "success",
    "failure",
  ]) {
    await t.test(scenario, async (t) => {
      const page = await browser.newPage();
      t.after(() => page.close());
      const now = Date.now();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(now + 60_000);
      await page.route("https://rea.tools/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: '<a class="nav-github"><span class="nav-github-count" hidden></span></a>',
        }),
      );
      await page.route("https://rea.tools/i18n.js", (route) => route.abort());
      await page.goto("https://rea.tools/");
      await page.evaluate((scenario) => {
        delete AbortSignal.timeout;
        window.aborts = 0;
        window.fetch = async (_, { signal }) => {
          const pending = Promise.withResolvers();
          signal.addEventListener("abort", () => {
            window.aborts++;
            pending.reject(signal.reason);
          });
          if (scenario === "stalled fetch") {
            window.phase = "fetch";
            return pending.promise;
          }
          if (scenario === "failure") {
            window.phase = "failed";
            throw new Error("Network error");
          }
          return {
            ok: true,
            json() {
              window.phase = "body";
              return scenario === "stalled body"
                ? pending.promise
                : { stargazers_count: 42 };
            },
          };
        };
      }, scenario);
      await page.addScriptTag({
        path: fileURLToPath(new URL("public/assets/main.js", import.meta.url)),
      });
      await page.waitForFunction(() => window.phase, undefined, {
        timeout: 3000,
      });
      if (scenario === "success")
        assert.equal(
          await page.locator(".nav-github-count").textContent(),
          "42",
        );
      await page.clock.fastForward(4999);
      assert.equal(await page.evaluate(() => window.aborts), 0);
      await page.clock.fastForward(1);
      assert.equal(
        await page.evaluate(() => window.aborts),
        scenario.startsWith("stalled") ? 1 : 0,
      );
    });
  }
});

await test("copy buttons are omitted from printed pages", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const origin = "https://rea.tools";
  const body =
    '<!doctype html><html lang="en" data-theme="dark"><head>' +
    '<link rel="stylesheet" href="/assets/styles.css"></head><body>' +
    '<main class="home-page"><div class="agent-terminal">' +
    '<div class="terminal-header"><button class="copy-button" type="button">Copy</button></div>' +
    '<p class="terminal-prompt"><span>Install REA</span></p></div>' +
    '<div class="code-block code-inline"><code>npx rea</code>' +
    '<button class="copy-button" type="button">Copy</button></div></main></body></html>';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/styles.css")
      return route.fulfill({
        contentType: "text/css",
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
    return route.abort();
  });
  await page.emulateMedia({ media: "print" });
  await page.goto(origin + "/");
  const displays = await page
    .locator(".copy-button")
    .evaluateAll((buttons) =>
      buttons.map((button) => getComputedStyle(button).display),
    );
  assert.deepEqual(displays, ["none", "none"]);
  assert.notEqual(
    await page
      .locator(".code-inline code")
      .evaluate((element) => getComputedStyle(element).display),
    "none",
    "the command remains printable",
  );
  await page.emulateMedia({ media: "screen" });
  assert.equal(await page.locator(".copy-button").first().isVisible(), true);
});

await test("canceled copy actions preserve the clipboard and the page address", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://rea.tools/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        <section class="article-section" id="guide"><h2>Guide</h2></section>
        <script type="application/json" id="section-markdown">{"guide":"# Guide"}</script>
        <button data-copy="code">Copy</button><code id="code">example</code>
        <script src="main.js"></script><script type="module" src="page.js"></script>`,
    }),
  );
  for (const file of ["main.js", "page.js", "heading-text.js", "i18n.js"]) {
    await page.route("https://rea.tools/" + file, (route) =>
      route.fulfill({
        path: fileURLToPath(new URL("public/assets/" + file, import.meta.url)),
      }),
    );
  }
  await page.goto("https://rea.tools/");
  const writes = await page.evaluate(() => {
    const copied = [];
    navigator.clipboard.writeText = async (text) => {
      copied.push(text);
    };
    for (const selector of ["[data-copy]", ".section-copy", ".anchor-btn"]) {
      const button = document.querySelector(selector);
      button.addEventListener("click", (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
      button.click();
    }
    return copied;
  });
  assert.deepEqual(writes, []);
  assert.equal(page.url(), "https://rea.tools/");
});

await test("print includes collapsed FAQ answers and nested setup commands", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", (route) => route.abort());
  for (const [guide, selector] of [
    ["faq", "#faq-setup"],
    ["get-started", "#node-windows"],
  ]) {
    await t.test(guide, async () => {
      await page.setContent(
        await readFile(
          new URL(`public/${guide}/index.html`, import.meta.url),
          "utf8",
        ),
      );
      await page.addStyleTag({
        path: fileURLToPath(
          new URL("public/assets/styles.css", import.meta.url),
        ),
      });
      const visible = () =>
        page.locator(selector).evaluate((node) => node.checkVisibility());
      assert.equal(await visible(), false);
      await page.emulateMedia({ media: "print" });
      assert.equal(await visible(), true);
      await page.emulateMedia({ media: "screen" });
      assert.equal(await visible(), false);
    });
  }
});

await test("printed setup commands wrap instead of clipping the download URL", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 720, height: 960 } });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(
    await readFile(
      new URL("public/get-started/index.html", import.meta.url),
      "utf8",
    ),
  );
  await page.addStyleTag({
    path: fileURLToPath(new URL("public/assets/styles.css", import.meta.url)),
  });
  await page.locator("#install-curl").evaluate((code) => {
    for (let node = code.parentElement; node; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement) node.open = true;
    }
  });
  const command = page.locator("pre:has(#install-curl)");
  const overflows = () =>
    command.evaluate((node) => node.scrollWidth > node.clientWidth);
  assert.ok(await overflows());
  await page.emulateMedia({ media: "print" });
  assert.ok(await command.isVisible());
  assert.equal(await overflows(), false);
});

await test("wide showcase figures fit the printable column and still scroll on screen", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 640, height: 960 } });
  const origin = "https://rea.tools";
  const showcases = [
    ["dx-ball", "dx-ball-sound-pan-investigation.svg"],
    ["th04", "th04-bullet-ring.svg"],
    ["ctf", "ctf-mask-equation.svg"],
  ];
  const files = new Map([["/assets/styles.css", "assets/styles.css"]]);
  for (const [showcase, image] of showcases) {
    const pagePath = `showcase/${showcase}/`;
    const imagePath = `assets/figures/${image}`;
    files.set(`/${pagePath}`, `${pagePath}index.html`);
    files.set(`/${imagePath}`, imagePath);
  }
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    return file
      ? route.fulfill({
          path: fileURLToPath(new URL(`public/${file}`, import.meta.url)),
        })
      : route.abort();
  });
  for (const [showcase] of showcases) {
    await t.test(showcase, async () => {
      await page.emulateMedia({ media: "screen" });
      await page.goto(`${origin}/showcase/${showcase}/`);
      const figure = page.locator(".figure-viewport");
      const image = figure.locator("img");
      await image.scrollIntoViewIfNeeded();
      await image.evaluate((node) => node.decode());
      const overflows = () =>
        figure.evaluate((node) => node.scrollWidth > node.clientWidth);
      assert.ok(await overflows(), "the wide figure scrolls on screen");

      await page.emulateMedia({ media: "print" });
      assert.ok(await image.isVisible());
      assert.equal(
        await overflows(),
        false,
        "the whole figure fits when printed",
      );
    });
  }
});

await test("code blocks wider than their column take keyboard focus", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 640, height: 900 } });
  const origin = "https://rea.tools";
  const files = new Map([
    ["/get-started/", "get-started/index.html"],
    ["/assets/main.js", "assets/main.js"],
    ["/assets/i18n.js", "assets/i18n.js"],
    ["/assets/heading-text.js", "assets/heading-text.js"],
    ["/assets/styles.css", "assets/styles.css"],
    ["/assets/theme.js", "assets/theme.js"],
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
  await page.goto(origin + "/get-started/");
  const indexes = await page
    .locator("pre")
    .evaluateAll((blocks) =>
      blocks
        .filter((block) => block.scrollWidth > block.clientWidth)
        .map((block) => block.tabIndex),
    );
  assert.ok(
    indexes.length > 0,
    "the page has a code block wider than its column",
  );
  assert.deepEqual(
    indexes.filter((index) => index < 0),
    [],
  );
});
