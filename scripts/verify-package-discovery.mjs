import { runSettledConcurrent } from "./lib/verify-package-core.mjs";

const REQUIRED_HELP_COMMANDS = [
  "setup",
  "update",
  "inspect-artifact",
  "extract-artifact",
  "import-reference-source",
  "list-browser-targets",
  "inspect-web-page",
  "analyze-javascript-application",
  "compare",
];

const REQUIRED_LLM_TOPICS = [
  "decompile",
  "function",
  "search",
  "inspect",
  "xrefs",
  "trace",
  "capabilities",
  "providers",
  "inspect-artifact",
  "list-browser-targets",
  "inspect-web-page",
  "analyze-javascript-application",
];

export function packageSetupSupport(checks, host) {
  const supportedSetupHost =
    checks?.find(({ name }) => name === "node")?.ok === true;
  const hostCheckOk = checks?.find(({ name }) => name === "host")?.ok;
  const hopperSetupSupported = hopperInstallerSupported(host, hostCheckOk);
  const hopperReadinessRequired =
    host.platform !== "win32" &&
    hostCheckOk === true &&
    (host.platform !== "linux" || hopperSetupSupported === true);
  return { supportedSetupHost, hopperReadinessRequired, hopperSetupSupported };
}

function hopperInstallerSupported(host, hostCheckOk) {
  if (host.platform === "win32") return false;
  if (host.platform === "linux")
    return host.linuxDistribution?.hopperSetupSupported;
  return hostCheckOk;
}

async function readHostLinuxDistribution() {
  if (process.platform !== "linux") return undefined;
  const { readLinuxDistribution } =
    await import("../dist/application/LinuxHopper.js");
  return readLinuxDistribution(process.arch);
}

export async function verifyPackageDiscovery({ commands, cli, environment }) {
  let help, llms, doctorExecution;
  await runSettledConcurrent(
    [
      async () => {
        help = await commands.run(cli, ["--help"], environment);
      },
      async () => {
        doctorExecution = await commands.runWithStatus(
          cli,
          ["doctor", "--json"],
          environment,
        );
      },
      async () => {
        llms = await commands.run(cli, ["--llms"], environment);
      },
    ],
    2,
    (verify) => verify(),
  );
  const doctor = JSON.parse(doctorExecution.stdout);
  const { supportedSetupHost, hopperReadinessRequired, hopperSetupSupported } =
    packageSetupSupport(doctor.checks, {
      platform: process.platform,
      linuxDistribution: await readHostLinuxDistribution(),
    });
  const hopperReady = doctor.checks?.find(({ name }) => name === "hopper")?.ok;
  const expectedDoctorHealth = doctor.checks?.every(({ ok }) => ok) === true;
  const missingHelp = REQUIRED_HELP_COMMANDS.filter(
    (command) => !help.includes(command),
  );
  const missingLlms = REQUIRED_LLM_TOPICS.filter(
    (topic) => !llms.includes(topic),
  );
  if (
    missingHelp.length !== 0 ||
    missingLlms.length !== 0 ||
    doctor.healthy !== expectedDoctorHealth ||
    doctorExecution.status !== (expectedDoctorHealth ? 0 : 1) ||
    (hopperReadinessRequired && hopperReady !== true)
  )
    throw new Error(
      `packaged CLI discovery or doctor failed: ${JSON.stringify({ helpSetup: help.includes("setup"), llmsDecompile: llms.includes("decompile"), doctor })}`,
    );
  return { supportedSetupHost, hopperSetupSupported };
}
