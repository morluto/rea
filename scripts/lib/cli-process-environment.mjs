import { join } from "node:path";

export const prepareAndroidPlaywrightEnvironment = (environment, platform) => {
  if (
    platform === "android" &&
    environment.PLAYWRIGHT_BROWSERS_PATH === undefined
  ) {
    const cacheRoot =
      environment.XDG_CACHE_HOME || join(environment.HOME ?? ".", ".cache");
    environment.PLAYWRIGHT_BROWSERS_PATH = join(cacheRoot, "ms-playwright");
  }
};

export const prepareCliProcessEnvironment = (
  environment,
  platform,
  packageVersion,
) => {
  environment.REA_PACKAGE_VERSION = packageVersion;
  if (platform === "win32" && environment.USERPROFILE === "") {
    delete environment.USERPROFILE;
  }

  prepareAndroidPlaywrightEnvironment(environment, platform);
};
