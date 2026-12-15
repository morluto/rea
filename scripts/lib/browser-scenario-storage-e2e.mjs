import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { CdpConnection } from "../../dist/browser/CdpConnection.js";
import { createBrowserScenarioProvider } from "../../dist/composition/browserScenario.js";
import { browserScenarioSchema } from "../../dist/domain/browserScenario.js";
import {
  runScenarioCli,
  scenarioProfiles,
} from "./browser-scenario-verifier.mjs";
import { withVerifierCleanup } from "./verifier-cleanup.mjs";
import { createBrowserFixtureHttpServer } from "./browser-fixture-http.mjs";

const scenarioFor = (browser, origin) =>
  browserScenarioSchema.parse({
    browser,
    start_url: { url: `${origin}/storage-main` },
    actions: [
      {
        step_id: "frame-ready",
        action: "wait_for",
        locator: { kind: "css", selector: "#frame-report[data-ready='true']" },
        state: "attached",
        timeout_ms: 10_000,
      },
      {
        step_id: "top-level-partition",
        action: "goto",
        destination: {
          url: `${origin.replace("127.0.0.1", "localhost")}/storage-top`,
        },
        wait_until: "load",
      },
      {
        step_id: "return-to-origin",
        action: "goto",
        destination: { url: `${origin}/storage-main` },
        wait_until: "load",
      },
    ],
    storage: {
      local_storage: [
        {
          origin,
          entries: [
            {
              name: "rea_storage_probe",
              value: { source: "literal", value: "main-initial" },
            },
            {
              name: "rea_storage_remove",
              value: { source: "literal", value: "main-remove-seed" },
            },
          ],
        },
        {
          origin: origin.replace("127.0.0.1", "localhost"),
          entries: [
            {
              name: "rea_storage_probe",
              value: { source: "literal", value: "frame-initial" },
            },
            {
              name: "rea_storage_remove",
              value: { source: "literal", value: "frame-remove-seed" },
            },
          ],
        },
      ],
      session_storage: [
        {
          origin,
          entries: [
            {
              name: "rea_storage_probe",
              value: { source: "literal", value: "main-session-initial" },
            },
            {
              name: "rea_storage_empty",
              value: { source: "literal", value: "main-empty-seed" },
            },
          ],
        },
        {
          origin: origin.replace("127.0.0.1", "localhost"),
          entries: [
            {
              name: "rea_storage_probe",
              value: { source: "literal", value: "frame-session-initial" },
            },
            {
              name: "rea_storage_empty",
              value: { source: "literal", value: "frame-empty-seed" },
            },
          ],
        },
      ],
    },
    capture: { after_each_step: ["dom"], at_end: ["dom"] },
  });

const raceWithTimeout = (operation, timeoutMs, onTimeout = () => undefined) => {
  const controller = new AbortController();
  return Promise.race([
    operation,
    delay(timeoutMs, undefined, { signal: controller.signal }).then(onTimeout),
  ]).finally(() => controller.abort());
};

const storagePage = (kind, port, searchParams) => {
  if (kind === "main")
    return `<!doctype html><html><body><pre id="main-report"></pre><pre id="frame-report"></pre><iframe src="http://localhost:${port}/storage-frame"></iframe><script>
      const state = { local: localStorage.getItem("rea_storage_probe"), session: sessionStorage.getItem("rea_storage_probe"), removed: localStorage.getItem("rea_storage_remove"), empty: sessionStorage.getItem("rea_storage_empty") };
      document.querySelector("#main-report").textContent = JSON.stringify(state);
      localStorage.setItem("rea_storage_probe", "main-updated");
      sessionStorage.setItem("rea_storage_probe", "main-session-updated");
      localStorage.removeItem("rea_storage_remove");
      sessionStorage.setItem("rea_storage_empty", "");
      addEventListener("message", (event) => {
        if (event.data?.kind !== "rea-storage-frame") return;
        const report = document.querySelector("#frame-report");
        report.textContent = JSON.stringify(event.data.state);
        report.dataset.ready = "true";
      });
    </script></body></html>`;
  if (kind === "frame")
    return `<!doctype html><html><body><pre id="frame-state"></pre><script>
      const state = { local: localStorage.getItem("rea_storage_probe"), session: sessionStorage.getItem("rea_storage_probe"), removed: localStorage.getItem("rea_storage_remove"), empty: sessionStorage.getItem("rea_storage_empty") };
      document.querySelector("#frame-state").textContent = JSON.stringify(state);
      localStorage.setItem("rea_storage_probe", "frame-updated");
      sessionStorage.setItem("rea_storage_probe", "frame-session-updated");
      localStorage.removeItem("rea_storage_remove");
      sessionStorage.setItem("rea_storage_empty", "");
      parent.postMessage({ kind: "rea-storage-frame", state }, "*");
    </script></body></html>`;
  if (kind === "popup-opener") {
    const childUrl =
      searchParams.get("child") ??
      `http://localhost:${port}/storage-popup-child`;
    return `<!doctype html><html><body><a id="open-blank" target="_blank" href="${childUrl}">Open blank</a><button id="open-named" type="button">Open named</button><script>
      console.log("root-first", JSON.stringify({ local: localStorage.getItem("rea_storage_probe"), session: sessionStorage.getItem("rea_storage_probe") }));
      document.querySelector("#open-named").addEventListener("click", () => {
        localStorage.setItem("rea_storage_probe", "root-edited");
        sessionStorage.setItem("rea_storage_probe", "root-session-edited");
        window.open(${JSON.stringify(childUrl)}, "rea-named-popup");
      });
    </script></body></html>`;
  }
  if (kind === "written-opener") {
    const child = `<!doctype html><html><body><script>
      console.log("child-written", JSON.stringify({
        local: localStorage.getItem("rea_storage_probe"),
        session: sessionStorage.getItem("rea_storage_probe"),
        name: window.name,
      }));
    </script></body></html>`;
    const quotedChild = JSON.stringify(child).replaceAll("<", "\\u003c");
    return `<!doctype html><html><body><button id="open-written">Open written blank</button><script>
      document.querySelector("#open-written").addEventListener("click", () => {
        sessionStorage.setItem("rea_storage_probe", "root-written-mutated");
        const popup = window.open("about:blank", "rea-written-popup");
        if (popup === null) throw new Error("Popup was blocked");
        let attempts = 0;
        const write = () => {
          try {
            if (popup.location.href !== "about:blank") throw new Error("Blank navigation pending");
            popup.document.open();
            popup.document.write(${quotedChild});
            popup.document.close();
          } catch (error) {
            if (++attempts >= 100) throw error;
            setTimeout(write, 10);
          }
        };
        write();
      });
    </script></body></html>`;
  }
  if (kind === "popup-child") {
    const clear = searchParams.get("clear") === "1";
    const reloaded = searchParams.get("reloaded") === "1";
    return `<!doctype html><html><body><script>
      const read = () => ({ local: localStorage.getItem("rea_storage_probe"), session: sessionStorage.getItem("rea_storage_probe"), name: window.name });
      console.log(${JSON.stringify(reloaded ? "child-after-clear" : "child-first")}, JSON.stringify(read()));
      setTimeout(() => console.log("child-later", JSON.stringify(read())), 200);
      if (${String(clear)}) {
        localStorage.clear();
        sessionStorage.clear();
        setTimeout(() => location.replace("/storage-popup-child?reloaded=1"), 100);
      }
    </script></body></html>`;
  }
  if (kind === "debugger")
    return `<!doctype html><html><body><pre id="debugger-state"></pre><script>
      window.reaDebuggerBefore = true;
      debugger;
      window.reaDebuggerAfter = true;
      document.querySelector("#debugger-state").textContent = String(window.reaDebuggerAfter);
    </script></body></html>`;
  return `<!doctype html><html><body><pre id="top-report"></pre><script>
    const state = { local: localStorage.getItem("rea_storage_probe"), session: sessionStorage.getItem("rea_storage_probe"), removed: localStorage.getItem("rea_storage_remove"), empty: sessionStorage.getItem("rea_storage_empty") };
    document.querySelector("#top-report").textContent = JSON.stringify(state);
    localStorage.setItem("rea_storage_probe", "top-updated");
    sessionStorage.setItem("rea_storage_probe", "top-session-updated");
  </script></body></html>`;
};

export const startStorageSite = async () => {
  const startServer = async () => {
    let port = 0;
    const server = createBrowserFixtureHttpServer(
      (_request, response, { pathname: path, search }) => {
        const searchParams = new URLSearchParams(search);
        const kind =
          path === "/storage-main"
            ? "main"
            : path === "/storage-frame"
              ? "frame"
              : path === "/storage-written-opener"
                ? "written-opener"
                : path === "/storage-popup-opener"
                  ? "popup-opener"
                  : path === "/storage-popup-child"
                    ? "popup-child"
                    : path === "/storage-debugger"
                      ? "debugger"
                      : path === "/storage-top"
                        ? "top"
                        : undefined;
        if (kind === undefined) {
          response.writeHead(404).end();
          return;
        }
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(storagePage(kind, port, searchParams));
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = server.address().port;
    return {
      origin: `http://127.0.0.1:${port}`,
      close: async () => {
        server.close();
        // Chrome can leave speculative TCP connections without an HTTP request;
        // server.close() alone waits indefinitely for those owned sockets.
        server.closeAllConnections();
        await once(server, "close");
      },
    };
  };
  const primary = await startServer();
  const secondary = await startServer();
  return {
    origin: primary.origin,
    sameSiteOrigin: secondary.origin,
    close: async () => {
      await Promise.all([primary.close(), secondary.close()]);
    },
  };
};

const domText = (step) => {
  assert.equal(step.artifacts.dom.state, "captured");
  return step.artifacts.dom.value.text;
};

const assertContainsState = (text, id, expected) => {
  const match = new RegExp(`<pre id="${id}"[^>]*>(.*?)</pre>`, "su").exec(text);
  assert.ok(match, `Captured DOM omitted #${id}: ${text}`);
  assert.deepEqual(JSON.parse(match[1]), expected);
};

/** Verify one-time local/session storage initialization on a real Chromium. */
export async function verifyScenarioStorage({
  executable,
  endpoint,
  targetId,
}) {
  const site = await startStorageSite();
  return withVerifierCleanup(async () => {
    await verifyLaunchStorage(executable, site.origin);
    await verifyLaunchPopupStorage(
      executable,
      site.origin,
      site.sameSiteOrigin,
    );
    await verifyConnectedStorage(endpoint, targetId, site.origin);
    return {
      mocked: false,
      launch: true,
      connect: true,
      oopifInitialization: true,
      popupInitialization: true,
      firstInlineScriptSeeded: true,
      updatesAndDeletesPersistAcrossNavigation: true,
      newScenarioGetsFreshSeed: true,
      externalTargetSurvives: true,
      cancellationCleanup: true,
    };
  }, [() => site.close()]);
}

const consoleRecords = (capture) =>
  new Map(
    capture.events.items
      .filter((event) => event.kind === "console")
      .flatMap((event) => {
        const space = event.text.indexOf(" ");
        if (space === -1) return [];
        const label = event.text.slice(0, space);
        if (!label.startsWith("root-") && !label.startsWith("child-"))
          return [];
        return [[label, JSON.parse(event.text.slice(space + 1))]];
      }),
  );

const verifyLaunchPopupStorage = async (executable, origin, sameSiteOrigin) => {
  const childOrigin = origin.replace("127.0.0.1", "localhost");
  const popupScenario = (seededOrigin, buttonId, childQuery = "") =>
    browserScenarioSchema.parse({
      browser: { mode: "launch", executable_path: executable },
      start_url: {
        url: `${origin}/storage-popup-opener?child=${encodeURIComponent(`${seededOrigin}/storage-popup-child${childQuery}`)}`,
      },
      actions: [
        {
          step_id: "open-popup",
          action: "click",
          locator: { kind: "css", selector: buttonId },
          timeout_ms: 5_000,
        },
        { step_id: "settle", action: "wait_for_timeout", duration_ms: 700 },
      ],
      storage: {
        local_storage: [
          {
            origin: seededOrigin,
            entries: [
              {
                name: "rea_storage_probe",
                value: { source: "literal", value: "seed-local" },
              },
            ],
          },
        ],
        session_storage: [
          {
            origin: seededOrigin,
            entries: [
              {
                name: "rea_storage_probe",
                value: { source: "literal", value: "seed-session" },
              },
            ],
          },
        ],
      },
      capture: { at_end: ["url"], events: ["console", "popups"] },
    });

  // 1. Cross-origin target="_blank" popup receives both seeds before first inline script.
  const cross = (
    await runScenarioCli(popupScenario(childOrigin, "#open-blank"))
  ).normalized_result;
  assert.deepEqual(cross.completeness, {
    status: "complete",
    equality_eligible: true,
    missing_sections: [],
    truncated_sections: [],
  });
  const crossLogs = consoleRecords(cross);
  assert.deepEqual(crossLogs.get("child-first"), {
    local: "seed-local",
    session: "seed-session",
    name: "",
  });
  assert.deepEqual(crossLogs.get("child-later"), {
    local: "seed-local",
    session: "seed-session",
    name: "",
  });

  // 2. Same-origin target="_blank" popup receives shared local and its own fresh session seed.
  const same = (await runScenarioCli(popupScenario(origin, "#open-blank")))
    .normalized_result;
  assert.deepEqual(same.completeness, {
    status: "complete",
    equality_eligible: true,
    missing_sections: [],
    truncated_sections: [],
  });
  const sameLogs = consoleRecords(same);
  assert.deepEqual(sameLogs.get("root-first"), {
    local: "seed-local",
    session: "seed-session",
  });
  assert.deepEqual(sameLogs.get("child-first"), {
    local: "seed-local",
    session: "seed-session",
    name: "",
  });
  assert.deepEqual(sameLogs.get("child-later"), {
    local: "seed-local",
    session: "seed-session",
    name: "",
  });

  // 3. Same-origin window.open with mutated opener, preserved window.name, and clear()+reload.
  const named = (
    await runScenarioCli(popupScenario(origin, "#open-named", "?clear=1"))
  ).normalized_result;
  assert.deepEqual(named.completeness, {
    status: "complete",
    equality_eligible: true,
    missing_sections: [],
    truncated_sections: [],
  });
  const namedLogs = consoleRecords(named);
  assert.deepEqual(namedLogs.get("child-first"), {
    local: "root-edited",
    session: "seed-session",
    name: "rea-named-popup",
  });
  assert.deepEqual(namedLogs.get("child-after-clear"), {
    local: null,
    session: null,
    name: "rea-named-popup",
  });

  // 4. Cross-origin window.open with name (canAccessOpener: true on initial about:blank).
  const crossNamed = (
    await runScenarioCli(popupScenario(childOrigin, "#open-named"))
  ).normalized_result;
  assert.deepEqual(crossNamed.completeness, {
    status: "complete",
    equality_eligible: true,
    missing_sections: [],
    truncated_sections: [],
  });
  const crossNamedLogs = consoleRecords(crossNamed);
  assert.deepEqual(crossNamedLogs.get("child-first"), {
    local: "seed-local",
    session: "seed-session",
    name: "rea-named-popup",
  });
  const written = browserScenarioSchema.parse({
    browser: { mode: "launch", executable_path: executable },
    start_url: { url: `${origin}/storage-written-opener` },
    actions: [
      {
        step_id: "write-a",
        action: "click",
        locator: { kind: "css", selector: "#open-written" },
        timeout_ms: 5_000,
      },
      { step_id: "observe-a", action: "wait_for_timeout", duration_ms: 300 },
      {
        step_id: "opener-b",
        action: "goto",
        destination: { url: `${sameSiteOrigin}/storage-written-opener` },
        wait_until: "load",
      },
      {
        step_id: "write-b",
        action: "click",
        locator: { kind: "css", selector: "#open-written" },
        timeout_ms: 5_000,
      },
      { step_id: "observe-b", action: "wait_for_timeout", duration_ms: 300 },
    ],
    storage: {
      local_storage: [origin, sameSiteOrigin].map((selected, index) => ({
        origin: selected,
        entries: [
          {
            name: "rea_storage_probe",
            value: { source: "literal", value: `local-${index}` },
          },
        ],
      })),
      session_storage: [origin, sameSiteOrigin].map((selected, index) => ({
        origin: selected,
        entries: [
          {
            name: "rea_storage_probe",
            value: { source: "literal", value: `session-${index}` },
          },
        ],
      })),
    },
    capture: { at_end: ["url"], events: ["console", "popups"] },
  });
  const profilesBefore = await scenarioProfiles();
  const captured = (await runScenarioCli(written)).normalized_result;
  assert.equal(captured.completeness.status, "complete");
  assert.equal(
    captured.events.items.filter((event) => event.kind === "popup-opened")
      .length,
    1,
    "The second write must reuse the original named popup",
  );
  const firstReads = captured.events.items
    .filter(
      (event) =>
        event.kind === "console" && event.text.startsWith("child-written "),
    )
    .map((event) => JSON.parse(event.text.slice("child-written ".length)));
  assert.deepEqual(firstReads, [
    { local: "local-0", session: "session-0", name: "rea-written-popup" },
    { local: "local-1", session: "session-1", name: "rea-written-popup" },
  ]);
  assert.equal(captured.browser.cleanup, "terminated-owned-process");
  assert.ok(
    [...(await scenarioProfiles())].every((profile) =>
      profilesBefore.has(profile),
    ),
  );
};

const verifyLaunchStorage = async (executable, origin) => {
  const scenario = scenarioFor(
    { mode: "launch", executable_path: executable },
    origin,
  );
  const profilesBefore = await scenarioProfiles();
  const result = await runScenarioCli(scenario);
  const capture = result.normalized_result;
  assert.ok(capture, "Launch-mode storage scenario returned no result");
  assertLaunchStorageStates(capture);
  assert.equal(capture.browser.cleanup, "terminated-owned-process");
  const profilesAfter = await scenarioProfiles();
  assert.ok([...profilesAfter].every((profile) => profilesBefore.has(profile)));

  const freshScenario = browserScenarioSchema.parse({
    ...scenario,
    actions: [scenario.actions[0]],
  });
  const fresh = await createBrowserScenarioProvider(
    process.env,
  ).captureScenario(freshScenario);
  assert.equal(fresh.ok, true);
  if (!fresh.ok) throw fresh.error;
  assertContainsState(domText(fresh.value.steps[0]), "main-report", {
    local: "main-initial",
    session: "main-session-initial",
    removed: "main-remove-seed",
    empty: "main-empty-seed",
  });
};

const assertLaunchStorageStates = (capture) => {
  assertContainsState(domText(capture.steps[0]), "main-report", {
    local: "main-initial",
    session: "main-session-initial",
    removed: "main-remove-seed",
    empty: "main-empty-seed",
  });
  assertContainsState(domText(capture.steps[1]), "frame-report", {
    local: "frame-initial",
    session: "frame-session-initial",
    removed: "frame-remove-seed",
    empty: "frame-empty-seed",
  });
  assertContainsState(domText(capture.steps[2]), "top-report", {
    local: "frame-updated",
    session: "frame-session-updated",
    removed: null,
    empty: "",
  });
  assertContainsState(domText(capture.steps[3]), "main-report", {
    local: "main-updated",
    session: "main-session-updated",
    removed: null,
    empty: "",
  });
  assertContainsState(domText(capture.steps[3]), "frame-report", {
    local: "top-updated",
    session: "top-session-updated",
    removed: null,
    empty: "",
  });
};

const verifyConnectedStorage = async (endpoint, targetId, origin) => {
  const scenario = scenarioFor(
    { mode: "connect", cdp_endpoint: endpoint, target_id: targetId },
    origin,
  );
  const targets = await (
    await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(2_000) })
  ).json();
  const target = targets.find(({ id }) => id === targetId);
  assert.ok(target, "External browser target is missing");
  const observer = await CdpConnection.connect(
    target.webSocketDebuggerUrl,
    "capture_browser_scenario",
  );
  return withVerifierCleanup(async () => {
    await assertStorageKeyPartition(observer, origin);
    const result = await runScenarioCli(scenario);
    const capture = result.normalized_result;
    assert.ok(capture, "Connect-mode storage scenario returned no result");
    assertContainsState(domText(capture.steps[0]), "main-report", {
      local: "main-initial",
      session: "main-session-initial",
      removed: "main-remove-seed",
      empty: "main-empty-seed",
    });
    assert.equal(capture.browser.cleanup, "disconnected-external");
    const popupConnectScenario = browserScenarioSchema.parse({
      browser: { mode: "connect", cdp_endpoint: endpoint, target_id: targetId },
      start_url: {
        url: `${origin}/storage-popup-opener?child=${encodeURIComponent(`${origin.replace("127.0.0.1", "localhost")}/storage-popup-child`)}`,
      },
      actions: [
        {
          step_id: "open-popup",
          action: "click",
          locator: { kind: "css", selector: "#open-blank" },
          timeout_ms: 5_000,
        },
        { step_id: "settle", action: "wait_for_timeout", duration_ms: 300 },
      ],
      storage: scenario.storage,
      capture: { at_end: ["url"] },
    });
    const popupConnect = (await runScenarioCli(popupConnectScenario))
      .normalized_result;
    assert.equal(popupConnect.completeness.status, "incomplete");
    assert.equal(popupConnect.completeness.equality_eligible, false);
    assert.ok(popupConnect.completeness.missing_sections.includes("storage"));
    assert.ok(
      popupConnect.limitations.some((line) =>
        line.includes("unknown for discovered popup top-level contexts"),
      ),
    );
    await verifyCallerDebuggerPause(observer, origin, scenario);
    await verifyCancelledStorage(observer, endpoint, targetId, scenario);
  }, [() => restoreTarget(observer, target.url), () => observer.close()]);
};

const assertStorageKeyPartition = async (connection, origin) => {
  const attachedSessions = new Set();
  const unsubscribe = connection.onRegisteredEvent(
    "Target.attachedToTarget",
    (registered) => {
      if (
        registered.payload.sessionId !== undefined &&
        registered.payload.targetType === "iframe"
      )
        attachedSessions.add(registered.payload.sessionId);
    },
  );
  await connection.send("Page.enable");
  await connection.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  return withVerifierCleanup(async () => {
    const start = await connection.send("Runtime.evaluate", {
      expression: "performance.timeOrigin",
      returnByValue: true,
    });
    await connection.send("Page.navigate", {
      url: `${origin}/storage-main`,
    });
    await waitForPagePath(connection, "/storage-main", start.result.value);

    let childSession;
    let childFrameId;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && childFrameId === undefined) {
      for (const sessionId of attachedSessions) {
        try {
          const tree = await connection.send(
            "Page.getFrameTree",
            {},
            sessionId,
          );
          const frame = tree.root;
          if (
            typeof frame.facts.frameId === "string" &&
            frame.url.kind === "observed" &&
            frame.url.url ===
              `${origin.replace("127.0.0.1", "localhost")}/storage-frame`
          ) {
            childSession = sessionId;
            childFrameId = frame.facts.frameId;
            break;
          }
        } catch {
          // The iframe may detach between target discovery and frame inspection.
        }
      }
      if (childFrameId === undefined) await delay(25);
    }
    assert.ok(
      childSession && childFrameId,
      "Storage fixture OOPIF was not attached",
    );
    const child = await connection.send(
      "Storage.getStorageKey",
      { frameId: childFrameId },
      childSession,
    );
    const rootTree = await connection.send("Page.getFrameTree");
    const beforeRoot = await connection.send("Storage.getStorageKey", {
      frameId: rootTree.root.facts.frameId,
    });
    await connection.send("Page.navigate", {
      url: `${origin.replace("127.0.0.1", "localhost")}/storage-top`,
    });
    await waitForPagePath(connection, "/storage-top", start.result.value);
    const afterTree = await connection.send("Page.getFrameTree");
    const topLevel = await connection.send("Storage.getStorageKey", {
      frameId: afterTree.root.facts.frameId,
    });
    assert.notEqual(
      child.storageKey,
      topLevel.storageKey,
      `Chrome did not expose distinct partition keys: child=${JSON.stringify(child)} top=${JSON.stringify(topLevel)} rootBefore=${JSON.stringify(beforeRoot)}`,
    );
  }, [
    () => unsubscribe(),
    () =>
      connection.send("Target.setAutoAttach", {
        autoAttach: false,
        waitForDebuggerOnStart: false,
        flatten: true,
      }),
  ]);
};

const waitForPagePath = async (connection, path, priorTimeOrigin) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await connection.send("Runtime.evaluate", {
      expression: `JSON.stringify({ path: location.pathname, time: performance.timeOrigin })`,
      returnByValue: true,
    });
    const current = JSON.parse(result.result.value);
    if (current.path === path && current.time !== priorTimeOrigin) return;
    await delay(25);
  }
  throw new Error(`External browser did not navigate to ${path}`);
};

const verifyCallerDebuggerPause = async (caller, origin, scenario) => {
  await caller.send("Runtime.enable");
  await caller.send("Debugger.enable");
  const controller = new AbortController();
  const debuggerUrl = `${origin}/storage-debugger`;
  const scripts = new Map();
  const protocolTrace = [];
  let pauseObserved = false;
  let resolvePaused;
  const paused = new Promise((resolve) => {
    resolvePaused = (callFrameId) => {
      pauseObserved = true;
      resolve(callFrameId);
    };
  });
  // CdpConnection refuses an unregistered event name at subscription and
  // hands each listener only the registered parse of its event.
  const unsubscribeParsed = caller.onRegisteredEvent(
    "Debugger.scriptParsed",
    (registered) => {
      const { scriptId, url } = registered.payload.facts;
      if (scriptId !== undefined && url !== undefined)
        scripts.set(scriptId, url);
      if (url?.includes("storage") === true)
        protocolTrace.push({ method: registered.method, url });
    },
  );
  const unsubscribePaused = caller.onRegisteredEvent(
    "Debugger.paused",
    (registered) => {
      const frame = registered.payload.success
        ? registered.payload.data.callFrames[0]
        : undefined;
      const scriptId = frame?.location.scriptId;
      protocolTrace.push({
        method: registered.method,
        url: scriptId === undefined ? undefined : scripts.get(scriptId),
        malformed: !registered.payload.success,
      });
      if (
        frame !== undefined &&
        scripts.get(frame.location.scriptId) === debuggerUrl
      )
        resolvePaused(frame.callFrameId);
    },
  );
  const unsubscribe = () => {
    unsubscribeParsed();
    unsubscribePaused();
  };
  const debuggerScenario = browserScenarioSchema.parse({
    ...scenario,
    start_url: { url: debuggerUrl },
    actions: [
      { step_id: "after-debugger", action: "wait_for_timeout", duration_ms: 1 },
    ],
  });
  let settled = false;
  const provider = createBrowserScenarioProvider(process.env);
  const pending = provider
    .captureScenario(debuggerScenario, { signal: controller.signal })
    .finally(() => {
      settled = true;
      unsubscribe();
    });
  return withVerifierCleanup(async () => {
    try {
      const callFrameId = await raceWithTimeout(paused, 10_000, () => {
        throw new Error(
          `Caller debugger pause was not observed at ${debuggerUrl}; settled=${String(settled)} events=${JSON.stringify(protocolTrace)}`,
        );
      });
      const pausedState = await caller.send("Debugger.evaluateOnCallFrame", {
        callFrameId,
        expression: "window.reaDebuggerAfter === true",
        returnByValue: true,
      });
      assert.equal(
        pausedState.result.value,
        false,
        "Caller-owned debugger frame resumed before the caller inspected it",
      );
      await delay(100);
      assert.equal(
        settled,
        false,
        "Storage observer resumed a caller-owned debugger pause",
      );
      await caller.send("Debugger.resume");
      pauseObserved = false;
      const result = await pending;
      if (!result.ok) throw result.error;
      const debuggerState = await caller.send("Runtime.evaluate", {
        expression: "window.reaDebuggerAfter === true",
        returnByValue: true,
      });
      assert.equal(debuggerState.result.value, true);
    } catch (cause) {
      if (!pauseObserved) controller.abort(cause);
      else await caller.send("Debugger.resume").catch(() => undefined);
      const completion = await raceWithTimeout(
        pending.catch((pendingCause) => ({ ok: false, error: pendingCause })),
        5_000,
      );
      if (completion === undefined)
        throw new Error("Capture remained pending after cancellation", {
          cause,
        });
      const completionError =
        typeof completion === "object" &&
        completion !== null &&
        "error" in completion
          ? completion.error
          : typeof completion === "object" &&
              completion !== null &&
              "ok" in completion &&
              completion.ok === false
            ? completion.error
            : undefined;
      const completionDetail =
        completionError === undefined
          ? "capture did not report an error"
          : (() => {
              const causes = [];
              let current = completionError;
              for (
                let depth = 0;
                depth < 4 && current !== undefined;
                depth += 1
              ) {
                causes.push({
                  name: current.name,
                  tag: current._tag,
                  reason: current.reason,
                  message: current.message,
                });
                current = current.cause;
              }
              return JSON.stringify(causes);
            })();
      throw new Error(`${String(cause)}; capture=${completionDetail}`, {
        cause,
      });
    }
  }, [
    () => unsubscribe(),
    () => caller.send("Debugger.disable"),
    () => provider.close(),
  ]);
};

const verifyCancelledStorage = async (
  observer,
  endpoint,
  targetId,
  scenario,
) => {
  const controller = new AbortController();
  const cancelledScenario = browserScenarioSchema.parse({
    ...scenario,
    actions: [
      {
        step_id: "cancelled-wait",
        action: "wait_for",
        locator: { kind: "css", selector: "#never-storage-ready" },
        state: "visible",
        timeout_ms: 30_000,
      },
    ],
  });
  const priorDocument = await observer.send("Runtime.evaluate", {
    expression: "performance.timeOrigin",
    returnByValue: true,
  });
  const provider = createBrowserScenarioProvider(process.env);
  const pending = provider.captureScenario(cancelledScenario, {
    signal: controller.signal,
  });
  return withVerifierCleanup(async () => {
    await waitForNewDocument(
      observer,
      "/storage-main",
      priorDocument.result.value,
    );
    const state = await observer.send("Runtime.evaluate", {
      expression:
        "JSON.parse(document.querySelector('#main-report').textContent)",
      returnByValue: true,
    });
    assert.deepEqual(state.result.value, {
      local: "main-initial",
      session: "main-session-initial",
      removed: "main-remove-seed",
      empty: "main-empty-seed",
    });
    controller.abort(new Error("cancel storage seed scenario"));
    const result = await pending;
    if (result.ok)
      assert.ok(
        result.value.steps.some(({ status }) => status === "cancelled"),
        "Cancellation unexpectedly completed every scenario step",
      );
    else assert.equal(result.error._tag, "AnalysisCancelledError");
    const targets = await (await fetch(`${endpoint}/json/list`)).json();
    assert.ok(
      targets.some(({ id }) => id === targetId),
      "Cancelled connect-mode storage cleanup closed the external target",
    );
  }, [
    () => controller.abort(new Error("cancel failed storage verification")),
    () => provider.close(),
  ]);
};

const waitForNewDocument = async (connection, path, priorTimeOrigin) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await connection.send("Runtime.evaluate", {
      expression: `JSON.stringify({ path: location.pathname, time: performance.timeOrigin, state: document.querySelector('#main-report')?.textContent })`,
      returnByValue: true,
    });
    const current = JSON.parse(result.result.value);
    if (
      current.path === path &&
      current.time !== priorTimeOrigin &&
      current.state !== undefined
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`External browser did not navigate to ${path}`);
};

const restoreTarget = async (connection, url) => {
  const loaded = new Set();
  let loaderId;
  let resolveLoaded;
  const load = new Promise((resolve) => {
    resolveLoaded = resolve;
  });
  const unsubscribe = connection.onRegisteredEvent(
    "Page.lifecycleEvent",
    (registered) => {
      if (
        registered.payload.name !== "load" ||
        registered.payload.loaderId === undefined
      )
        return;
      loaded.add(registered.payload.loaderId);
      if (registered.payload.loaderId === loaderId) resolveLoaded();
    },
  );
  try {
    await connection.send("Page.setLifecycleEventsEnabled", { enabled: true });
    const navigation = await connection.send("Page.navigate", { url });
    assert.equal(navigation.errorText, undefined);
    assert.equal(typeof navigation.loaderId, "string");
    loaderId = navigation.loaderId;
    // A URL changes at commit, before old child frames have been retired.
    // Do not hand the shared page to the next verifier until this load ends.
    if (!loaded.has(loaderId))
      await raceWithTimeout(load, 10_000, () => {
        throw new Error(
          "External browser did not finish restoring its document",
        );
      });
  } finally {
    unsubscribe();
    await connection.send("Page.setLifecycleEventsEnabled", { enabled: false });
  }
};
