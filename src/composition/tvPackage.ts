import type { TvPackagePort } from "../ports/tvPackage/TvPackagePort.js";
import { TvPackageService } from "../application/tvPackage/TvPackageService.js";
import { TvPackageProvider } from "../tvPackage/TvPackageProvider.js";

/** Compose read-only Tizen .wgt and webOS .ipk inspection without TV execution or network. */
export const createTvPackageService = (): TvPackageService => {
  const provider: TvPackagePort = new TvPackageProvider();
  return new TvPackageService(provider);
};
