import { fileURLToPath } from "node:url";
import { bindVerifierCommandInterruption } from "../../lib/verifier-command-interruption.mjs";
import { createVerifierCommands } from "../../lib/verify-commands.mjs";

const args = process.argv.slice(2);
const interruptAfterAdmission =
  args.length === 1 && args[0] === "--interrupt-after-system-admission";
if (args.length !== 0 && !interruptAfterAdmission)
  throw new Error(
    "Expected --interrupt-after-system-admission or no arguments",
  );

const commands = await createVerifierCommands();
const interruption = bindVerifierCommandInterruption(commands);
try {
  const script = fileURLToPath(
    new URL("./hosted-private-runtime.ps1", import.meta.url),
  );
  const { stdout, stderr } = await interruption.exec(
    "pwsh.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      script,
      ...(interruptAfterAdmission ? ["-InterruptAfterSystemAdmission"] : []),
    ],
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
