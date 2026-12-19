import { fileURLToPath } from "node:url";
import { bindVerifierCommandInterruption } from "../../lib/verifier-command-interruption.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";

const commands = await createVerifierCommands();
const interruption = bindVerifierCommandInterruption(commands);
try {
  const script = fileURLToPath(
    new URL("./hosted-private-runtime.ps1", import.meta.url),
  );
  const { stdout, stderr } = await interruption.exec(
    "pwsh.exe",
    ["-NoProfile", "-NonInteractive", "-File", script],
    { stdin: "closed-pipe", timeout: 240_000 },
  );
  process.stdout.write(stdout);
  process.stderr.write(stderr);
} finally {
  try {
    await commands.close();
  } finally {
    interruption.finish();
  }
}
