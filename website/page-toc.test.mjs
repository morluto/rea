import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const origin = "https://rea.tools";
const body = `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${["first", "second", "third"].map((id) => `<section class="article-section" id="${id}"><h2>${id}</h2>${"<p>Body text.</p>".repeat(40)}</section>`).join("")}</article></main></body></html>`;

await test("copying a section link updates the current contents entry", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  t.after(() => page.close());
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  await page.evaluate(() => {
    const heading = document.querySelector("#second h2");
    window.scrollTo(
      0,
      heading.getBoundingClientRect().top + window.scrollY - 320,
    );
  });
  await page.waitForFunction(() => {
    const current = document.querySelector(".toc a[aria-current]");
    const top = document
      .querySelector("#second h2")
      .getBoundingClientRect().top;
    return (
      Math.abs(top - 320) < 2 && current?.getAttribute("href") === "#first"
    );
  });
  await page
    .locator("#second .anchor-btn")
    .evaluate((button) => button.click());
  assert.equal(await page.evaluate(() => window.location.hash), "#second");
  await page.waitForFunction(
    () =>
      document.querySelector(".toc a[aria-current]")?.getAttribute("href") ===
      "#second",
    null,
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    const heading = document.querySelector("#second h2");
    window.scrollTo(
      0,
      heading.getBoundingClientRect().top + window.scrollY - 520,
    );
  });
  await page.waitForFunction(
    () => {
      const heading = document.querySelector("#second h2");
      const top = heading.getBoundingClientRect().top;
      const current = document.querySelector(".toc a[aria-current]");
      return (
        Math.abs(top - 520) < 2 && current?.getAttribute("href") === "#first"
      );
    },
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.evaluate(() => window.location.hash), "#second");
});

await test("a late clipboard result does not replace the latest section link status", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".anchor-btn").first().waitFor();
  const writes = await page.evaluate(() => {
    history.replaceState({ reader: "saved" }, "", "?preview=1");
    const base = document.createElement("base");
    base.href = "/assets/";
    document.head.append(base);
    window.pendingWrites = [];
    navigator.clipboard.writeText = (text) =>
      new Promise((resolve, reject) => {
        window.pendingWrites.push({ text, resolve, reject });
      });
    document.querySelector("#first .anchor-btn").click();
    document.querySelector("#second .anchor-btn").click();
    return window.pendingWrites.map(({ text }) => text);
  });
  assert.deepEqual(await page.evaluate(() => history.state), {
    reader: "saved",
  });
  assert.deepEqual(writes, [
    "https://rea.tools/?preview=1#first",
    "https://rea.tools/?preview=1#second",
  ]);

  await page.evaluate(() => window.pendingWrites[1].resolve());
  await page.waitForFunction(
    () => document.querySelector(".toast").textContent === "Link copied",
  );
  await page.evaluate(() =>
    window.pendingWrites[0].reject(new Error("late clipboard denial")),
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );

  const toast = page.locator(".toast");
  assert.equal(await toast.textContent(), "Link copied");
  assert.equal(page.url(), origin + "/?preview=1#second");

  await page.evaluate(() => {
    document.querySelector("#first .anchor-btn").click();
    document.querySelector("#second .anchor-btn").click();
    window.pendingWrites[3].reject(new Error("latest clipboard denial"));
  });
  await page.waitForFunction(
    () =>
      document.querySelector(".toast").textContent ===
      "Link added to address bar",
  );
  await page.evaluate(() => window.pendingWrites[2].resolve());
  assert.equal(await toast.textContent(), "Link added to address bar");
  assert.equal(page.url(), origin + "/?preview=1#second");
});

await test("contents and copy labels use visible heading text and image alternatives", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const body = `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">
<section class="article-section" id="first"><h2>First<script type="application/json">{"id":1}</script><noscript>Fallback</noscript><svg aria-label=""><style>.mark{fill:red}</style></svg></h2><p>One.</p></section>
<section class="article-section" id="keys"><h2>Press <img src="key.png" alt="Enter"><img hidden src="old.png" alt="Old"></h2><p>Two.</p></section>
<section class="article-section" id="quick"><h2><img src="title.png" alt="Quick start"></h2><p>Three.</p></section>
<section class="article-section" id="keys:~:text=Last"><h2>Last<br>part</h2><p>Four.</p></section>
</article></main></body></html>`;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname === "/assets/page.js")
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  assert.deepEqual(await page.locator(".toc a").allTextContents(), [
    "First",
    "Press Enter",
    "Quick start",
    "Last part",
  ]);
  assert.deepEqual(
    await page
      .locator(".anchor-btn")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute("aria-label")),
      ),
    [
      "Copy link to section: First",
      "Copy link to section: Press Enter",
      "Copy link to section: Quick start",
      "Copy link to section: Last part",
    ],
  );

  await t.test(
    "a short page starts at the first entry and follows explicit fragments",
    async () => {
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollHeight <= innerHeight,
        ),
      );
      const current = page.locator(".toc a[aria-current]");
      assert.equal(await current.getAttribute("href"), "#first");
      await page.locator('.toc a[href="#quick"]').click();
      await page
        .locator('.toc a[href="#quick"][aria-current]')
        .waitFor({ timeout: 3000 });
      assert.equal(await page.evaluate(() => scrollY), 0);
      await page.evaluate(() => {
        location.hash = "#%6Beys";
      });
      assert.equal(await page.locator(":target").getAttribute("id"), "keys");
      await page
        .locator('.toc a[href="#keys"][aria-current]')
        .waitFor({ timeout: 2000 });
      assert.equal(await page.evaluate(() => scrollY), 0);
    },
  );
  await t.test(
    "section IDs can contain the fragment directive delimiter",
    async () => {
      const last = page.locator(".toc a").last();
      await last.click();
      assert.equal(
        await page
          .locator("section:target")
          .getAttribute("id", { timeout: 2000 }),
        "keys:~:text=Last",
      );
      const href = await last.evaluate((el) => el.href);
      await page.evaluate(() => {
        location.hash = "first";
      });
      await page.locator(".anchor-btn").last().click();
      assert.equal(page.url(), href);
    },
  );
});

await test("copy controls keep heading accessible names unchanged", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const namedBody = body
    .replace("<h2>first</h2>", '<h2 aria-label="Opening title">first</h2>')
    .replace(
      "<h2>second</h2>",
      '<h2>second<span aria-hidden="true"> decoration</span></h2>',
    );
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({ contentType: "text/html", body: namedBody });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  for (const name of ["Opening title", "second", "third"]) {
    await page
      .getByRole("heading", { name, exact: true })
      .waitFor({ timeout: 5000 });
  }
  assert.equal(
    await page
      .getByRole("button", { name: "Copy link to section: second" })
      .count(),
    1,
    "the copy control keeps its own accessible name",
  );
});

await test("contents omit headings without a visible label", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const sections = ["first", "second", "third"]
    .map(
      (id) =>
        `<section class="article-section" id="${id}"><h2>${id}</h2></section>`,
    )
    .concat(
      '<section class="article-section" id="data"><h2><script type="application/json">{}</script></h2></section>',
      '<section class="article-section" id="decorative"><h2><span aria-hidden="true">Ornament</span></h2></section>',
    )
    .join("");
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`,
      });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  assert.deepEqual(await page.locator(".toc a").allTextContents(), [
    "first",
    "second",
    "third",
  ]);
  assert.equal(await page.locator("#data .anchor-btn").count(), 0);
  assert.equal(await page.locator("#decorative .anchor-btn").count(), 0);
  assert.equal(
    await page.locator("#decorative h2").getAttribute("aria-label"),
    null,
  );
});

await test("contents omit headings in hidden sections", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const sections =
    ["first", "second", "third"]
      .map(
        (id) =>
          `<section class="article-section" id="${id}"><h2>${id}</h2></section>`,
      )
      .join("") +
    '<section class="article-section" id="hidden-section" hidden><h2>Hidden section</h2></section>' +
    '<section class="article-section" id="hidden-ancestor"><div hidden><h2>Hidden ancestor</h2></div></section>' +
    '<section class="article-section" id="aria-hidden" aria-hidden="true"><h2>Decorative</h2></section>';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`,
      });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  assert.deepEqual(await page.locator(".toc a").allTextContents(), [
    "first",
    "second",
    "third",
  ]);
  for (const id of ["hidden-section", "hidden-ancestor", "aria-hidden"]) {
    assert.equal(
      await page.locator(`#${id} .anchor-btn`).count(),
      0,
      `${id} has no copy control`,
    );
    assert.equal(
      await page.locator(`#${id} h2`).getAttribute("aria-label"),
      null,
      `${id} keeps its heading unlabeled`,
    );
  }
});

await test("reading progress adjusts when a disclosure adds content below the reader", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1000, height: 600 },
  });
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><style>body { margin: 0 }</style>
        <div style="height: 800px"></div>
        <details><summary>More</summary><div style="height: 1000px"></div></details>
        <div style="height: 400px"></div>`,
    }),
  );
  await page.route(origin + "/i18n.js", (route) => route.abort());
  await page.goto(origin + "/");
  await page.addScriptTag({
    path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
  });
  await page.evaluate(() => window.scrollTo(0, 500));
  const progress = page.locator(".scroll-progress");
  await page.waitForFunction(
    () =>
      document.querySelector(".scroll-progress").style.transform !==
      "scaleX(0)",
  );
  const before = await progress.evaluate(
    (bar) => new DOMMatrix(bar.style.transform).a,
  );
  await page.locator("summary").click();
  assert.equal(await page.evaluate(() => scrollY), 500);
  await page.waitForFunction(
    (previous) =>
      new DOMMatrix(document.querySelector(".scroll-progress").style.transform)
        .a < previous,
    before,
    { timeout: 2000 },
  );
});

await test("contents use each section's own visible heading", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const sections =
    ["first", "second", "third"]
      .map(
        (id) =>
          `<section class="article-section" id="${id}"><h2>${id}</h2></section>`,
      )
      .join("") +
    '<section class="article-section" id="wrapper"><section class="article-section" id="nested"><h2>Nested heading</h2></section></section>' +
    '<section class="article-section" id="variants"><h2 hidden>Small-screen label</h2><div inert><h2>Inactive heading</h2></div><h2>Visible <span inert>inactive </span>heading</h2></section>';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`,
      });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  assert.deepEqual(await page.locator(".toc a").allTextContents(), [
    "first",
    "second",
    "third",
    "Nested heading",
    "Visible heading",
  ]);
  const button = page.getByRole("button", {
    name: "Copy link to section: Visible heading",
  });
  await button.focus({ timeout: 2000 });
  assert.ok(await button.evaluate((node) => node === document.activeElement));
  assert.equal(await page.locator("#variants [inert] .anchor-btn").count(), 0);
  assert.equal(await page.locator("#nested .anchor-btn").count(), 1);
  assert.equal(await page.locator('.toc a[href="#wrapper"]').count(), 0);
  assert.equal(await page.locator('.toc a[href="#nested"]').count(), 1);
  assert.equal(
    await page.locator("#variants h2[hidden] .anchor-btn").count(),
    0,
  );
  assert.equal(
    await page.locator("#variants h2[hidden]").getAttribute("aria-label"),
    null,
  );
  assert.equal(
    await page.locator("#variants > h2:not([hidden]) .anchor-btn").count(),
    1,
  );
  assert.equal(
    await page
      .locator("#variants > h2:not([hidden])")
      .getAttribute("aria-label"),
    "Visible heading",
  );
});

await test("contents skip closed disclosure headings and keep summary headings", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  const sections =
    ["first", "second", "third"]
      .map(
        (id) =>
          `<section class="article-section" id="${id}"><h2>${id}</h2></section>`,
      )
      .join("") +
    '<section class="article-section" id="folded"><details><summary>More</summary><h2>Folded heading</h2></details><h2>Visible heading</h2></section>' +
    '<section class="article-section" id="summary"><details><summary><h2>Summary heading</h2></summary><p>Body text.</p></details><h2>After details</h2></section>';
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/" && url.origin === origin)
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en"><head><script src="/assets/page.js" defer></script></head><body><main id="main"><article class="article">${sections}</article></main></body></html>`,
      });
    if (url.pathname === "/assets/page.js" && url.origin === origin)
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
      });
    return route.abort();
  });
  await page.goto(`${origin}/`);
  await page.locator(".toc a").first().waitFor();
  assert.deepEqual(await page.locator(".toc a").allTextContents(), [
    "first",
    "second",
    "third",
    "Visible heading",
    "Summary heading",
  ]);
  assert.equal(await page.locator("#folded details h2 .anchor-btn").count(), 0);
  assert.equal(await page.locator("#folded > h2 .anchor-btn").count(), 1);
  assert.equal(
    await page.locator("#summary summary h2 .anchor-btn").count(),
    1,
  );
  assert.equal(await page.locator("#summary > h2 .anchor-btn").count(), 0);
});

await test("contents track sections displaced by a disclosure without scrolling", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route(origin + "/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html style="overflow-anchor:none"><body>
        <main id="main"><article class="article">
          <section class="article-section" id="first"><h2>First</h2>
            <div style="height:300px"></div>
            <details><summary>More</summary><div style="height:500px"></div></details>
          </section>
          <section class="article-section" id="second" style="height:300px"><h2>Second</h2></section>
          <section class="article-section" id="third" style="height:1500px"><h2>Third</h2></section>
        </article></main>`,
    }),
  );
  await page.route(origin + "/i18n.js", (route) => route.abort());
  await page.goto(origin + "/");
  await page.addScriptTag({
    path: fileURLToPath(new URL("public/assets/page.js", import.meta.url)),
  });
  await page.evaluate(() => window.scrollTo(0, 300));
  const expectCurrent = async (id) => {
    await page
      .locator(`.toc a[href="#${id}"][aria-current]`)
      .waitFor({ timeout: 2000 });
    assert.equal(await page.evaluate(() => scrollY), 300);
  };
  await expectCurrent("second");
  await page.locator("summary").click();
  await expectCurrent("first");
  await page.locator("summary").click();
  await expectCurrent("second");
});
