import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

await test("hero video pauses when the light theme hides its scene and resumes in dark", async (t) => {
  const calls = [];
  const reduced = { matches: false, addEventListener() {} };
  const video = {
    ended: false,
    paused: true,
    play() {
      this.paused = false;
      calls.push("play");
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
      calls.push("pause");
    },
  };
  const art = {
    querySelector: (selector) => (selector === "video" ? video : null),
  };
  const documentElement = { dataset: { theme: "light" } };
  const windowListeners = new Map();
  const browserWindow = {
    matchMedia(query) {
      assert.equal(query, "(prefers-reduced-motion: reduce)");
      return reduced;
    },
    getComputedStyle(element) {
      assert.equal(element, art);
      return {
        display: documentElement.dataset.theme === "dark" ? "block" : "none",
      };
    },
    addEventListener(type, listener) {
      windowListeners.set(type, listener);
    },
  };

  globalThis.window = browserWindow;
  globalThis.getComputedStyle = browserWindow.getComputedStyle;
  const documentListeners = new Map();
  globalThis.document = {
    hidden: false,
    getElementById: () => null,
    querySelector: (selector) => (selector === ".home-art" ? art : null),
    querySelectorAll: () => [],
    addEventListener(type, listener) {
      documentListeners.set(type, listener);
    },
  };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.getComputedStyle;
    delete globalThis.document;
  });

  await import("./public/assets/home.js");
  assert.deepEqual(calls, [], "an idle hidden video is left alone");

  documentElement.dataset.theme = "dark";
  windowListeners.get("website-theme-change")();
  assert.deepEqual(calls, ["play"], "the dark theme starts the scene");

  documentElement.dataset.theme = "light";
  windowListeners.get("website-theme-change")();
  assert.equal(video.paused, true, "the hidden scene stops playing");
  assert.deepEqual(calls, ["play", "pause"]);

  documentElement.dataset.theme = "dark";
  windowListeners.get("website-theme-change")();
  assert.equal(video.paused, false, "the scene resumes when it is visible");
  assert.deepEqual(calls, ["play", "pause", "play"]);

  const syncVisibility = documentListeners.get("visibilitychange");
  document.hidden = true;
  syncVisibility();
  assert.equal(video.paused, true, "a hidden page stops the scene");
  assert.deepEqual(calls, ["play", "pause", "play", "pause"]);

  document.hidden = false;
  syncVisibility();
  assert.equal(video.paused, false, "returning to the page resumes the scene");
  assert.deepEqual(calls, ["play", "pause", "play", "pause", "play"]);

  document.hidden = true;
  syncVisibility();
  const callsBeforeBlockedReturns = calls.length;

  documentElement.dataset.theme = "light";
  document.hidden = false;
  syncVisibility();
  assert.equal(
    calls.length,
    callsBeforeBlockedReturns,
    "a light scene stays paused",
  );

  documentElement.dataset.theme = "dark";
  document.hidden = true;
  syncVisibility();
  reduced.matches = true;
  document.hidden = false;
  syncVisibility();
  assert.equal(
    calls.length,
    callsBeforeBlockedReturns,
    "reduced motion keeps the scene paused",
  );

  reduced.matches = false;
  document.hidden = true;
  syncVisibility();
  video.ended = true;
  document.hidden = false;
  syncVisibility();
  assert.equal(
    calls.length,
    callsBeforeBlockedReturns,
    "an ended scene does not restart",
  );
});

await test("showcase rotation respects focus present at startup", async (t) => {
  const animate = t.mock.fn(() => ({ pause() {}, cancel() {} }));
  const tab = { addEventListener() {} };
  const list = { querySelectorAll: () => [tab, tab] };
  let focused = true;
  const root = {
    matches: (selector) => selector === ":focus-within" && focused,
    addEventListener() {},
    querySelector: (selector) =>
      selector === ".showcase-progress" ? { animate } : list,
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    querySelector: (selector) =>
      selector === "[data-showcase-tabs]" ? root : null,
  };
  globalThis.window = {
    location: { hash: "" },
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
  });

  const source = new URL("./public/assets/home.js", import.meta.url);
  const code = readFileSync(source, "base64");
  await import(`data:text/javascript;base64,${code}#focused`);
  assert.equal(animate.mock.callCount(), 0);
  assert.equal(list.hidden, false);

  focused = false;
  await import(`data:text/javascript;base64,${code}#unfocused`);
  assert.equal(animate.mock.callCount(), 1);
});
