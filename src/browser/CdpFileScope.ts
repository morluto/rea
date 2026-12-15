import { fileURLToPath } from "node:url";

/**
 * The scope key of one allowed local file. It shares the allowed-origin set
 * with HTTP(S) origins but cannot equal one, because an origin has no path.
 */
export const fileScopeKey = (path: string): string => `file://${path}`;

/** The local path of a host-less `file:` URL, or undefined for anything else. */
export const fileUrlPath = (url: string): string | undefined => {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== "file:" || parsed.host !== "") return undefined;
  try {
    return fileURLToPath(parsed);
  } catch {
    // An encoded separator or other path the platform cannot represent.
    return undefined;
  }
};

/** The scope key of a `file:` URL; query and fragment do not change it. */
export const fileUrlScopeKey = (url: string): string | undefined => {
  const path = fileUrlPath(url);
  return path === undefined ? undefined : fileScopeKey(path);
};
