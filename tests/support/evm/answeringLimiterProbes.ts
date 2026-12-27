import { basename } from "node:path";
import type { EvmoleInterfaceProvider } from "../../../src/evm/EvmoleInterfaceProvider.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";

type Launcher = NonNullable<
  ConstructorParameters<typeof EvmoleInterfaceProvider>[1]
>;

const HELP = "Usage: prlimit [options]\n --as\n --fsize\n --cpu\n --core\n";

export const answeringLimiterProbes =
  (launcher: Launcher): Launcher =>
  async (spawn) => {
    const [flag] = spawn.arguments;
    if (
      spawn.arguments.length !== 1 ||
      (flag !== "--version" && flag !== "--help")
    )
      return launcher(spawn);
    const text =
      flag === "--version"
        ? `${basename(spawn.command)} from util-linux 2.40\n`
        : HELP;
    return spawnOwnedProviderProcess({
      ...spawn,
      command: process.execPath,
      expectedCommand: process.execPath,
      arguments: ["-e", `process.stdout.write(${JSON.stringify(text)})`],
    });
  };
