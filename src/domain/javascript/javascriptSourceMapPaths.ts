import { posix } from "node:path";
import { domainToASCII, fileURLToPath, pathToFileURL } from "node:url";

import { z } from "zod";

import { removeTransportCredentials } from "../browserObservation.js";
import { stripRecordedTransportUrlUserInfo } from "../recordedTransportUrl.js";
import { createSyntheticUrlRoot } from "./javascriptSyntheticUrlRoot.js";

export const javascriptSourceMapReferenceSchema = z.strictObject({
  source_name: z.string(),
  source_root: z.string().nullable(),
  map_path: z.string().min(1),
  resolution: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.enum(["artifact-relative", "suffix"]),
      path: z.string().min(1),
    }),
    z.strictObject({
      kind: z.literal("unresolved"),
      reason: z.string().min(1),
    }),
  ]),
});

export type JavaScriptSourceMapReference = z.infer<
  typeof javascriptSourceMapReferenceSchema
>;

const TRANSPORT_URL_SCHEMES: ReadonlySet<string> = new Set([
  "ftp",
  "http",
  "https",
  "ws",
  "wss",
]);

const isTransportReference = (value: string): boolean => {
  const trimmed = value.trimStart();
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u.exec(trimmed)?.[1];
  return scheme === undefined
    ? trimmed.startsWith("//")
    : TRANSPORT_URL_SCHEMES.has(scheme.toLowerCase());
};

const withoutUserinfo = (value: string): string =>
  isTransportReference(value)
    ? (stripRecordedTransportUrlUserInfo(value) ??
      removeTransportCredentials(value))
    : value;

export const resolveJavaScriptSourceMapReference = (
  sourceName: string | null,
  sourceRoot: string | null,
  mapPath: string,
): JavaScriptSourceMapReference | null => {
  if (sourceName === null) return null;
  return {
    source_name: withoutUserinfo(sourceName),
    source_root: sourceRoot === null ? null : withoutUserinfo(sourceRoot),
    map_path: mapPath,
    resolution: resolveJavaScriptSourceMapPath(
      sourceMapReference(sourceName, sourceRoot),
      mapPath,
    ),
  };
};

/** Resolve one source declaration with ECMA-426's WHATWG URL parsing rule. */
export const resolveJavaScriptSourceMapUrl = (
  source: string | null,
  sourceRoot: string | null | undefined,
  mapUrl: string,
): string | null => {
  if (source === null) return null;
  return (
    URL.parse(sourceMapReference(source, sourceRoot), mapUrl)?.href ?? null
  );
};

/**
 * Prefix a source with its declared root before URL resolution. An empty root
 * adds no prefix: webpack 5 and tsc emit `"sourceRoot": ""` for map-relative
 * sources. Chrome, Firefox and trace-mapping all skip it, and ECMA-426's
 * DecodeSourceMapSources steps were written to match them (tc39/ecma426#183).
 * Only a non-empty root gains a `/` separator, so repeated slashes stay
 * significant.
 */
const sourceMapReference = (
  source: string,
  sourceRoot: string | null | undefined,
): string => {
  if (sourceRoot == null || sourceRoot === "") return source;
  return `${sourceRoot}${sourceRoot.endsWith("/") ? "" : "/"}${source}`;
};

const resolveJavaScriptSourceMapPath = (
  source: string,
  mapPath: string,
): JavaScriptSourceMapReference["resolution"] => {
  const portable = source.replaceAll("\\", "/");
  const windowsPath = /^[a-z]:\//iu.test(portable) || source.startsWith("\\\\");
  const declaredText = windowsPath
    ? source
    : (source.split(/[?#]/u, 1)[0] ?? "");
  if (declaredText.includes("\0")) return nulPath();
  const anchor = createSyntheticUrlRoot(source);
  const mapDirectory = posix.dirname(mapPath);
  const resolve = (root: string): URL | null =>
    URL.parse(
      source,
      pathToFileURL(`${posix.join(root, mapDirectory)}/`, { windows: false }),
    );
  const absolute = windowsPath ? windowsFileUrl(source) : URL.parse(source);
  const resolved = windowsPath ? absolute : resolve(anchor.root);
  if (resolved === null)
    return {
      kind: "unresolved",
      reason: "Source reference is not a valid URL or filesystem path.",
    };
  if (!resolved.pathname.startsWith("/"))
    return {
      kind: "unresolved",
      reason:
        "Source reference uses a non-hierarchical URL without a file pathname.",
    };
  if (resolved.pathname.endsWith("/"))
    return {
      kind: "unresolved",
      reason: "Source reference names a directory rather than a file.",
    };
  const declaredPath = windowsPath
    ? (absolute?.pathname ?? "")
    : (URL.parse(source, "file:///")?.pathname ?? "");
  if (/%(?:2f|5c)/iu.test(declaredPath))
    return {
      kind: "unresolved",
      reason: "Source reference contains an encoded path separator.",
    };
  const relative =
    absolute === null
      ? !portable.startsWith("/")
      : absolute.href !== resolved.href;
  const path = decodedUrlPath(resolved);
  if (path === null) return invalidDecodedPath();
  if (path.includes("\0")) return nulPath();
  const value = relative
    ? anchor.relativePath(path, (root) => {
        const alternate = resolve(root);
        return alternate === null ? null : decodedUrlPath(alternate);
      })
    : path.replace(/^\/+/, "");
  if (value === null) return invalidDecodedPath();
  if (value === "" || value === ".." || value.startsWith("../"))
    return {
      kind: "unresolved",
      reason: "Source reference resolves outside the inventoried artifact.",
    };
  return { path: value, kind: relative ? "artifact-relative" : "suffix" };
};

const invalidDecodedPath = (): JavaScriptSourceMapReference["resolution"] => ({
  kind: "unresolved",
  reason: "Source reference has malformed URL encoding or an invalid file URL.",
});

const nulPath = (): JavaScriptSourceMapReference["resolution"] => ({
  kind: "unresolved",
  reason:
    "Source reference contains a NUL byte and cannot name a filesystem path.",
});

const unusableHost = /[\0\t\n\r #/:<>?@[\\\]^|%]/u;

const carriesUsableHost = (host: string): boolean =>
  !unusableHost.test(host) && domainToASCII(host) !== "";

const windowsFileUrl = (path: string): URL | null => {
  if (
    path.startsWith("\\\\") &&
    !carriesUsableHost(path.slice(2).split("\\")[0] ?? "")
  )
    return null;
  try {
    return pathToFileURL(path, { windows: true });
  } catch (cause: unknown) {
    if (cause instanceof TypeError) return null;
    throw cause;
  }
};

const decodedUrlPath = (url: URL): string | null => {
  try {
    if (url.protocol === "file:") {
      const windows = url.hostname !== "" && url.hostname !== "localhost";
      const path = fileURLToPath(url, { windows });
      return windows ? path.replaceAll("\\", "/") : path;
    }
    return `${url.host}${decodeURIComponent(url.pathname)}`;
  } catch (cause: unknown) {
    if (cause instanceof URIError || cause instanceof TypeError) return null;
    throw cause;
  }
};
