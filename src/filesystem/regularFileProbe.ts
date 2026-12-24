import { accessSync, constants, statSync } from "node:fs";

export const isRegularFileSync = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export const isExecutableFileSync = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
  } catch {
    return false;
  }
  return isRegularFileSync(path);
};
