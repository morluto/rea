import { createHash } from "node:crypto";
import { mkdir, open, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "0.8.0";
export const digest = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

export const origin = "https://preview.invalid/";
const viewport = { width: 640, height: 400 };
const documentResponse = {
  body: '<!doctype html><html><head><script src="/ruffle.js"></script></head><body style="margin:0"></body></html>',
  contentType: "text/html",
  headers: {
    "Content-Security-Policy":
      "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob:; media-src blob:",
  },
};

async function play(base64) {
  const player = globalThis.RufflePlayer.newest().createPlayer();
  player.style.width = "100vw";
  player.style.height = "100vh";
  globalThis.document.body.appendChild(player);
  const api = player.ruffle();
  const loaded = new Promise((resolve) =>
    player.addEventListener("loadeddata", resolve, { once: true }),
  );
  await api.load({
    data: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)),
    autoplay: "off",
    splashScreen: false,
    unmuteOverlay: "hidden",
    contextMenu: "off",
    preferredRenderer: "canvas",
    maxExecutionDuration: 1,
    allowScriptAccess: false,
    allowFullscreen: false,
    allowNetworking: "none",
    openUrlMode: "deny",
    socketProxy: [],
  });
  const trace = [];
  let truncated = false;
  let bytes = 0;
  const encoder = new TextEncoder();
  api.traceObserver = (message) => {
    if (truncated) return;
    if (
      trace.length >= 128 ||
      message.length > 8192 ||
      (bytes += encoder.encode(message).length) > 8192
    ) {
      truncated = true;
      return;
    }
    trace.push(message);
  };
  await loaded;
  api.resume();
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (!api.metadata) throw new Error("Ruffle did not load the movie");
  return { trace, truncated };
}

async function capture(chromium, executablePath, files, movie, signal) {
  signal.throwIfAborted();
  const browser = await chromium.launch({
    executablePath,
    chromiumSandbox: true,
    headless: true,
    timeout: 10000,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      "--disable-background-networking",
      "--disable-extensions",
      "--mute-audio",
    ],
  });
  let closing;
  let failure;
  let result;
  const close = () => {
    closing = browser.close();
    void closing.catch(() => undefined);
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport,
      offline: true,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    files.set(origin, documentResponse);
    const page = await context.newPage();
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = request.url();
      const allowed = files.get(url);
      if (
        !allowed ||
        request.method() !== "GET" ||
        request.frame() !== page.mainFrame() ||
        request.isNavigationRequest() !== (url === origin)
      )
        return route.abort();
      files.delete(url);
      return route.fulfill(allowed);
    });
    await page.goto(origin);
    const observed = await page.evaluate(play, movie.toString("base64"));
    const png = await page.screenshot({ type: "png", timeout: 5000 });
    signal.throwIfAborted();
    result = { png, observed, browser: browser.version() };
  } catch (error) {
    failure = error;
  } finally {
    signal.removeEventListener("abort", close);
  }
  try {
    await (closing ?? browser.close());
  } catch (error) {
    if (!result)
      throw new AggregateError(
        [failure, error],
        "Preview and browser shutdown failed",
      );
    throw error;
  }
  if (!result) throw failure;
  return result;
}

export async function writeResult(directory, files, signal) {
  signal.throwIfAborted();
  await mkdir(directory, { mode: 0o700 });
  const created = [];
  try {
    for (const [name, content] of files) {
      signal.throwIfAborted();
      const path = join(directory, name);
      const file = await open(path, "wx", 0o600);
      created.push(path);
      try {
        await file.writeFile(content, { signal });
      } finally {
        await file.close();
      }
    }
    signal.throwIfAborted();
  } catch (error) {
    const cleanup = await Promise.allSettled(
      created.map((path) => unlink(path)),
    );
    cleanup.push(...(await Promise.allSettled([rmdir(directory)])));
    const failures = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        `Could not clean up incomplete preview output in ${directory}`,
      );
    throw error;
  }
}

export async function renderPreview(
  { executablePath, files, bytes, normalized, output, signal },
  chromium,
) {
  const result = await capture(chromium, executablePath, files, bytes, signal);
  const report = {
    movie_sha256: digest(bytes),
    normalized_sha256: normalized,
    ruffle: runtime,
    chromium: result.browser,
    viewport,
    frame_sha256: digest(result.png),
    ...result.observed,
  };
  await writeResult(
    output,
    [
      ["frame.png", result.png],
      ["trace.json", JSON.stringify(report, null, 2) + "\n"],
    ],
    signal,
  );
}

export function describePreviewFailure(error, signal) {
  const causes =
    error instanceof AggregateError ? [error, ...error.errors] : [error];
  if (signal.aborted) causes.unshift(signal.reason);
  return [
    ...new Set(
      causes.map((cause) =>
        cause instanceof Error ? cause.message : String(cause),
      ),
    ),
  ].join("\n");
}
