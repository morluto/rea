export const CHROMIUM_NO_SANDBOX_VARIABLE = "REA_BROWSER_NO_SANDBOX";

export const chromiumSandboxEnabled = (
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): boolean =>
  platform !== "android" &&
  environment[CHROMIUM_NO_SANDBOX_VARIABLE] !== "true";

const LAUNCH_REMEDIATION =
  "Review the selected executable and startup diagnostics, then correct the launch configuration before retrying.";

export const chromiumLaunchRemediation = (sandbox: boolean): string =>
  sandbox
    ? `${LAUNCH_REMEDIATION} If the startup diagnostics show that Chromium could not start its sandbox on this host, enable the host's sandbox support or set ${CHROMIUM_NO_SANDBOX_VARIABLE}=true to launch it without the sandbox.`
    : LAUNCH_REMEDIATION;
