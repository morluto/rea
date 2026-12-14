import { BamlService } from "../application/managed/BamlService.js";
import { BamlProvider } from "../dotnet/baml/BamlProvider.js";

/** Compose read-only BAML inspection without loading WPF or writing files. */
export const createBamlService = (): BamlService =>
  new BamlService(new BamlProvider());
