import { doctorShellArgument } from "../application/DoctorShellArgument.js";
import { clientDisplayName } from "../application/SupportedClients.js";
import type { UpdateResult } from "../application/Update.js";
import { unresolvedMaintenanceClients } from "../application/UpdateMaintenance.js";
import { providerDisplayName } from "./providerDisplayName.js";

interface UpdateSummaryContext {
  readonly invocation: string;
  readonly platform: NodeJS.Platform;
}

const optionalToolLines = (
  result: UpdateResult,
  invocation: string,
): readonly string[] => {
  if (
    result.status === "failed" ||
    result.optionalProviderReadiness === undefined
  )
    return [];
  return result.optionalProviderReadiness.flatMap((readiness) =>
    readiness.status === "ready"
      ? []
      : [
          `-  Optional: ${providerDisplayName(readiness.provider)}, a tool for inspecting running apps, isn't ready to use. REA works without it. If you want it, ask your agent to set it up with the details from \`${invocation} update --json\`.`,
        ],
  );
};

const updatedLines = (
  result: Extract<UpdateResult, { readonly status: "updated" }>,
  { invocation, platform }: UpdateSummaryContext,
): { readonly notes: readonly string[]; readonly next: string } => {
  const { maintenance } = result;
  const notes = unresolvedMaintenanceClients(maintenance).map(
    ({ client, remediation }) =>
      `!  ${clientDisplayName(client)} still needs attention: ${remediation}`,
  );
  switch (maintenance.status) {
    case "current":
      return {
        notes,
        next: "Next: restart your AI agents so they use the new version.",
      };
    case "planned":
      return {
        notes,
        next: `Next: run this command to refresh your AI agents, then restart them. You can ask your agent to help.\n  ${maintenance.command.map((part) => doctorShellArgument(part, platform)).join(" ")}`,
      };
    case "unavailable":
      return {
        notes: [
          `!  REA couldn't check your AI agents: ${maintenance.remediation}`,
        ],
        next: `Next: run \`${invocation} doctor\` to see which agents need attention. You can ask your agent to help.`,
      };
  }
};

export const updateSummary = (
  result: UpdateResult,
  context: UpdateSummaryContext,
): string => {
  const cleanup =
    result.cleanupFailure === undefined ? [] : [`!  ${result.cleanupFailure}`];
  const optional = optionalToolLines(result, context.invocation);
  switch (result.status) {
    case "current":
      return `${[`✓  REA ${result.currentVersion} is up to date.`, ...cleanup, ...optional].join("\n")}\n`;
    case "updated": {
      const { notes, next } = updatedLines(result, context);
      return `${[
        `✓  REA was updated from ${result.previousVersion} to ${result.installedVersion}.`,
        ...notes,
        ...cleanup,
        ...optional,
        "",
        next,
      ].join("\n")}\n`;
    }
    case "failed":
      return `${[
        result.reason === "verification"
          ? "!  REA couldn't confirm that the update worked."
          : "!  REA was not updated.",
        `   ${result.remediation}`,
        ...cleanup,
        ...(result.reason === "unknown-install-method"
          ? []
          : ["", "You can ask your agent to help."]),
      ].join("\n")}\n`;
  }
};
