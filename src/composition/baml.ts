import { BamlService } from "../application/managed/BamlService.js";
import { BamlProvider } from "../dotnet/baml/BamlProvider.js";

export const createBamlService = (): BamlService =>
  new BamlService(new BamlProvider());
