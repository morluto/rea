import { writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  describePreviewFailure,
  renderPreview,
  writeResult,
} from "../../../scripts/lib/swf-preview.mjs";
import { swfMovie } from "../../fixtures/swfMovie.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { sha256 } from "../../support/sha256.js";

const playback = async () => {
  const root = await createTestTempDirectory("rea-swf-playback-");
  const output = join(root, "result");
  const controller = new AbortController();
  const { signal } = controller;
  const bytes = swfMovie([], "FWS");
  const png = Buffer.of(137, 80, 78, 71);
  const steps: string[] = [];
  const page = {
    goto: async (url: string) => steps.push(url),
    evaluate: async (
      _: (data: string) => Promise<{ trace: string[]; truncated: boolean }>,
      data: string,
    ) => {
      expect(Buffer.from(data, "base64").equals(bytes)).toBe(true);
      return { trace: ["loaded"], truncated: false };
    },
    screenshot: async () => png,
  };
  const browser = {
    newContext: async (options: unknown) => {
      steps.push("context");
      expect(options).toMatchObject({
        offline: true,
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      return {
        routeWebSocket: async () => {},
        route: async () => {},
        newPage: async () => page,
      };
    },
    version: () => "test browser",
    close: async () => {
      steps.push("closed");
    },
  };
  const launch = async (options: unknown) => {
    expect(options).toMatchObject({
      chromiumSandbox: true,
      handleSIGINT: false,
    });
    steps.push("launch");
    return browser;
  };
  const chromium = { launch };
  const run = () =>
    renderPreview(
      {
        executablePath: "controlled",
        files: new Map(),
        bytes,
        normalized: sha256(bytes),
        output,
        signal,
      },
      chromium,
    );
  return {
    root,
    output,
    controller,
    signal,
    bytes,
    png,
    steps,
    browser,
    page,
    chromium,
    run,
  };
};

it("prefers WebGL for translucent images and keeps playback offline", async () => {
  const { page, run } = await playback();
  const api = {
    load: vi.fn(async () => {
      events.dispatchEvent(new Event("loadeddata"));
    }),
    metadata: {},
    resume: vi.fn(),
  };
  const events = new EventTarget();
  const player = Object.assign(events, { style: {}, ruffle: () => api });
  vi.stubGlobal("RufflePlayer", {
    newest: () => ({ createPlayer: () => player }),
  });
  vi.stubGlobal("document", { body: { appendChild: vi.fn() } });
  page.evaluate = (play, data) => play(data);
  try {
    await run();
    expect(api.load).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredRenderer: "webgl",
        allowScriptAccess: false,
        allowNetworking: "none",
        openUrlMode: "deny",
        socketProxy: [],
      }),
    );
    expect(api.resume).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("writes the captured frame and trace with matching digests after shutdown", async () => {
  const { run, steps, output, bytes, png } = await playback();
  await run();
  expect(steps).toEqual([
    "launch",
    "context",
    "https://preview.invalid/",
    "closed",
  ]);
  expect((await readFile(join(output, "frame.png"))).equals(png)).toBe(true);
  expect(
    JSON.parse(await readFile(join(output, "trace.json"), "utf8")),
  ).toMatchObject({
    chromium: "test browser",
    movie_sha256: sha256(bytes),
    normalized_sha256: sha256(bytes),
    frame_sha256: sha256(png),
    trace: ["loaded"],
    truncated: false,
    viewport: { width: 640, height: 400 },
  });
});

it("drains a late browser launch without opening a page after cancellation", async () => {
  const { run, steps, root, controller, chromium } = await playback();
  const launch = chromium.launch;
  chromium.launch = async (options) => {
    const browser = await launch(options);
    controller.abort(new Error("late launch"));
    return browser;
  };
  await expect(run()).rejects.toThrow("late launch");
  expect(steps).toEqual(["launch", "closed"]);
  expect(await readdir(root)).toEqual([]);
});

it("discards the frame if cancellation arrives while closing the browser", async () => {
  const { run, steps, root, controller, browser } = await playback();
  const close = browser.close;
  browser.close = async () => {
    controller.abort(new Error("during shutdown"));
    await close();
  };
  await expect(run()).rejects.toThrow("during shutdown");
  expect(steps.at(-1)).toBe("closed");
  expect(await readdir(root)).toEqual([]);
});

it("waits for the shutdown started by cancellation during capture", async () => {
  const { run, controller, page, browser, root } = await playback();
  const cancelled = new Error("cancelled");
  const shutdown = new Error("shutdown failed");
  browser.close = vi.fn(async () => {
    throw shutdown;
  });
  page.screenshot = async () => {
    controller.abort(cancelled);
    expect(browser.close).toHaveBeenCalledOnce();
    return Buffer.alloc(0);
  };
  await expect(run()).rejects.toMatchObject({
    errors: [cancelled, shutdown],
  });
  expect(browser.close).toHaveBeenCalledOnce();
  expect(await readdir(root)).toEqual([]);
});

it("rejects a captured frame when only browser shutdown fails", async () => {
  const { run, browser, root } = await playback();
  const shutdown = new Error("shutdown failed");
  browser.close = async () => {
    throw shutdown;
  };
  await expect(run()).rejects.toBe(shutdown);
  expect(await readdir(root)).toEqual([]);
});

it("keeps the capture and shutdown failures when both fail", async () => {
  const { run, page, browser, signal, root } = await playback();
  page.screenshot = async () => {
    throw new Error("capture failed");
  };
  browser.close = async () => {
    throw new Error("shutdown failed");
  };
  const message = await run().then(
    () => "",
    (error: unknown) => describePreviewFailure(error, signal),
  );
  expect(message).toContain("capture failed");
  expect(message).toContain("shutdown failed");
  expect(await readdir(root)).toEqual([]);
});

it("rolls back both files when cancelled just before publishing", async () => {
  const { root, output, signal, controller } = await playback();
  function* files() {
    yield ["frame.png", "frame"];
    yield ["trace.json", "{}"];
    controller.abort(new Error("stop publication"));
  }
  await expect(writeResult(output, files(), signal)).rejects.toThrow(
    "stop publication",
  );
  expect(await readdir(root)).toEqual([]);
});

it.each([false, true])(
  "reports a partial output collision and leaves the other file intact (cancelled %s)",
  async (cancelled) => {
    const { output, signal, controller } = await playback();
    const occupied = join(output, "trace.json");
    function* files() {
      yield ["frame.png", "frame"];
      writeFileSync(occupied, "keep", { flag: "wx" });
      yield ["trace.json", "{}"];
    }
    const error: unknown = await writeResult(output, files(), signal).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(AggregateError);
    if (cancelled) controller.abort(new Error("preview interrupted"));
    const message = describePreviewFailure(error, signal);
    if (cancelled) expect(message).toContain("preview interrupted");
    expect(message).toContain(output);
    expect(message).toContain("EEXIST");
    expect(message).toContain("rmdir");
    expect(await readdir(output)).toEqual(["trace.json"]);
    expect(await readFile(occupied, "utf8")).toBe("keep");
  },
);
