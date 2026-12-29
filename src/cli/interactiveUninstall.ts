import { confirm, intro, isCancel } from "@clack/prompts";

import { clientDisplayName } from "../application/SupportedClients.js";
import { humanList } from "../application/SetupNextStep.js";
import type {
  UninstallPlan,
  UninstallResult,
} from "../application/Uninstall.js";
import {
  uninstallItemActions,
  type UninstallItem,
} from "../application/UninstallShared.js";

const promptStreams = {
  input: process.stdin,
  output: process.stderr,
  withGuide: true,
} as const;

export const uninstallPlanLines = (plan: UninstallPlan): readonly string[] => [
  ...plan.clients.map(
    ({ name, sharedWith, configPath }) =>
      `REA from ${humanList([name, ...(sharedWith === undefined ? [] : sharedWith)].map(clientDisplayName))} (changes ${configPath}, a backup is kept next to it)`,
  ),
  ...plan.skills.map((path) => `REA's guide for AI agents (${path})`),
  ...(plan.purgeData ? ["REA's caches and saved state"] : []),
];

export const confirmUninstall = async (
  plan: UninstallPlan,
): Promise<boolean> => {
  const lines = uninstallPlanLines(plan);
  if (lines.length === 0) return true;
  intro("REA uninstall", promptStreams);
  process.stderr.write(
    [
      "◆  This will remove:",
      ...lines.map((line) => `│  - ${line}`),
      "│",
      "│  Your other settings stay as they are.",
      "│",
      "",
    ].join("\n"),
  );
  const approved = await confirm({
    ...promptStreams,
    message: "Remove these now?",
    initialValue: false,
  });
  return !isCancel(approved) && approved;
};

const itemLabel = (name: string): string =>
  name === "skill"
    ? "REA's guide for AI agents"
    : name === "approval"
      ? "Uninstall"
      : clientDisplayName(name);

const removedRegistration = (result: UninstallItem): boolean =>
  uninstallItemActions(result).some(
    ({ status, configuration_path: path }) =>
      status === "removed" && path !== undefined,
  );

const itemLines = (result: UninstallItem): readonly string[] => {
  const { name, status, detail } = result;
  switch (status) {
    case "removed":
      return [
        name === "skill"
          ? "✓  Removed REA's guide for AI agents."
          : removedRegistration(result)
            ? `✓  Removed REA from ${clientDisplayName(name)}.`
            : `✓  ${detail}`,
        ...uninstallItemActions(result)
          .filter((action) => action.status === "retained")
          .map(
            ({ configuration_path: path, detail: reason }) =>
              `-  Kept ${path === undefined ? "another copy" : `the settings in ${path}`}: ${reason}`,
          ),
      ];
    case "failed":
      return [`!  ${itemLabel(name)} needs attention: ${detail}`];
    case "retained":
      return name === "analysis_engine"
        ? []
        : [`-  Kept ${itemLabel(name)}: ${detail}`];
    case "skipped":
      return name === "uninstall" ? [`!  ${detail}`] : [];
  }
};

export const uninstallSummary = (
  result: UninstallResult,
  {
    globalCommand,
    project,
  }: { readonly globalCommand: boolean; readonly project?: string | undefined },
): string => {
  if (result.status === "cancelled")
    return "Uninstall cancelled. Nothing was changed.\n";
  const changes = result.items.flatMap(itemLines);
  const lines: string[] =
    changes.length > 0
      ? [...changes]
      : [
          project === undefined
            ? "REA wasn't connected to any AI agent. Nothing was removed."
            : `No REA settings that uninstall can change were found in ${project}. Nothing was removed.`,
        ];
  if (result.items.some(removedRegistration))
    lines.push("", "Next: restart your AI agents so they stop using REA.");
  if (result.status === "failed") {
    lines.push("", "You can ask your agent to help.");
    return `${lines.join("\n")}\n`;
  }
  if (globalCommand && project === undefined)
    lines.push(
      "",
      "The `rea` command is still installed. To remove it too, use the tool you installed it with, for example `npm uninstall --global rea-agents`.",
    );
  return `${lines.join("\n")}\n`;
};
