import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open, opendir } from "node:fs/promises";
import { join } from "node:path";

import { importVerifierSource } from "./verifier-source-loader.mjs";

const loadManifestReader = () =>
  importVerifierSource("./portable-manifest.mts", import.meta.url);

/** Load the shared error and Result types from this checkout before any build. */
export async function readPortableManifest(path) {
  return (await loadManifestReader()).readPortableManifest(path);
}

/** Keep arbitrary manifest values, causes and stack traces out of command output. */
export function formatPortableManifestFailure(error) {
  return JSON.stringify({
    ok: false,
    error: {
      _tag: error._tag,
      message: error.userMessage ?? error.reason,
      diagnostics: error.diagnostics,
    },
  });
}

/** Read and check the declared contents without invoking a bundled executable. */
export async function verifyPortableDirectory(directory) {
  const manifest = await readPortableManifest(join(directory, "portable.json"));
  if (!manifest.ok) return manifest;
  const { files } = manifest.value;
  await verifyListedPaths(
    directory,
    files.map(({ path }) => path),
  );
  await verifyPortableHashes(directory, files);
  return manifest;
}

/** Hash one opened file with bounded buffers; reject size mismatches before reads. */
export async function hashPortableFile(path, expectedSize) {
  const file = await open(path, "r");
  try {
    const metadata = await file.stat();
    if (!metadata.isFile())
      throw new Error(
        `Portable inventory contains a non-regular file: ${path}`,
      );
    if (expectedSize !== undefined && metadata.size !== expectedSize)
      throw new Error(
        `Portable file size mismatch: ${path}; expected ${expectedSize}, observed ${metadata.size}`,
      );
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of file.createReadStream({
      autoClose: false,
      highWaterMark: 64 * 1024,
    })) {
      size += chunk.length;
      if (size > metadata.size)
        throw new Error(`Portable file size changed while hashing: ${path}`);
      hash.update(chunk);
    }
    if (size !== metadata.size)
      throw new Error(`Portable file size changed while hashing: ${path}`);
    return { size, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

/** Require exact files and their parent directories before running the artifact. */
export async function verifyPortableInventory(directory, files) {
  const reader = await loadManifestReader();
  const paths = reader.validatePortableManifestPaths(directory, files);
  if (!paths.ok)
    throw new Error(paths.error.userMessage ?? paths.error.reason, {
      cause: paths.error,
    });
  await verifyListedPaths(
    directory,
    files.map(({ path }) => path),
  );
}

async function verifyListedPaths(directory, expected) {
  const expectedSet = new Set(expected);
  const sortedExpected = [...expectedSet].sort();
  const missing = new Set(expectedSet);
  const hasExpectedDescendant = (prefix) => {
    let lower = 0;
    let upper = sortedExpected.length;
    while (lower < upper) {
      const middle = (lower + upper) >>> 1;
      if ((sortedExpected[middle] ?? "") < prefix) lower = middle + 1;
      else upper = middle;
    }
    return sortedExpected[lower]?.startsWith(prefix) === true;
  };
  // Pending relative paths are disjoint expected subtrees, bounded by the
  // manifest. Close each iterator before descent: depth must not retain parent
  // handles, promise frames or every growing absolute-path prefix.
  const pending = [""];
  while (pending.length > 0) {
    const prefix = pending.pop();
    const directoryEntries = await opendir(join(directory, prefix));
    for await (const entry of directoryEntries) {
      const path = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        // Even an empty package directory can shadow a hoisted Node dependency.
        if (!hasExpectedDescendant(`${path}/`))
          throw new Error(
            `Portable inventory contains an unlisted directory: ${path}`,
          );
        pending.push(path);
      } else if (!entry.isFile())
        throw new Error(
          `Portable inventory contains a non-regular entry: ${path}`,
        );
      else if (path !== "portable.json" && !missing.delete(path))
        throw new Error(
          `Portable inventory contains an unlisted file: ${path}`,
        );
    }
  }
  assert.equal(
    missing.size,
    0,
    `Portable inventory is missing ${missing.size} expected file(s).`,
  );
}

/** Require the exact file set and every declared size and SHA-256. */
export async function verifyPortableContents(directory, files) {
  await verifyPortableInventory(directory, files);
  await verifyPortableHashes(directory, files);
}

async function verifyPortableHashes(directory, files) {
  for (const file of files) {
    const observed = await hashPortableFile(
      join(directory, file.path),
      file.size,
    );
    if (observed.sha256 !== file.sha256)
      throw new Error(
        `Portable file digest mismatch: ${file.path}; expected ${file.sha256}, observed ${observed.sha256}`,
      );
  }
}
