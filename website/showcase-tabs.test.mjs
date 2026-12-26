import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import reference from "./public/showcase/aegis/test-vectors.json" with { type: "json" };

const origin = "https://rea.tools";

async function openShowcase(
  browser,
  route = "/",
  { translations = true, translationsReady, locale } = {},
) {
  const page = await browser.newPage({
    reducedMotion: "reduce",
    locale,
    viewport: { width: 1440, height: 900 },
  });
  const files = new Map([
    [route, route.slice(1) + "index.html"],
    ["/assets/home.js", "assets/home.js"],
    ["/assets/i18n.js", "assets/i18n.js"],
    ["/assets/styles.css", "assets/styles.css"],
  ]);
  if (!translations) files.delete("/assets/i18n.js");
  await page.route("**/*", async (request) => {
    const url = new URL(request.request().url());
    const file = url.origin === origin && files.get(url.pathname);
    if (file === "assets/i18n.js") await translationsReady;
    return file
      ? request.fulfill({
          path: fileURLToPath(new URL("_site/" + file, import.meta.url)),
        })
      : request.abort();
  });
  await page.goto(origin + route);
  return page;
}

async function setMotion(page, reducedMotion) {
  await page.evaluate(() => {
    const root = document.documentElement;
    delete root.dataset.testReducedMotion;
    matchMedia("(prefers-reduced-motion: reduce)").addEventListener(
      "change",
      ({ matches }) => {
        root.dataset.testReducedMotion = String(matches);
      },
      { once: true },
    );
  });
  await page.emulateMedia({ reducedMotion });
  await page.waitForFunction(
    (expected) =>
      document.documentElement.dataset.testReducedMotion === expected,
    String(reducedMotion === "reduce"),
  );
}

const progressAnimations = (page) =>
  page
    .locator(".showcase-progress")
    .evaluate((element) =>
      element.getAnimations().map((animation) => animation.playState),
    );

await test("canceled comparison clicks preserve the selected step, code and note", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser, "/showcase/aegis/");
  await page.addScriptTag({
    path: fileURLToPath(new URL("public/assets/main.js", import.meta.url)),
  });
  const comparison = page.locator("[data-step-comparison]");
  const second = comparison.locator('[data-select-step="2"]');
  await second.evaluate((button) =>
    button.addEventListener("click", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    }),
  );
  const selected = () =>
    comparison.evaluate((root) => [
      root.querySelector('[aria-pressed="true"]').dataset.selectStep,
      ...Array.from(
        root.querySelectorAll(".is-active[data-step]"),
        (node) => node.dataset.step,
      ),
      root.querySelector("[data-step-note]:not([hidden])").dataset.stepNote,
    ]);
  await second.click();
  assert.deepEqual(await selected(), ["1", "1", "1", "1"]);
  await second.press("Enter");
  assert.deepEqual(await selected(), ["2", "2", "2", "2"]);
});

await test("the language offer leaves the last link of each open menu reachable in landscape", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser, "/", { locale: "de-DE" });
  await page.setViewportSize({ width: 568, height: 320 });
  const offer = page.locator(".language-suggestion");
  await offer.waitFor({ timeout: 3000 });
  for (const selector of [".language-picker", ".home-page-nav"]) {
    const details = page.locator(selector);
    if (selector === ".home-page-nav") {
      await page.setViewportSize({ width: 568, height: 280 });
      await page
        .locator("#calculator")
        .evaluate((section) => section.scrollIntoView());
    }
    const summary = details.locator("summary");
    await summary.click();
    const menu = details.locator("nav");
    await menu.evaluate((nav) => {
      nav.scrollTop = nav.scrollHeight;
    });
    assert.ok(
      await menu
        .locator("a")
        .last()
        .evaluate((link) => {
          const { x, y, width, height } = link.getBoundingClientRect();
          return link.contains(
            document.elementFromPoint(x + width / 2, y + height / 2),
          );
        }),
    );
    await summary.press("Escape");
    assert.ok(await offer.isVisible());
  }
});

const waitForRotation = (page, state) =>
  page.waitForFunction(
    (expected) =>
      document.querySelector(".showcase-progress").getAnimations()[0]
        ?.playState === expected,
    state,
  );

await test("showcase arrow keys move visually left and right in each edition", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  for (const [route, right, left] of [
    ["/", "aegis", "hero"],
    ["/ar/", "hero", "aegis"],
    ["/fa/", "hero", "aegis"],
  ]) {
    await t.test(route, async (t) => {
      const page = await openShowcase(browser, route);
      t.after(() => page.close());
      const caption = await page
        .locator('.home-reading-links a[href$="showcase/"] + p')
        .innerText();
      assert.equal(
        await page.getByRole("tablist", { name: caption, exact: true }).count(),
        1,
      );
      const tab = (id) => page.locator("#showcase-tab-" + id);
      const start = tab("dino");
      await start.click();
      for (const [key, modifier] of [
        ["ArrowLeft", "altKey"],
        ["ArrowRight", "metaKey"],
        ["Home", "ctrlKey"],
        ["End", "shiftKey"],
      ]) {
        const allowed = await start.evaluate(
          (tab, { key, modifier }) =>
            tab.dispatchEvent(
              new KeyboardEvent("keydown", {
                key,
                [modifier]: true,
                bubbles: true,
                cancelable: true,
              }),
            ),
          { key, modifier },
        );
        assert.ok(
          allowed,
          `${modifier}+${key} remains available to the browser`,
        );
        assert.equal(await start.getAttribute("aria-selected"), "true");
      }
      await start.evaluate(() => {
        const cancel = (event) => event.preventDefault();
        document.addEventListener("keydown", cancel, {
          capture: true,
          once: true,
        });
        document.addEventListener("click", cancel, {
          capture: true,
          once: true,
        });
      });
      await start.press("ArrowRight");
      assert.equal(await start.getAttribute("aria-selected"), "true");
      assert.ok(await start.evaluate((el) => el === document.activeElement));
      await tab(right).click();
      assert.equal(await start.getAttribute("aria-selected"), "true");
      const startBox = await start.boundingBox();
      for (const [key, neighbor, direction] of [
        ["ArrowRight", right, 1],
        ["ArrowLeft", left, -1],
      ]) {
        const expected = tab(neighbor);
        const expectedBox = await expected.boundingBox();
        assert.equal(startBox.y, expectedBox.y, "tabs share a row");
        assert.ok((expectedBox.x - startBox.x) * direction > 0);
        await start.press(key);
        assert.equal(await expected.getAttribute("aria-selected"), "true", key);
        assert.ok(
          await expected.evaluate((el) => el === document.activeElement),
        );
        assert.ok(
          await page.locator("#showcase-panel-" + neighbor).isVisible(),
        );
        await start.click();
      }
    });
  }
});

await test("showcase follows reduced motion changes after loading", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  t.after(() => page.close());
  assert.deepEqual(await progressAnimations(page), []);
  await page.locator(".showcase-progress").scrollIntoViewIfNeeded();
  await setMotion(page, "no-preference");
  await waitForRotation(page, "running");
  await t.test(
    "canceled tab interactions keep the same rotation running",
    async () => {
      const results = await page
        .locator(".showcase-progress")
        .evaluate((progress) => {
          const [animation] = progress.getAnimations();
          const tab = document.querySelector("#showcase-tab-dino");
          return [
            new MouseEvent("click", { bubbles: true, cancelable: true }),
            new KeyboardEvent("keydown", {
              key: "ArrowRight",
              bubbles: true,
              cancelable: true,
            }),
          ].map((event) => {
            event.preventDefault();
            tab.dispatchEvent(event);
            return (
              progress.getAnimations()[0] === animation &&
              animation.playState === "running"
            );
          });
        });
      assert.deepEqual(results, [true, true]);
    },
  );
  const initial = await page
    .locator('[role="tab"][aria-selected="true"]')
    .getAttribute("id");
  const next = await page.locator('[role="tab"]').nth(1).getAttribute("id");
  await page
    .locator(".showcase-progress")
    .evaluate((element) => element.getAnimations()[0].finish());
  await page.waitForFunction(
    (id) =>
      document.getElementById(id).getAttribute("aria-selected") === "true",
    next,
  );
  assert.notEqual(next, initial);
  await setMotion(page, "reduce");
  assert.deepEqual(await progressAnimations(page), []);

  await t.test("focus keeps rotation stopped", async (t) => {
    const focused = await openShowcase(browser);
    t.after(() => focused.close());
    const tab = focused.locator("#showcase-tab-hero");
    await tab.focus();
    await setMotion(focused, "no-preference");
    assert.deepEqual(await progressAnimations(focused), []);
    await tab.blur();
    await setMotion(focused, "reduce");
    await setMotion(focused, "no-preference");
    assert.deepEqual(await progressAnimations(focused), []);
  });

  await t.test("hover pauses rotation until the pointer leaves", async (t) => {
    const hovered = await openShowcase(browser);
    t.after(() => hovered.close());
    await hovered.locator('[role="tablist"]').hover();
    await setMotion(hovered, "no-preference");
    await waitForRotation(hovered, "paused");
    await hovered.mouse.move(0, 0);
    await waitForRotation(hovered, "running");
  });
});

await test("showcase rotation pauses while the page is hidden", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  t.after(() => page.close());
  await page.locator(".showcase-progress").scrollIntoViewIfNeeded();
  await setMotion(page, "no-preference");
  await waitForRotation(page, "running");
  await page.evaluate(() => {
    window.setHidden = (hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
  const progress = page.locator(".showcase-progress");
  const observed = await progress.evaluate(async (element) => {
    const animation = element.getAnimations()[0];
    await animation.ready;
    animation.currentTime = 2000;
    window.setHidden(true);
    await animation.ready;
    const pausedAt = animation.currentTime;
    const stateWhenHidden = animation.playState;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    const afterFrames = animation.currentTime;

    window.setHidden(false);
    const resumed = element.getAnimations()[0];
    return {
      stateWhenHidden,
      pausedAt,
      afterFrames,
      sameAnimation: resumed === animation,
      resumedAt: resumed.currentTime,
      stateWhenShown: resumed.playState,
    };
  });
  assert.equal(observed.stateWhenHidden, "paused");
  assert.ok(observed.pausedAt >= 2000);
  assert.equal(observed.afterFrames, observed.pausedAt);
  assert.equal(observed.sameAnimation, true);
  assert.ok(observed.resumedAt >= observed.pausedAt);
  assert.equal(observed.stateWhenShown, "running");
});

await test("showcase keeps the same rotation paused outside the viewport", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  t.after(() => page.close());
  const showcase = page.locator("[data-showcase-tabs]");
  const progress = page.locator(".showcase-progress");
  const scrollAway = async () => {
    await page.evaluate(() =>
      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: "instant",
      }),
    );
    const { y, height } = await showcase.boundingBox();
    assert.ok(y + height < 0);
  };

  await scrollAway();
  await setMotion(page, "no-preference");
  assert.deepEqual(
    await progressAnimations(page),
    [],
    "no timer starts offscreen",
  );

  await progress.scrollIntoViewIfNeeded();
  await waitForRotation(page, "running");
  await progress.evaluate(async (element) => {
    const [animation] = element.getAnimations();
    await animation.ready;
    animation.currentTime = 2000;
    window.originalShowcaseAnimation = animation;
  });
  const selected = await page
    .locator('[role="tab"][aria-selected="true"]')
    .getAttribute("id");

  await scrollAway();
  await waitForRotation(page, "paused");
  const paused = await progress.evaluate(async () => {
    const animation = window.originalShowcaseAnimation;
    await animation.ready;
    const time = animation.currentTime;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    return { time, afterFrames: animation.currentTime };
  });
  assert.ok(paused.time >= 2000);
  assert.equal(paused.afterFrames, paused.time);

  await progress.scrollIntoViewIfNeeded();
  await waitForRotation(page, "running");
  const resumed = await progress.evaluate((element) => {
    const [animation] = element.getAnimations();
    return {
      same: animation === window.originalShowcaseAnimation,
      time: animation.currentTime,
    };
  });
  assert.equal(resumed.same, true);
  assert.ok(resumed.time >= paused.time);
  assert.equal(
    await page.locator('[role="tab"][aria-selected="true"]').getAttribute("id"),
    selected,
  );
});

await test("hero video follows reduced motion changes after loading", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  t.after(() => page.close());
  const video = page.locator(".home-art video");
  assert.equal(
    await video.evaluate((el) => getComputedStyle(el).display),
    "none",
  );
  await page.evaluate(() => {
    window.heroCalls = [];
    const video = document.querySelector(".home-art video");
    let paused = true;
    Object.defineProperty(video, "paused", { get: () => paused });
    video.play = () => {
      paused = false;
      window.heroCalls.push("play");
      return Promise.resolve();
    };
    video.pause = () => {
      paused = true;
      window.heroCalls.push("pause");
    };
  });
  await setMotion(page, "no-preference");
  assert.equal(
    await video.evaluate((el) => getComputedStyle(el).display),
    "block",
  );
  assert.deepEqual(await page.evaluate(() => window.heroCalls), ["play"]);
  await setMotion(page, "reduce");
  assert.deepEqual(await page.evaluate(() => window.heroCalls), [
    "play",
    "pause",
  ]);
});

await test("showcase progress grows from the reading edge in right-to-left editions", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  for (const [route, direction] of [
    ["/", "ltr"],
    ["/ar/", "rtl"],
    ["/fa/", "rtl"],
  ]) {
    await t.test(route, async (t) => {
      const page = await openShowcase(browser, route);
      t.after(() => page.close());
      const progress = await page
        .locator(".showcase-progress")
        .evaluate((element) => {
          const [originX] =
            getComputedStyle(element).transformOrigin.split(" ");
          return {
            direction: document.documentElement.dir || "ltr",
            originX: parseFloat(originX),
            width: element.offsetWidth,
          };
        });
      assert.equal(progress.direction, direction);
      assert.ok(progress.width > 0);
      const expected = direction === "rtl" ? progress.width : 0;
      assert.ok(
        Math.abs(progress.originX - expected) < 1,
        `${route} origin ${progress.originX} should be ${expected}`,
      );
    });
  }
});

const thoughtTail = (page, pseudo) =>
  page
    .locator(".expert-thought")
    .first()
    .evaluate((element, pseudo) => {
      const style = getComputedStyle(element, pseudo);
      return { left: style.left, right: style.right };
    }, pseudo);

await test("long translated headlines keep the announcement inside the narrow home grid", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser, "/el/");
  await page.setViewportSize({ width: 320, height: 800 });
  const grid = await page.locator(".home-start-grid").boundingBox();
  for (const selector of [".home-announcement a", ".home-intro h1"]) {
    const box = await page.locator(selector).boundingBox();
    assert.ok(
      box.x >= grid.x,
      `${selector} starts at ${box.x}, before ${grid.x}`,
    );
    assert.ok(box.x + box.width <= grid.x + grid.width);
  }
});

await test("reasoning tails point toward the illustration in narrow home pages", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());

  for (const [route, side] of [
    ["/", "right"],
    ["/ar/", "left"],
  ]) {
    await t.test(route, async (t) => {
      const page = await openShowcase(browser, route);
      t.after(() => page.close());

      if (side === "left") {
        assert.equal((await thoughtTail(page, "::before")).right, "38px");
        assert.equal((await thoughtTail(page, "::after")).right, "47px");
      }

      await page.setViewportSize({ width: 390, height: 900 });
      const thought = await page
        .locator(".expert-thought")
        .first()
        .boundingBox();
      const illustration = await page
        .locator(".expert-illustration")
        .boundingBox();
      assert.ok(thought && illustration);
      assert.ok(
        side === "left"
          ? illustration.x + illustration.width <= thought.x
          : thought.x + thought.width <= illustration.x,
        "the illustration is on the side where the bubbles point",
      );
      assert.equal((await thoughtTail(page, "::before"))[side], "-18px");
      assert.equal((await thoughtTail(page, "::after"))[side], "-30px");
    });
  }
});

await test("the mobile header keeps the keyboard focus outline inside its scroll area", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.locator(".brand").focus();
  await page.keyboard.press("Tab");
  const link = page.locator(".navigation a:focus-visible");
  const [above, below, outline] = await link.evaluate((element) => {
    const clip = element.closest(".navigation").getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return [
      box.top - clip.top,
      clip.bottom - box.bottom,
      parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth),
    ];
  });
  assert.ok(above >= outline && below >= outline);
});

await test("reasoning captions align with the reading edge in narrow home pages", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());

  for (const [route, align] of [
    ["/", "left"],
    ["/ar/", "right"],
    ["/fa/", "right"],
  ]) {
    await t.test(route, async (t) => {
      const page = await openShowcase(browser, route);
      t.after(() => page.close());
      await page.setViewportSize({ width: 390, height: 900 });
      const gaps = await page
        .locator(".expert-caption:visible")
        .first()
        .evaluate((element) => {
          element.textContent = "Caption";
          const range = document.createRange();
          range.selectNodeContents(element);
          const text = range.getBoundingClientRect();
          const caption = element.getBoundingClientRect();
          return {
            left: text.left - caption.left,
            right: caption.right - text.right,
          };
        });
      assert.ok(Math.abs(gaps[align]) < 1);
      assert.ok(gaps[align === "left" ? "right" : "left"] > 10);
    });
  }
});

await test("showcase and percent controls work when translation loading fails", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser, "/", { translations: false });
  const dino = page.locator("#showcase-tab-dino");
  await dino.click();
  assert.equal(await dino.getAttribute("aria-selected"), "true");
  await page.locator('[data-percent-key="percent"]').click();
  assert.equal(
    await page.locator("[data-percent-display]").textContent(),
    "20",
  );
  assert.equal(
    await page.locator("[data-percent-status]").textContent(),
    "10% of 200 is 20. Press = to add it.",
  );
});

await test("late translations preserve the current percent calculation", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const { promise, resolve } = Promise.withResolvers();
  try {
    const page = await openShowcase(browser, "/ar/", {
      translationsReady: promise,
    });
    const percentStatus = page.locator("[data-percent-status]");
    const display = page.locator("[data-percent-display]");
    const fallback = "10% of 200 is 20. Press = to add it.";
    const translated = await page.evaluate((key) => {
      const messages = document.getElementById("website-messages");
      return JSON.parse(messages.textContent)[key];
    }, fallback);
    assert.ok(translated && translated !== fallback);
    await page.locator('[data-percent-key="percent"]').click();
    assert.equal(await display.textContent(), "20");
    assert.equal(await percentStatus.textContent(), fallback);
    resolve();
    await page.waitForFunction(
      (label) =>
        document.querySelector("[data-percent-status]").textContent === label,
      translated,
      { timeout: 5000 },
    );
    assert.equal(await display.textContent(), "20");
    assert.equal(
      await page.locator('[data-percent-key="equals"]').isEnabled(),
      true,
    );
  } finally {
    resolve();
  }
});

const aegisBody = (messages = {}) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><script type="application/json" id="website-messages">${JSON.stringify(messages)}</script><script type="module" src="/assets/aegis-demo.js"></script></head><body><figure data-aegis-demo><input type="range" min="0" max="120" value="59" disabled><button type="button" data-aegis-time="59" disabled>59 seconds</button><button type="button" data-aegis-time="60" disabled>60 seconds</button><output data-aegis-seconds>59</output><output data-aegis-block>1</output><code data-aegis-division>59 / 30</code><span data-aegis-window></span><output data-aegis-code>example-59</output><p data-aegis-status></p></figure><button data-aegis-check disabled></button><p data-aegis-check-result></p></body></html>`;

async function openAegis(
  browser,
  messages = {},
  translations = true,
  calculation,
) {
  const page = await browser.newPage();
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({
        body: aegisBody(messages),
        contentType: "text/html",
      });
    const name = url.pathname.split("/").pop();
    const assets = ["aegis-demo.js", "aegis-otp.js", "i18n.js"];
    if (name === "aegis-otp.js" && calculation !== undefined) {
      return route.fulfill({
        contentType: "text/javascript",
        body: calculation,
      });
    }
    if (url.pathname === "/showcase/aegis/test-vectors.json") {
      return route.fulfill({
        path: fileURLToPath(
          new URL("public/showcase/aegis/test-vectors.json", import.meta.url),
        ),
      });
    }
    if (!assets.includes(name) || (name === "i18n.js" && !translations))
      return route.abort();
    if (name === "i18n.js") await translations;
    return route.fulfill({
      path: fileURLToPath(new URL(`public/assets/${name}`, import.meta.url)),
    });
  });
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  return page;
}

await test("aegis demo keeps working without translations and applies them when they load", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(browser, {}, false);
  t.after(() => page.close());
  const clock = page.locator("input[type=range]");
  await page.waitForFunction(
    () => !document.querySelector("input[type=range]").disabled,
    null,
    { timeout: 3000 },
  );
  await clock.fill("60");
  await page.waitForFunction(
    () => document.querySelector("[data-aegis-code]").textContent === "359152",
    null,
    { timeout: 5000 },
  );
  assert.equal(
    await page.locator("[data-aegis-window]").textContent(),
    "60–89 seconds",
  );
  const { promise: labels, resolve: releaseLabels } = Promise.withResolvers();
  try {
    const localized = await openAegis(
      browser,
      {
        "{start}–{end} seconds": "{start}–{end} 秒",
        "{passed} / {total} checks passed (six reference cases, at six and eight digits).":
          "Reference checks: {passed}/{total}",
      },
      labels,
    );
    t.after(() => localized.close());
    const selectedTime = localized.locator("input[type=range]");
    const windowLabel = localized.locator("[data-aegis-window]");
    const result = localized.locator("[data-aegis-check-result]");
    await windowLabel
      .filter({ hasText: "30–59 seconds" })
      .waitFor({ timeout: 5000 });
    await selectedTime.fill("60");
    await windowLabel
      .filter({ hasText: "60–89 seconds" })
      .waitFor({ timeout: 5000 });
    await localized.locator("[data-aegis-check]").click();
    await result
      .filter({ hasText: "12 / 12 checks passed" })
      .waitFor({ timeout: 5000 });
    releaseLabels();
    await windowLabel
      .filter({ hasText: "60–89 秒" })
      .waitFor({ timeout: 5000 });
    await result
      .filter({ hasText: "Reference checks: 12/12" })
      .waitFor({ timeout: 1500 });
    assert.equal(await selectedTime.inputValue(), "60");
  } finally {
    releaseLabels();
  }
});

await test("RTL percent results keep the equation in reading order and restore localized prompts", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  for (const route of ["/ar/", "/fa/"]) {
    await t.test(route, async (t) => {
      const page = await openShowcase(browser, route);
      t.after(() => page.close());
      const key = (name) => page.locator(`[data-percent-key="${name}"]`);
      const status = page.locator("[data-percent-status]");
      const prompt = "Press % to see what happens to 10.";
      const messages = JSON.parse(
        await page.locator("#website-messages").textContent(),
      );
      const translated = messages[prompt];
      assert.ok(translated && translated !== prompt);
      for (const operation of ["add", "multiply"]) {
        await page.locator(`[data-percent-operation="${operation}"]`).click();
        await key("percent").click();
        await key("equals").click();
        const [first, last] = await status.evaluate((element) => {
          const text = document
            .createTreeWalker(element, NodeFilter.SHOW_TEXT)
            .nextNode();
          const range = document.createRange();
          const left = (offset) => {
            range.setStart(text, offset);
            range.setEnd(text, offset + 1);
            return range.getBoundingClientRect().left;
          };
          return [left(0), left(text.length - 1)];
        });
        assert.ok(
          first < last,
          `First digit at ${first}, final period at ${last}`,
        );
        await key("reset").click();
        assert.equal(await status.innerText(), translated);
        assert.ok(
          await status.evaluate((element) => {
            const walker = document.createTreeWalker(
              element,
              NodeFilter.SHOW_TEXT,
            );
            for (let text = walker.nextNode(); text; text = walker.nextNode()) {
              if (
                text.data.trim() &&
                getComputedStyle(text.parentElement).direction !== "rtl"
              )
                return false;
            }
            return true;
          }),
        );
      }
    });
  }
});

await test("canceled percentage controls leave the pending calculation intact", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  const demo = page.locator("[data-percent-demo]");
  const equals = demo.locator('[data-percent-key="equals"]');
  const multiply = demo.locator('[data-percent-operation="multiply"]');
  const display = demo.locator("[data-percent-display]");
  await demo.locator('[data-percent-key="percent"]').press("Enter");
  for (const button of [multiply, equals]) {
    await demo.evaluate((root) => {
      root.addEventListener("click", (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
    });
    await button.press("Enter");
    assert.equal(await multiply.getAttribute("aria-pressed"), "false");
    assert.equal(await display.textContent(), "20");
    assert.ok(await equals.isEnabled());
  }
  await equals.press("Enter");
  assert.equal(await display.textContent(), "220");
});

await test("finishing a keyboard calculation moves focus from disabled equals to reset", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  const key = (name) => page.locator(`[data-percent-key="${name}"]`);
  await key("percent").press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  assert.equal(
    await page.locator("[data-percent-display]").textContent(),
    "220",
  );
  assert.equal(await key("equals").isDisabled(), true);
  assert.equal(
    await key("reset").evaluate((button) => button === document.activeElement),
    true,
  );
  await page.keyboard.press("Enter");
  assert.equal(
    await page.locator("[data-percent-display]").textContent(),
    "10",
  );
  await key("percent").press("Enter");
  await key("equals").evaluate((button) => button.click());
  assert.equal(
    await page.locator("[data-percent-display]").textContent(),
    "220",
  );
  assert.equal(
    await key("percent").evaluate(
      (button) => button === document.activeElement,
    ),
    true,
  );
});

await test("a queued showcase rotation cannot override the user's selected tab", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  await page.locator(".showcase-progress").scrollIntoViewIfNeeded();
  await setMotion(page, "no-preference");
  await waitForRotation(page, "running");
  const selected = page.locator("#showcase-tab-dino");
  await selected.evaluate(async (tab) => {
    document.querySelector(".showcase-progress").getAnimations()[0].finish();
    tab.click();
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  assert.equal(await selected.getAttribute("aria-selected"), "true");
  assert.deepEqual(await progressAnimations(page), []);
});

await test("home controls work with legacy media query listeners", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  await page.addInitScript(() => {
    const match = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const media = match(query);
      return {
        get matches() {
          return media.matches;
        },
        addListener: media.addListener.bind(media),
      };
    };
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.reload();
  assert.deepEqual(errors, []);
  await page.locator(".showcase-progress").scrollIntoViewIfNeeded();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(
    () =>
      document.querySelector(".showcase-progress").getAnimations().length === 1,
    null,
    { timeout: 3000 },
  );
  await page.locator("#showcase-tab-hero").press("ArrowRight");
  assert.equal(
    await page.locator("#showcase-tab-dino").getAttribute("aria-selected"),
    "true",
  );
});

await test("showcase tabs stay manual without the Web Animations API", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  await page.addInitScript(() => {
    delete Element.prototype.animate;
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.reload();
  await setMotion(page, "reduce");
  await setMotion(page, "no-preference");
  assert.deepEqual(errors, []);
  await page.locator("#showcase-tab-hero").press("ArrowRight");
  assert.ok(await page.locator("#showcase-panel-dino").isVisible());
});

await test("Aegis rejects incomplete reference sets and allows a retry", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(browser);
  const check = page.locator("[data-aegis-check]");
  const result = page.locator("[data-aegis-check-result]");
  const { vectors } = reference;
  for (const cases of [
    Array(6).fill(vectors[0]),
    vectors.slice(1),
    [{ ...vectors[0], seconds: 58 }, ...vectors.slice(1)],
    [{ ...vectors[0], sha1: "bad" }, ...vectors.slice(1)],
  ]) {
    await page.route(
      "**/test-vectors.json",
      (route) => route.fulfill({ json: { ...reference, vectors: cases } }),
      { times: 1 },
    );
    await check.click();
    await page
      .locator("[data-aegis-check]:not([aria-disabled])")
      .waitFor({ timeout: 3000 });
    assert.equal(
      await result.textContent(),
      "Could not run the reference checks. Try again.",
    );
  }
  await check.click();
  await result
    .filter({ hasText: "12 / 12 checks passed" })
    .waitFor({ timeout: 5000 });
});

await test("Aegis reference checks keep keyboard focus and ignore repeated activation", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(browser);
  const check = page.locator("[data-aegis-check]");
  const result = page.locator("[data-aegis-check-result]");
  const pending = Promise.withResolvers();
  t.after(pending.resolve);
  let requests = 0;
  await page.route("**/test-vectors.json", async (route) => {
    requests++;
    await pending.promise;
    await route.fallback();
  });
  await page.locator("[data-aegis-check]:enabled").waitFor({ timeout: 3000 });
  await check.press("Enter");
  await result.filter({ hasText: "Checking…" }).waitFor({ timeout: 3000 });
  assert.ok(
    await check.evaluate((button) => document.activeElement === button),
  );
  assert.ok(await check.isDisabled());
  await page.keyboard.press("Enter");
  pending.resolve();
  await result
    .filter({ hasText: "12 / 12 checks passed" })
    .waitFor({ timeout: 5000 });
  assert.equal(requests, 1);
  assert.ok(await check.isEnabled());
  assert.ok(
    await check.evaluate((button) => document.activeElement === button),
  );
});

await test("Aegis recalculates a restored clock on history navigation", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(browser);
  await page.route(origin + "/other", (route) =>
    route.fulfill({ contentType: "text/html", body: "<p>Other page</p>" }),
  );
  const clock = page.getByRole("slider");
  await clock.press("End");
  const seconds = page.locator("[data-aegis-seconds]");
  await seconds.filter({ hasText: "120" }).waitFor({ timeout: 3000 });
  const code = await page.locator("[data-aegis-code]").textContent();
  await page.goto(origin + "/other");
  await page.goBack();
  await seconds.filter({ hasText: "120" }).waitFor({ timeout: 3000 });
  assert.equal(await page.locator("[data-aegis-code]").textContent(), code);
  assert.equal(
    await clock.getAttribute("aria-valuetext"),
    "120 seconds, time block 4",
  );
  assert.equal(await clock.inputValue(), "120");
});

await test("Aegis reconciles restoration before the first calculation finishes", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(
    browser,
    {},
    false,
    `
    export async function generateExampleCode(seconds) {
      if (seconds === 59) {
        document.documentElement.dataset.initialCalculation = "pending";
        await new Promise((resolve) => {
          window.addEventListener("release-initial-calculation", resolve, { once: true });
        });
      }
      return "fixture-" + seconds;
    }
  `,
  );
  await page.waitForFunction(
    () => document.documentElement.dataset.initialCalculation === "pending",
    undefined,
    { timeout: 3000 },
  );
  const clock = page.getByRole("slider");
  await clock.evaluate((element) => {
    element.value = "120";
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    window.dispatchEvent(new Event("release-initial-calculation"));
  });
  const seconds = page.locator("[data-aegis-seconds]");
  await seconds.filter({ hasText: "120" }).waitFor({ timeout: 3000 });
  assert.equal(await clock.inputValue(), "120");
  assert.equal(
    await clock.getAttribute("aria-valuetext"),
    "120 seconds, time block 4",
  );
  assert.equal(
    await page.locator("[data-aegis-code]").textContent(),
    "fixture-120",
  );
});

await test("direct links reveal showcase panels and stop rotation", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(origin + "/?direct#showcase-panel-dino");
  const selected = page.locator('[role="tab"][aria-selected="true"]');
  assert.equal(await selected.getAttribute("id"), "showcase-tab-dino");
  assert.equal(await page.locator("#showcase-panel-dino").isVisible(), true);
  assert.deepEqual(await progressAnimations(page), []);

  await page.goto(origin + "/?direct#showcase-panel-aegis");
  await page.locator("#showcase-panel-aegis").waitFor({ timeout: 3000 });
  assert.equal(await selected.getAttribute("id"), "showcase-tab-aegis");
  assert.equal(await page.locator("#showcase-panel-dino").isVisible(), false);
});

await test("arrow navigation starts at the linked showcase tab", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openShowcase(browser);
  await page.goto(origin + "/?direct#showcase-tab-aegis");
  const tab = page.locator("#showcase-tab-aegis");
  assert.equal(await tab.getAttribute("aria-selected"), "true");
  assert.ok(await page.locator("#showcase-panel-aegis").isVisible());
  await tab.press("ArrowRight");
  assert.ok(await page.locator("#showcase-panel-notion").isVisible());
});

await test("a restored Aegis clock supersedes a pending slider update even when the displayed time matches", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(
    browser,
    {},
    false,
    `
    export async function generateExampleCode(seconds) {
      if (seconds === 120) {
        await new Promise((resolve) => { window.finishUpdate = resolve; });
      }
      return "fixture-" + seconds;
    }
  `,
  );
  const clock = page.getByRole("slider");
  await clock.fill("120");
  await clock.evaluate((element) => {
    element.value = "59";
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    window.finishUpdate();
  });
  assert.equal(await clock.inputValue(), "59");
  assert.equal(await page.locator("[data-aegis-seconds]").textContent(), "59");
  assert.equal(
    await page.locator("[data-aegis-code]").textContent(),
    "fixture-59",
  );
  assert.equal(
    await clock.getAttribute("aria-valuetext"),
    "59 seconds, time block 1",
  );
});

await test("a failed Aegis recalculation restores the slider and its spoken time", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(
    browser,
    {},
    false,
    `
    export async function generateExampleCode(seconds) {
      if (seconds === 60) throw new Error("fixture");
      return "calculated-" + seconds;
    }
  `,
  );
  const clock = page.getByRole("slider");
  await clock.fill("60");
  await page.locator("[data-aegis-status]").waitFor({ state: "visible" });
  assert.equal(await clock.inputValue(), "59");
  assert.equal(await page.locator("[data-aegis-seconds]").textContent(), "59");
  assert.equal(
    await page.locator("[data-aegis-code]").textContent(),
    "example-59",
  );
  assert.equal(
    await clock.getAttribute("aria-valuetext"),
    "59 seconds, time block 1",
  );
});

await test("canceled Aegis controls keep the clock and reference result unchanged", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.REA_BROWSER_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await openAegis(browser);
  const preset = page.locator('[data-aegis-time="60"]');
  const clock = page.getByRole("slider");
  const seconds = page.locator("[data-aegis-seconds]");
  const block = page.locator("[data-aegis-block]");
  const code = page.locator("[data-aegis-code]");
  const check = page.locator("[data-aegis-check]");
  const result = page.locator("[data-aegis-check-result]");
  let requests = 0;
  await page.route("**/test-vectors.json", (route) => {
    requests++;
    return route.fallback();
  });
  await preset.waitFor({ timeout: 3000 });
  await page.waitForFunction(
    () => !document.querySelector('[data-aegis-time="60"]').disabled,
    null,
    { timeout: 3000 },
  );
  const initialCode = await code.textContent();
  const cancelNextClick = () =>
    page.evaluate(() => {
      document.addEventListener("click", (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
    });
  await cancelNextClick();
  await preset.press("Enter");
  assert.equal(await clock.inputValue(), "59");
  assert.equal(await seconds.textContent(), "59");
  assert.equal(await block.textContent(), "1");
  assert.equal(await code.textContent(), initialCode);
  await cancelNextClick();
  await check.press("Enter");
  assert.equal(requests, 0);
  assert.equal(await result.textContent(), "");
  assert.equal(await check.getAttribute("aria-disabled"), null);
  await preset.press("Enter");
  await seconds.filter({ hasText: "60" }).waitFor({ timeout: 3000 });
  assert.equal(await clock.inputValue(), "60");
});
