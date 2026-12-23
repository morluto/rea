let implementation;

export async function createPackageVerifierCommands(options) {
  implementation ??= importVerifierSource(
    new URL("./package-command-owner.mts", import.meta.url).href,
    import.meta.url,
  );
  const module = await implementation;
  return module.createPackageVerifierCommands(options);
}
import { importVerifierSource } from "./verifier-source-loader.mjs";
