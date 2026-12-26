import { withVerifierCleanup } from "./verifier-cleanup.mjs";
import { importVerifierSource } from "./verifier-source-loader.mjs";

let implementation;

export async function createPackageVerifierCommands(options) {
  implementation ??= importVerifierSource(
    new URL("./package-command-owner.mts", import.meta.url).href,
    import.meta.url,
  );
  const module = await implementation;
  return module.createPackageVerifierCommands(options);
}

export function withPackageVerifierCommands(workspace, operation) {
  let commands;
  return withVerifierCleanup(async () => {
    commands = await createPackageVerifierCommands({ workspace });
    return operation(commands);
  }, [() => (commands === undefined ? workspace.close() : commands.close())]);
}
