import { open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../src/domain/analysisErrorCore.js";
import { err, ok, type Result } from "../../src/domain/result.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { reportedSystemCode } from "../../src/kernel/reportedSystemCode.js";

const MAX_PORTABLE_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_PORTABLE_MANIFEST_FILES = 50_000;
const operation = "readPortableManifest";

export interface PortableManifestFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface PortableManifest {
  readonly files: readonly PortableManifestFile[];
  readonly runtime?: unknown;
  readonly package?: unknown;
  readonly version?: unknown;
  readonly dependencies?: unknown;
}

export type ManifestFailure =
  | AnalysisInputError
  | AnalysisResourceConstraintError;

const invalid = (
  reason: string,
  userMessage: string,
  facts: Record<string, string | number> = {},
) =>
  err(
    new AnalysisInputError(operation, {
      userMessage,
      diagnostics: { reason, ...facts },
    }),
  );

/** Validate all manifest paths before any inventory walk uses them. */
export function validatePortableManifestPaths(
  directory: string,
  files: readonly { readonly path: unknown }[],
): Result<void, AnalysisInputError> {
  const paths = new Set<string>();
  for (const [index, { path }] of files.entries()) {
    const facts = { index, field: "path" };
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.includes("//") ||
      path.endsWith("/") ||
      path === "." ||
      path === ".." ||
      path.startsWith("./") ||
      path.startsWith("../") ||
      path.includes("/./") ||
      path.includes("/../") ||
      path.endsWith("/.") ||
      path.endsWith("/..") ||
      (process.platform === "win32" && path.includes(":"))
    )
      return invalid(
        "invalid_entry",
        "Portable inventory contains an invalid relative path.",
        facts,
      );
    const fullPath = join(directory, path);
    const pathLength =
      process.platform === "win32"
        ? fullPath.length
        : Buffer.byteLength(fullPath);
    const pathLimit = process.platform === "win32" ? 32_767 : 4_096;
    if (pathLength >= pathLimit)
      return invalid(
        "path_limit",
        "Portable inventory path exceeds the host path limit.",
        { ...facts, limit: pathLimit },
      );
    if (paths.has(path))
      return invalid(
        "duplicate_path",
        "Portable inventory contains duplicate file paths.",
        facts,
      );
    paths.add(path);
  }
  return ok(undefined);
}

const overLimit = (reason: "byte_limit" | "file_limit", observed: number) => {
  const bytes = reason === "byte_limit";
  const limit = bytes
    ? MAX_PORTABLE_MANIFEST_BYTES
    : MAX_PORTABLE_MANIFEST_FILES;
  return err(
    new AnalysisResourceConstraintError(
      operation,
      bytes ? "file-size" : "capacity",
      bytes
        ? "Portable manifest exceeds the 8 MiB limit."
        : "Portable manifest exceeds the 50,000-file limit.",
      { limit, observed },
      { diagnostics: { reason, limit, observed }, retryable: false },
    ),
  );
};

async function readBytes(
  file: FileHandle,
): Promise<Result<Buffer, ManifestFailure>> {
  const metadata = await file.stat();
  if (!metadata.isFile())
    return invalid("not_file", "Portable manifest must be a regular file.");
  if (metadata.size > MAX_PORTABLE_MANIFEST_BYTES)
    return overLimit("byte_limit", metadata.size);
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(64 * 1024);
  let size = 0;
  // Read at most one byte beyond the limit, even if the file grows after stat.
  while (size <= MAX_PORTABLE_MANIFEST_BYTES) {
    const { bytesRead } = await file.read(
      buffer,
      0,
      Math.min(buffer.length, MAX_PORTABLE_MANIFEST_BYTES + 1 - size),
      size,
    );
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    size += bytesRead;
  }
  return size > MAX_PORTABLE_MANIFEST_BYTES
    ? overLimit("byte_limit", size)
    : ok(Buffer.concat(chunks, size));
}

/** Read and bound an untrusted inventory before either verifier uses its entries. */
export async function readPortableManifest(
  path: string,
): Promise<Result<PortableManifest, ManifestFailure>> {
  let bytes;
  try {
    const file = await open(path, "r");
    try {
      bytes = await readBytes(file);
    } finally {
      await file.close();
    }
  } catch (cause) {
    const code = reportedSystemCode(cause);
    if (code === undefined) throw cause;
    return invalid("read_failed", "Cannot read portable.json.", { code });
  }
  if (!bytes.ok) return bytes;

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.value);
  } catch {
    return invalid("invalid_utf8", "Portable manifest must be UTF-8.");
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return invalid(
      "invalid_json",
      "Portable manifest must contain valid JSON.",
    );
  }
  if (!isRecord(manifest) || !Array.isArray(manifest.files))
    return invalid(
      "invalid_files",
      "Portable manifest must contain a files array.",
    );
  const entries: readonly unknown[] = manifest.files;
  if (entries.length > MAX_PORTABLE_MANIFEST_FILES)
    return overLimit("file_limit", entries.length);
  if (entries.length === 0)
    return invalid(
      "empty_inventory",
      "Portable manifest must list at least one file.",
    );

  const files: PortableManifestFile[] = [];
  for (const [index, entry] of entries.entries()) {
    const invalidField = (field: keyof PortableManifestFile) =>
      invalid(
        "invalid_entry",
        `Invalid portable manifest files[${index}].${field}.`,
        { index, field },
      );
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      entry.path.length === 0
    )
      return invalidField("path");
    if (
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0
    )
      return invalidField("size");
    if (
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256)
    )
      return invalidField("sha256");
    files.push({ path: entry.path, size: entry.size, sha256: entry.sha256 });
  }
  const paths = validatePortableManifestPaths(dirname(path), files);
  if (!paths.ok) return paths;
  return ok({ ...manifest, files });
}
