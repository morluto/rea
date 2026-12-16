import { importVerifierSource } from "./verifier-source-loader.mjs";

let implementation;

export async function createVerifierCommands(options = {}) {
  implementation ??= importVerifierSource(
    new URL("./verifier-command-owner.mts", import.meta.url).href,
    import.meta.url,
  );
  const module = await implementation;
  return module.createVerifierCommands(options);
}
