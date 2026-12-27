import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { closePagesAfter, launchBrowser } from "./page-fixture.mjs";

const browser = await launchBrowser();

const origin = "https://rea.tools";
const body =
  '<!doctype html><html lang="en"><head><script type="module" src="/assets/dino-demo.js"></script></head><body>' +
  '<figure data-dino-demo><svg class="dino-fallback"></svg>' +
  '<canvas width="600" height="180" tabindex="0" hidden></canvas>' +
  '<div class="dino-controls" hidden>' +
  '<button type="button" data-dino-start>Play</button>' +
  '<button type="button" data-dino-jump>Jump</button>' +
  '<button type="button" data-dino-reset>Restart</button>' +
  "<output data-dino-speed>6.0</output>" +
  '<input type="range" data-dino-slider min="2" max="18" step="0.1" value="6" />' +
  '<input type="checkbox" data-dino-auto checked /></div>' +
  '<p data-dino-status role="status">Original rule</p></figure><button type="button" data-speed-check hidden>Run the speed check</button><table><tr><td data-speed-updates="0"></td><td>6.000</td></tr></table><p data-speed-check-status></p></body></html>';

async function dinoPage(t, translations) {
  closePagesAfter(t, browser);
  const page = await browser.newPage();
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/")
      return route.fulfill({ contentType: "text/html", body });
    if (url.pathname.startsWith("/assets/dino-"))
      return route.fulfill({
        contentType: "text/javascript",
        path: fileURLToPath(new URL(`public${url.pathname}`, import.meta.url)),
      });
    if (url.pathname === "/assets/i18n.js") return translations(route);
    return route.abort();
  });
  return page;
}

await test("the visible speed label names the slider on both dinosaur pages", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  for (const path of ["/", "/examples/dino-lab/"]) {
    await page.route(origin + path, (route) =>
      route.fulfill({
        path: fileURLToPath(
          new URL(`public${path}index.html`, import.meta.url),
        ),
      }),
    );
    await page.goto(origin + path);
    const slider = page.locator("[data-dino-slider]");
    await slider.waitFor({ timeout: 5000 });
    assert.equal(
      await page.getByRole("slider", { name: "Speed", exact: true }).count(),
      1,
    );
    await page.locator(".dino-speed-label label").click();
    assert.ok(await slider.evaluate((el) => document.activeElement === el));
  }
});

await test("the dinosaur demo stays playable when translations fail", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  const failureHandled = page.waitForEvent("console", {
    predicate: (message) =>
      message.type() === "error" &&
      message.text().startsWith("Dino demo label translation failed"),
    timeout: 5000,
  });
  await page.goto(`${origin}/`);
  await failureHandled;
  await page
    .locator(".dino-controls")
    .waitFor({ state: "visible", timeout: 5000 });
  assert.equal(
    await page.locator("canvas").isVisible(),
    true,
    "the playable canvas replaces the fallback picture",
  );
  const start = page.locator("[data-dino-start]");
  const status = page.locator("[data-dino-status]");
  await start.click();
  await status
    .filter({ hasText: "Running. Space or Jump clears a cactus." })
    .waitFor({ timeout: 5000 });
  await start.click();
  assert.equal(
    await status.textContent(),
    "Paused. Press Play to continue.",
    "the controls keep driving the game without translated labels",
  );
});

await test("the dinosaur demo plays while labels are loading", async (t) => {
  const gate = Promise.withResolvers();
  const page = await dinoPage(t, async (route) => {
    await gate.promise;
    return route.fulfill({
      contentType: "text/javascript",
      body: `export const t = (message) => ({
        "Pause": "Suspendre",
        "Running. Space or Jump clears a cactus.": "En cours.",
        "Replayed the recovered rule. All four values match the controlled original-game check when rounded to three decimals.": "Vitesse confirmée."
      }[message] ?? message);`,
    });
  });
  try {
    await page.goto(`${origin}/`);
    const replay = page.locator("[data-speed-check-status]");
    await page.locator("[data-speed-check]").click({ timeout: 3000 });
    await replay
      .filter({ hasText: "Replayed the recovered rule." })
      .waitFor({ timeout: 3000 });
    const button = page.locator("[data-dino-start]");
    const status = page.locator("[data-dino-status]");
    await button.click({ timeout: 3000 });
    await status.filter({ hasText: "Running." }).waitFor({ timeout: 3000 });
    gate.resolve();
    await status.filter({ hasText: "En cours." }).waitFor({ timeout: 3000 });
    assert.equal(await button.textContent(), "Suspendre");
    await replay
      .filter({ hasText: "Vitesse confirmée." })
      .waitFor({ timeout: 3000 });
    assert.equal(
      await page.locator("[data-speed-updates]").textContent(),
      "6.000",
    );
  } finally {
    gate.resolve();
  }
});

await test("modified keys stay available while the dinosaur canvas has focus", async (t) => {
  const page = await dinoPage(t, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "export const t = (message) => message;",
    }),
  );
  await page.goto(`${origin}/`);
  await page.locator(".dino-controls").waitFor({ state: "visible" });
  const results = await page.evaluate(() => {
    const canvas = document.querySelector("[data-dino-demo] canvas");
    const start = document.querySelector("[data-dino-start]");
    const status = document.querySelector("[data-dino-status]");
    const modified = [];
    for (const code of ["Space", "ArrowUp"]) {
      for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
        const before = status.textContent;
        const event = new KeyboardEvent("keydown", {
          code,
          bubbles: true,
          cancelable: true,
          [modifier]: true,
        });
        const allowed = canvas.dispatchEvent(event);
        modified.push({
          code,
          modifier,
          allowed,
          defaultPrevented: event.defaultPrevented,
          label: start.textContent,
          statusUnchanged: status.textContent === before,
        });
        document.querySelector("[data-dino-reset]").click();
      }
    }
    const plain = new KeyboardEvent("keydown", {
      code: "ArrowUp",
      bubbles: true,
      cancelable: true,
    });
    const allowed = canvas.dispatchEvent(plain);
    return {
      modified,
      plain: {
        allowed,
        defaultPrevented: plain.defaultPrevented,
        label: start.textContent,
      },
    };
  });
  for (const result of results.modified) {
    const keys = `${result.modifier}+${result.code}`;
    assert.equal(
      result.allowed,
      true,
      `${keys} remains available to the browser`,
    );
    assert.equal(result.defaultPrevented, false, `${keys} is not canceled`);
    assert.equal(result.label, "Play", `${keys} does not start the game`);
    assert.equal(result.statusUnchanged, true, `${keys} keeps the status`);
  }
  assert.equal(
    results.plain.allowed,
    false,
    "plain ArrowUp stays a game control",
  );
  assert.equal(results.plain.defaultPrevented, true);
  assert.equal(results.plain.label, "Pause");
});

await test("non-primary pointer buttons leave the dinosaur demo alone", async (t) => {
  const page = await dinoPage(t, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "export const t = (message) => message;",
    }),
  );
  await page.goto(`${origin}/`);
  await page.locator(".dino-controls").waitFor({ state: "visible" });
  const results = await page.evaluate(() => {
    const canvas = document.querySelector("[data-dino-demo] canvas");
    const start = document.querySelector("[data-dino-start]");
    const status = document.querySelector("[data-dino-status]");
    const before = status.textContent;
    const pressed = (button) =>
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", {
          button,
          bubbles: true,
          cancelable: true,
        }),
      );
    const nonPrimary = [1, 2].map((button) => {
      pressed(button);
      const result = {
        button,
        label: start.textContent,
        statusUnchanged: status.textContent === before,
      };
      document.querySelector("[data-dino-reset]").click();
      return result;
    });
    pressed(0);
    return { nonPrimary, primaryLabel: start.textContent };
  });
  for (const result of results.nonPrimary) {
    assert.equal(
      result.label,
      "Play",
      `button ${result.button} does not start the game`,
    );
    assert.equal(
      result.statusUnchanged,
      true,
      `button ${result.button} keeps the status`,
    );
  }
  assert.equal(
    results.primaryLabel,
    "Pause",
    "the primary button still starts the game",
  );
});

await test("modified primary clicks preserve focus and leave the demo idle", async (t) => {
  const page = await dinoPage(t, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "export const t = (message) => message;",
    }),
  );
  await page.goto(`${origin}/`);
  await page.locator(".dino-controls").waitFor({ state: "visible" });
  const canvas = page.locator("[data-dino-demo] canvas");
  const reset = page.locator("[data-dino-reset]");
  const start = page.locator("[data-dino-start]");
  const status = page.locator("[data-dino-status]");
  const initialStatus = await status.textContent();
  for (const modifier of ["Shift", "Alt", "Control", "Meta"]) {
    await reset.focus();
    await canvas.click({ modifiers: [modifier] });
    assert.equal(await start.textContent(), "Play", modifier);
    assert.equal(await status.textContent(), initialStatus, modifier);
    assert.equal(
      await reset.evaluate((node) => node === document.activeElement),
      true,
      modifier,
    );
  }
  await canvas.click();
  assert.equal(await start.textContent(), "Pause");
});

await test("the speed check remains available without Path2D", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.addInitScript(() => {
    delete window.Path2D;
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/");
  assert.deepEqual(errors, []);
  assert.ok(await page.locator(".dino-fallback").isVisible());
  assert.ok(await page.locator("canvas").isHidden());
  assert.ok(await page.locator(".dino-controls").isHidden());
  await page.locator("[data-speed-check]").click({ timeout: 3000 });
  assert.equal(
    await page.locator("[data-speed-updates]").textContent(),
    "6.000",
  );
});

await test("a second touch on the canvas does not start the demo", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.goto(origin + "/");
  const canvas = page.locator("canvas");
  const start = page.locator("[data-dino-start]");
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 2,
  });
  const box = await canvas.boundingBox();
  const outside = { x: box.x + box.width + 100, y: box.y + 40, id: 0 };
  const inside = { x: box.x + 40, y: box.y + 40, id: 1 };
  const touch = (touchPoints) =>
    session.send("Input.dispatchTouchEvent", {
      type: touchPoints.length ? "touchStart" : "touchEnd",
      touchPoints,
    });
  await touch([outside]);
  await touch([outside, inside]);
  assert.equal(await start.textContent(), "Play");
  await touch([]);
  await touch([inside]);
  assert.equal(await start.textContent(), "Pause");
  await touch([]);
});

await test("canceled keyboard and pointer input leave the demo idle", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.goto(origin + "/");
  const canvas = page.locator("canvas");
  const start = page.locator("[data-dino-start]");
  await page.evaluate(() => {
    for (const type of ["keydown", "pointerdown"]) {
      document.addEventListener(type, (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
    }
  });
  await canvas.press("Space");
  assert.equal(await start.textContent(), "Play");
  await canvas.click();
  assert.equal(await start.textContent(), "Play");
  await canvas.click();
  assert.equal(await start.textContent(), "Pause");
});

await test("canceled control clicks leave the dinosaur demo idle", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0;
  });
  await page.goto(origin + "/");
  const start = page.locator("[data-dino-start]");
  const jump = page.locator("[data-dino-jump]");
  const reset = page.locator("[data-dino-reset]");
  const cancelNextClick = () =>
    page.evaluate(() => {
      document.addEventListener("click", (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
    });
  await cancelNextClick();
  await start.click();
  assert.equal(
    await start.textContent(),
    "Play",
    "a canceled Play click does not start",
  );
  await cancelNextClick();
  await jump.click();
  assert.equal(
    await start.textContent(),
    "Play",
    "a canceled Jump click does not start",
  );
  await start.click();
  assert.equal(await start.textContent(), "Pause");
  await cancelNextClick();
  await reset.click();
  assert.equal(
    await start.textContent(),
    "Pause",
    "a canceled Reset click keeps the run",
  );
  await reset.click();
  assert.equal(await start.textContent(), "Play");
});

await test("the dinosaur demo restores the selected fixed speed on history navigation", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.route(origin + "/other", (route) =>
    route.fulfill({ contentType: "text/html", body: "<p>Other page</p>" }),
  );
  await page.goto(origin + "/");
  const slider = page.locator("[data-dino-slider]");
  const auto = page.locator("[data-dino-auto]");
  const speed = page.locator("[data-dino-speed]");
  await slider.press("End");
  assert.equal(await speed.textContent(), "18.0");
  await page.goto(origin + "/other");
  await page.goBack();
  assert.equal(await auto.isChecked(), false);
  assert.equal(await slider.inputValue(), "18");
  assert.equal(await speed.textContent(), "18.0");
  await page.locator("[data-dino-reset]").click();
  assert.equal(await speed.textContent(), "18.0");
});

await test("restoring a cached page preserves a paused fixed-speed game", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.goto(origin + "/");
  const start = page.locator("[data-dino-start]");
  const status = page.locator("[data-dino-status]");
  const slider = page.locator("[data-dino-slider]");
  await slider.press("End");
  await start.click();
  assert.equal(await start.textContent(), "Pause");
  await start.click();
  assert.equal(await status.textContent(), "Paused. Press Play to continue.");
  await page.evaluate(() => {
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
  });
  assert.equal(await status.textContent(), "Paused. Press Play to continue.");
  assert.equal(await start.textContent(), "Play");
  assert.equal(await page.locator("[data-dino-speed]").textContent(), "18.0");
  assert.equal(await slider.inputValue(), "18");
  assert.equal(await page.locator("[data-dino-auto]").isChecked(), false);
});

await test("a canceled speed-check click leaves the replay unchanged", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.goto(origin + "/");
  const check = page.locator("[data-speed-check]");
  const cells = page.locator("[data-speed-updates]");
  const status = page.locator("[data-speed-check-status]");
  assert.equal(await cells.textContent(), "", "the replay cell starts empty");
  assert.equal(await status.textContent(), "");
  await page.evaluate(() => {
    document.addEventListener("click", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await check.click();
  assert.equal(
    await cells.textContent(),
    "",
    "a canceled click does not fill the replay cell",
  );
  assert.equal(
    await status.textContent(),
    "",
    "a canceled click leaves the replay result empty",
  );
  await check.click();
  assert.equal(await cells.textContent(), "6.000");
  await status
    .filter({ hasText: "Replayed the recovered rule." })
    .waitFor({ timeout: 5000 });
});

await test("the dinosaur demo caches its palette until the theme changes", async (t) => {
  const page = await dinoPage(t, (route) => route.abort());
  await page.addInitScript(() => {
    window.__dinoStyleReads = 0;
    window.__dinoPlayerFills = [];
    const originalGetComputedStyle = window.getComputedStyle;
    window.getComputedStyle = function (element, pseudoElement) {
      if (element?.tagName === "CANVAS") window.__dinoStyleReads += 1;
      return originalGetComputedStyle.call(this, element, pseudoElement);
    };
    const originalFill = CanvasRenderingContext2D.prototype.fill;
    CanvasRenderingContext2D.prototype.fill = function (...args) {
      window.__dinoPlayerFills.push(this.fillStyle);
      return originalFill.apply(this, args);
    };
  });
  await page.goto(origin + "/");
  await page
    .locator(".dino-controls")
    .waitFor({ state: "visible", timeout: 5000 });
  const start = page.locator("[data-dino-start]");
  const initial = await page.evaluate(() => ({
    reads: window.__dinoStyleReads,
    fills: window.__dinoPlayerFills.length,
    lastFill: window.__dinoPlayerFills.at(-1),
  }));
  assert.equal(initial.reads, 1);
  assert.equal(initial.lastFill, "#294f82");

  await start.click();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await start.click();
  const afterRun = await page.evaluate(() => ({
    reads: window.__dinoStyleReads,
    fills: window.__dinoPlayerFills.length,
  }));
  assert.equal(afterRun.reads, 1);
  assert.ok(afterRun.fills > initial.fills);

  await page.evaluate(() => {
    document
      .querySelector("[data-dino-demo] canvas")
      .style.setProperty("--dino-player", "#123456");
    window.dispatchEvent(new Event("website-theme-change"));
  });
  const afterThemeChange = await page.evaluate(() => ({
    reads: window.__dinoStyleReads,
    fills: window.__dinoPlayerFills.length,
    lastFill: window.__dinoPlayerFills.at(-1),
  }));
  assert.equal(afterThemeChange.reads, 2);
  assert.ok(afterThemeChange.fills > afterRun.fills);
  assert.equal(afterThemeChange.lastFill, "#123456");
});

await browser.close();
