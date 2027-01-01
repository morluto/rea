import type { NugetNupkgPort } from "../ports/nuget/NugetNupkgPort.js";
import { NugetNupkgService } from "../application/nuget/NugetNupkgService.js";
import { NugetNupkgProvider } from "../nuget/NugetNupkgProvider.js";

export const createNugetNupkgService = (): NugetNupkgService => {
  const provider: NugetNupkgPort = new NugetNupkgProvider();
  return new NugetNupkgService(provider);
};
