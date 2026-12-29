export type RuntimeFileKind = "web_storage" | "cache";

const LOCK_NAMES = new Set([
  "lockfile",
  "lock",
  ".lock",
  ".parentlock",
  "parent.lock",
  "singletonlock",
  "write.lock",
]);
const DOCUMENT_LOCK = /^\.~lock\..+#$/su;
const SIBLING_LOCKS = [
  /^(.+)\.lck$/isu,
  /^\.(.+)\.(?:lock|lck)$/isu,
  /^([^.].*\.[^.]+)\.lock$/isu,
];

export const siblingLockTargets = (file: string): readonly string[] => {
  const name = file.split("/").at(-1) ?? "";
  return SIBLING_LOCKS.flatMap((lock) => {
    const locked = lock.exec(name)?.[1];
    return locked === undefined ? [] : [locked];
  });
};

export const isLockName = (file: string): boolean => {
  const name = file.split("/").at(-1) ?? "";
  return LOCK_NAMES.has(name.toLowerCase()) || DOCUMENT_LOCK.test(name);
};

const WEB_STORAGE_FOLDERS = new Set([
  "qtwebengine",
  "platform notifications",
  "local storage",
  "session storage",
  "indexeddb",
  "service worker",
  "blob_storage",
  "localstorage",
  "mediakeys",
  "deviceidhashsalts",
  "cachestorage",
  "shared dictionary",
  "shared_proto_db",
  "webstorage",
]);
const WEB_STORAGE_FILES = new Set([
  "hsts-storage.sqlite",
  "cookies",
  "cookies-journal",
  "network persistent state",
  "transportsecurity",
  "trust tokens",
  "trust tokens-journal",
  "visited links",
  "user_prefs.json",
]);

export const runtimeFile = (
  file: string,
): { readonly kind: RuntimeFileKind; readonly path: string } | undefined => {
  const segments = file.split("/");
  const name = (segments.at(-1) ?? "").toLowerCase();
  const folders = segments.slice(0, -1);
  const upTo = (index: number) => segments.slice(0, index + 1).join("/");
  const storage = folders.findIndex(
    (folder) =>
      WEB_STORAGE_FOLDERS.has(folder.toLowerCase()) ||
      (folder === "storage" && (name === "salt" || name === "origin")),
  );
  if (storage >= 0) return { kind: "web_storage", path: upTo(storage) };
  if (WEB_STORAGE_FILES.has(name)) return { kind: "web_storage", path: file };
  const cache = folders.findIndex((folder) =>
    /(?:cache|^caches)$/iu.test(folder),
  );
  return cache < 0 ? undefined : { kind: "cache", path: upTo(cache) };
};
