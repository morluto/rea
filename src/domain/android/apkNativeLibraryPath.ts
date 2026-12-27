export const apkNativeLibraryAbiDirectory = (path: string): string | null =>
  /^lib\/([^/]+)\/[^/]+\.so$/u.exec(path)?.[1] ?? null;
