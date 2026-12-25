import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat, mkdir, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const usage =
  "node scripts/preview-swf.mjs --trusted-movie MOVIE --ruffle DIRECTORY --chromium EXECUTABLE --output NEW_DIRECTORY";
const runtime = "0.8.0";
const hashes = new Map([
  [
    "ruffle.js",
    "3abfdeee9373e3ad654973d31cbb255d75dfdcbf44124d5d9882f026d99bc8b7",
  ],
  [
    "ruffle_web_bg.QDRSAAAZ.wasm",
    "ab23c8d226603425f4f4b620aa035c64df46dba9e8149e7e33ef54e0a25547cb",
  ],
  [
    "ruffle_web-wasm_mvp_bg.UMWKJ7EM.wasm",
    "070f9859d2ebe421388cc437ccf950fe98c344850ba91faf340730a00e14df44",
  ],
]);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function paths(args) {
  const names = ["trusted-movie", "ruffle", "chromium", "output"];
  const { values, tokens } = parseArgs({
    args,
    options: Object.fromEntries(
      names.map((name) => [name, { type: "string" }]),
    ),
    tokens: true,
  });
  if (tokens.length !== names.length || names.some((name) => !values[name]))
    throw new Error(usage);
  return {
    movie: resolve(values["trusted-movie"]),
    ruffle: resolve(values.ruffle),
    chromium: resolve(values.chromium),
    output: resolve(values.output),
  };
}

async function readBounded(path, limit) {
  const handle = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NONBLOCK ?? 0) |
      (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit)
      throw new Error(
        "Expected a non-empty regular file within the size limit",
      );
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error("File size changed during read");
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

const requireValue = (result) => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

async function validate(movie, signal) {
  const { createSwfDecoder } = await import("../dist/domain/swfMovie.js");
  const { DEFAULT_SWF_READER_LIMITS } =
    await import("../dist/domain/artifactReaderLimits.js");
  const limit = 16 * 1024 * 1024;
  const decoder = requireValue(
    createSwfDecoder(
      movie.length,
      {
        ...DEFAULT_SWF_READER_LIMITS,
        movie_bytes: limit,
      },
      limit,
    ),
  );
  requireValue(decoder.write(movie));
  let parsed = requireValue(decoder.finish());
  if ("lzma" in parsed) {
    const { decodeLzmaBlock } =
      await import("../dist/compression/LzmaBlock.js");
    parsed = requireValue(
      parsed.complete(
        await decodeLzmaBlock(parsed.lzma, parsed.expected, limit, signal),
      ),
    );
  }
  if (parsed.trailing.bytes)
    throw new Error("Preview requires a single SWF without trailing data");
  return parsed.metadata.normalized_sha256;
}

async function assets(directory) {
  const files = new Map();
  for (const [name, expected] of hashes) {
    const bytes = await readBounded(join(directory, name), 16 * 1024 * 1024);
    if (digest(bytes) !== expected)
      throw new Error("Expected unmodified Ruffle Web " + runtime + " files");
    files.set(origin + name, {
      body: bytes,
      contentType: name.endsWith(".js")
        ? "application/javascript"
        : "application/wasm",
    });
  }
  return files;
}

const origin = "https://preview.invalid/";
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

async function capture(executablePath, files, movie, signal) {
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
    return { png, observed, browser: browser.version() };
  } finally {
    signal.removeEventListener("abort", close);
    await (closing ?? browser.close());
  }
}

async function writeResult(directory, files, signal) {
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
        "Could not clean up incomplete preview output",
      );
    throw error;
  }
}

async function preview(args, signal) {
  const { movie, ruffle, output, chromium: executablePath } = paths(args);
  if (
    await lstat(output).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    })
  )
    throw new Error("The preview output must be a new directory");
  const bytes = await readBounded(movie, 8 * 1024 * 1024);
  const normalized = await validate(bytes, signal);
  const files = await assets(ruffle);
  const result = await capture(executablePath, files, bytes, signal);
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

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
  console.log(
    "Executes a trusted local movie in a new offline browser. Use only with files you are authorized to run.",
  );
} else {
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Preview cancelled"));
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const name of signals) process.on(name, cancel);
  const timer = setTimeout(
    () => controller.abort(new Error("Preview timed out")),
    20000,
  );
  try {
    await preview(args, controller.signal);
  } catch (error) {
    console.error(
      controller.signal.aborted
        ? controller.signal.reason.message
        : error.message,
    );
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    for (const name of signals) process.off(name, cancel);
  }
}
