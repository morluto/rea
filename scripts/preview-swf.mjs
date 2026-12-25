import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import {
  runtime,
  origin,
  digest,
  renderPreview,
  describePreviewFailure,
} from "./lib/swf-preview.mjs";

const usage =
  "node scripts/preview-swf.mjs --trusted-movie MOVIE --ruffle DIRECTORY --chromium EXECUTABLE --output NEW_DIRECTORY";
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
  await renderPreview(
    { executablePath, files, bytes, normalized, output, signal },
    chromium,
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
    console.error(describePreviewFailure(error, controller.signal));
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    for (const name of signals) process.off(name, cancel);
  }
}
