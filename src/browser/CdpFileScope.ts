import { fileURLToPath } from "node:url";

export const fileScopeKey = (path: string): string => `file://${path}`;

export const fileUrlPath = (url: string): string | undefined => {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== "file:" || parsed.host !== "") return undefined;
  try {
    return fileURLToPath(parsed);
  } catch {
    return undefined;
  }
};

export const fileUrlScopeKey = (url: string): string | undefined => {
  const path = fileUrlPath(url);
  return path === undefined ? undefined : fileScopeKey(path);
};
